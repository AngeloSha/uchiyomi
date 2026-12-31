import { resolveAddScope, scopeForSeries, scopeSql, folderForScope, defaultPrivateFor, privateFolderOwner, reservedPrivateFolder, type AddScope } from '../lib/contentScope';
// Search across sources and add a new series to the library (queues its download). Backed by the source
// adapters + the downloader. The cover proxy lives under /img (cookie auth) so <img> tags can load it.
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { createHash, randomBytes } from 'node:crypto';
import { z } from 'zod';
import { withoutHiddenDiscover } from '../lib/discoveryHub';
import { actsAsAdmin, authenticate, userIdOf, roleOf } from '../lib/auth';
import { getSource, listSources, isSwAdapterId, SW_PREFIX, swAdapterId, withTimeout } from '../lib/sources';
import { MANGADEX_GROUP } from '../lib/sources/mangadex';
import { supportsCreatorSearch, unnumberedOf, type SourceAdapter, type SourceSeries, type SourceChapter } from '../lib/sources/types';
import { sanitize, type DownloadInput } from '../lib/downloader';
import { isOwnChapterFile } from '../lib/chapterFile';
import { downloadWithFallback } from '../lib/chapterFallback';
import { selectChapters, type ChapterFrom } from '../lib/selectChapters';
import { noteChapterFailure } from '../lib/chapterFailures';
import { scanOrder } from '../lib/scanOrder';
import { followGuard, seriesLanguage } from '../lib/seriesLang';
import { searchAll, groupByTitle, bySource, ratingOf, narrowTo, SEARCH_FIRST_ANSWER_MS, type Rated, type RatingFilter } from '../lib/searchAll';
import type { SourceSeries as DiscoverItem } from '../lib/sources/types';
import { budgetFor, listBudgetFor } from '../lib/sources/budget';
import { importMatchNeedsReview } from '../lib/importMatchReview';
import { SOLVER_CONCURRENCY, withSolverDeadline } from '../lib/sources/flaresolverr';

/**
 * How many searches a fill scan runs at once, and when it stops starting new ones.
 *
 * The scan used to fan out to every registered source at once with a 45s timeout each. The solver runs
 * SOLVER_CONCURRENCY solves at a time, so with 35 sources the tail of the queue spent its whole timeout
 * waiting for a slot and was then reported `unreachable`: in one live scan, 16 of 21 candidates were sources
 * that never got a turn. Now a search holds one of these slots BEFORE its clock starts, sources are asked in
 * relevance order (see scanOrder), and once SCAN_ENOUGH sources have the title the rest are not asked at all.
 */
const SCAN_CONCURRENCY = Math.max(1, Number(process.env.SCAN_CONCURRENCY || SOLVER_CONCURRENCY));
const SCAN_ENOUGH = Math.max(1, Number(process.env.SCAN_ENOUGH || 3));
const SCAN_SEARCH_MS = Number(process.env.SCAN_SEARCH_MS) || 45_000;
/** How long a scan's first answer waits for the sources before saying what it has so far (v0.48.4). */
const SCAN_FIRST_ANSWER_MS = Number(process.env.SCAN_FIRST_ANSWER_MS) || 2500;
/** Scans one person may have running at once. */
const FILL_SCANS_PER_PERSON = 3;
/** The last page a search on one source may be asked for (#331): thirty of BatCave's tens is every "Star Trek". */
export const SEARCH_MAX_PAGE = 30;

/** A Find missing chapters scan in progress, or finished and still readable (see the fill/scan route). */
interface FillScan {
  id: string;
  /** Person, series and title: a second POST with the same key while this one runs joins it. */
  key: string;
  userId: string;
  endedAt: number | null;
  settled: Promise<void>;
  plan: ReturnType<typeof putPlan>;
  /** The sources being asked right now, and how many are still waiting for a turn. */
  asking: Map<string, { source: string; name: string }>;
  waiting: number;
  refusal: { code: string; message: string } | null;
  failed: string | null;
  head: {
    seriesId: string; title: string; folder: string; have: { count: number; first: number; last: number };
    gaps: ReturnType<typeof gapsOf>; following: string[]; planId: string; expiresIn: number; fillMax: number;
  };
}
const fillScans = new Map<string, FillScan>();
/** A finished scan stays readable as long as its plan does. */
function sweepFillScans(now = Date.now()): void {
  for (const [id, st] of fillScans) if (st.endedAt !== null && now - st.endedAt > PLAN_TTL) fillScans.delete(id);
}
/** Usable first, the series' own source ahead of the rest, then by how much each would repair. */
const byUse = (x: PlanCandidate, y: PlanCandidate) =>
  Number(y.why === 'ok') - Number(x.why === 'ok') || Number(y.pinned) - Number(x.pinned) || y.fillable.length - x.fillable.length;
/** What POST and GET answer: the scan so far, and `done` once every source it will ask has answered. */
function fillScanView(st: FillScan) {
  const done = st.endedAt !== null;
  return {
    scanId: st.id, done, ...st.head,
    candidates: [...st.plan.candidates].sort(byUse),
    asking: [...st.asking.values()], waiting: st.waiting,
    refusal: done && !st.failed ? st.refusal : null,
    ...(st.failed ? { failed: st.failed } : {}),
  };
}
/** Test seam. */
export function _clearFillScans(): void { fillScans.clear(); }
import { persistScan, setBookDates, setBookMeta, libraryIdFor, libraryRows, LIBRARY_ROOT, DL_ROOT } from '../lib/library';
import { notInLibrary, notInLibraryParts } from '../lib/downloadCensus';
import { english, englishOf, joined, say, saidOf, saids, type Part, type Said } from '../lib/said';
import { diskSpelling } from '../lib/libraryAdmin';
import { isDesktop } from '../lib/desktop';
import { newSeriesId } from '../lib/ids';
import { cleanDescription } from '../lib/htmlText';
import { runsInside, updateSeries } from '../lib/updater';
import { busyFolders } from '../lib/bulkNewest';
import { enqueueArchive, archiveBusy, archiveScanPending, archiveSeriesIds, archiveView, type EnqueueOutcome } from '../lib/archive';
import { registerArchiveRoutes } from './archive';
import { chooseReleases, groupsOf, releaseOrder } from '../lib/releases';
import { effectivePrefsFor, prefsSchema, readSeriesPrefs } from '../lib/scanlatorPrefs';
import type { StoredPrefs } from '../lib/releases';
import { automaticChapterAllowedFor, automaticCopiesFor, copyToChapter, declaredLang, listingRows, replaceListing, sameRelease, seriesFollowsSource, type ListingCopy } from '../lib/seriesListing';
import { languageRulesFor, type LanguageRules } from '../lib/copyLanguage';
import { cleanSourceOrder } from '../lib/sourcePrefs';
import { paceLevel, rateKeyOf, restLeft } from '../lib/pace';
import { haveNumbers } from '../lib/libraryNumbers';
import { heldBy, holds, holdsRaw, isRange, rangeEnd, rawRangeEnd } from '../lib/chapterRanges';
import { heldBooks } from '../lib/chapterCleanup';
import {
  addNumbering, numberingFor, numberedChapters, readsByTitles, stampAddNumbering, registerBusyProbe, onRenumbered, POSTING_ORDER_REFUSAL,
  type NumberingChoice,
} from '../lib/numbering';
import { numKey } from '../lib/postingOrder';
import { titleNumbered } from '../lib/titleNumbers';
import { groupStats } from '../lib/groupStats';
import { fetchAniListArt, TREND_COUNTRIES, type TrendCountry } from '../lib/anilist';
import { trendingFor } from '../lib/trending';
import { adultOk, becauseYouRead } from '../lib/anilistRelated';
import { automaticAniListAllowed, withAniListMutation } from '../lib/anilistPolicy';
import { learnDirection, learnDirectionWith, directionFromAniListMatch } from '../lib/readingDirection';
import { learnTypeFromSource, learnTypeFromAniListWith } from '../lib/seriesType';
import { linkSeriesWith, planSeriesOnAddAsync } from '../lib/trackers';
import { noticeListed } from '../lib/noticeChapters';
import { hiddenNumbersOf } from '../lib/hiddenChapters';
import { q, one } from '../lib/db';
import { healthAll, isDisabled, blockedNow, reportLatest, reportFail, reportSlow, classify, noteStage, slowStreakNow } from '../lib/sourceHealth';
import { finishDownloadsOn, backFirst, disown, owe, owedOf, setOwed } from '../lib/finishDownloads';
import { requestScout } from '../lib/scoutRequests';
import { diagnose, EMPTY_SUSPECT } from '../lib/sourceDiagnosis';
import {
  gapsOf, assess, verdict, authorise, putPlan, getPlan, planKey, sweepPlans,
  MIN_HAVE, PLAN_TTL, type PlanCandidate, type Refusal,
} from '../lib/fill';

/**
 * The most chapters one confirmed fill may fetch.
 *
 * At the download gate's 1200ms minimum spacing plus fetch time, 300 chapters is several hours of background
 * work. A bound, not a policy: it exists so a mis-click cannot start something that runs all week.
 */
export const FILL_MAX_CHAPTERS = 300;
/** How long a Fetch waits for the listing refresh before the stale listing serves (see /api/sources/fetch). */
export const REFRESH_BUDGET_MS = 10_000;
import { logAudit } from '../lib/audit';
import { autoFollow, refusals, MAX_AUTO_CANDIDATES, type FollowCandidate, type FollowResult } from '../lib/autoFollow';
import { altTitlesFor, exactHit, learnAltTitles, learnFromMainSource, namesOf, parseAltTitles, SEARCH_NAMES } from '../lib/altTitles';
import { currentWork, heldFor, pairKey, learnPageNames, libraryChanged, libraryIndex, nameableFor, noIndex, noteTitles, pendingOf, workOf, type Held, type LibraryIndex } from '../lib/discoverIdentity';
import { env } from '../env';
import { runtime } from '../lib/runtime';
import { dismissRun, listRuns, requestStop } from '../lib/downloadJobs';
// The "already in library" annotation is deliberately library-wide: it answers "would adding this be a
// duplicate on this server", which is a property of the server, not of the person asking.
//
// Which SOURCES you may reach is the opposite: entirely about who is asking, which is what `viewCtxFor` and
// `sourceAllowedFor` answer.
import {
  visibleToAll, viewCtxFor, sourceAllowedFor, sourceBrowsableFor, browsable, visible, seriesVisible, Params, type ViewCtx, hideAdult, adultFilter,
  ADULT_RATING,
} from '../lib/visibility';
import { adultSourceSeries } from '../lib/ageRating';
// v0.52.0 (#72): language editions of one work, and the language model they stand on.
import { editionFolder, linkEdition, workRows, type WorkRow } from '../lib/editions';
import { effectiveLang, sourceLanguage } from '../lib/seriesLang';
import { canonLang, sameLanguage } from '../lib/lang';
import { searchByNames, takeHuntSlot, releaseHuntSlot } from '../lib/sourceHunt';
import { allWritable, realContainedPath } from '../lib/fsGuard';
import { deliberatelyDeleted } from '../lib/deletedGhosts';

interface Job {
  title: string; total: number; done: number;
  status: 'downloading' | 'done' | 'error';
  reason?: string;
  /** v0.49.1: `reason` as codes the web words in the reader's language (lib/said.ts `job.*`). */
  reasonSaid?: Said[];
  /** When it started, for Library -> Downloads (#82). */
  startedAt?: number;
  /** When it stopped, so a finished one can age out. A FAILED one never does: it is the only record. */
  finishedAt?: number;
  /**
   * Who started it: they may cancel it, as may an admin (#82). Never sent to a client -- the list says `mine`
   * instead -- and absent on a card nobody started (the import, which is an admin's and awaits its own run).
   */
  by?: string;
  /** Cancel was pressed: the job stops after the chapter in flight, never mid-write. */
  cancelRequested?: boolean;
  /** It stopped because of that. Such a job ends `done`, with `reason` saying how far it got. */
  cancelled?: boolean;
  /**
   * The library id of the series this job is filling (#67), for "Open in library" to navigate by.
   *
   * On the card and not on the add's answer, for the same reason `autoFollow` is: a fresh download has no
   * lib_series row when the dialog is answered -- persistScan mints it from the first chapter's folder,
   * which is minutes later -- so the id simply does not exist yet at that point. It lands here the moment
   * that scan has run, and the dialog is already polling this card every two seconds. Absent until then,
   * and absent for good on a job whose first chapter never landed.
   *
   * It is not a capability: every by-id route checks the viewer for itself (lib/visibility.ts), and a card
   * already carries the folder and the title, which say more about the series than an opaque id does.
   */
  seriesId?: string;
  /**
   * What became of the other sources the add named in `alsoFollow` (#49, lib/autoFollow.ts). On the card
   * and not on the add's answer, because the judgement needs the listing, which on the download path is
   * written after the first chapter lands -- long after the dialog was answered -- and the dialog polls
   * this card every two seconds anyway. `done: false` with no results while the sources are being asked;
   * a nothing-yet add, which has no download, gets a card with `total: 0` just to carry this.
   */
  autoFollow?: { done: boolean; results: FollowResult[] };
  /**
   * Chapters this job took from a source other than the one their copy named (lib/chapterFallback.ts):
   * the copy failed -- a missing page, a refusal -- and the same number from another followed source
   * landed instead. One entry per chapter, in job order; the card's `reason` words the latest one.
   */
  switched?: Array<{ number: number; from: string; to: string; why: string }>;
  /** How many chapters this job saved with placeholder pages (lib/partial.ts). */
  partial?: number;
  /**
   * On a job that ended in error: the chapters it did not land, ascending, at most FILL_MAX_CHAPTERS -- the
   * numbers the Downloads view's Try again sends back through POST /api/sources/fetch, which takes exactly
   * that many (`leftOf`). What landed or was already on disk is not in it. Empty when nothing is left to
   * ask for: every chapter landed and the library scan is what failed.
   */
  left?: number[];
  /**
   * What a failed card still waits for, for `settleCards`; none of it is sent (`cardFor`). `short`: every chapter the
   * job did not land, `left` before its cap -- 300 of 500 arriving is not a card that is over. `unscanned`: chapters it
   * put on disk that the library scan missed. `errors`: why each chapter failed, by its number, so the reason left on
   * the card is one of a chapter that is still missing.
   */
  short?: number[];
  unscanned?: number[];
  errors?: Map<number, string>;
  /**
   * An add's cover, as its source gave it, for the Downloads view to draw before chapter one is scanned in
   * and the series has a thumbnail of its own. The source rides along because the cover proxy
   * (/img/sources/cover) fetches by it.
   */
  cover?: { source: string; url: string };
  /**
   * An add of a language edition (v0.52.0, #72): its language, and the work once the series is linked -- or
   * `unlinked` when it could not be: another add took the language first (`taken`) or the series it was an edition
   * of went (`gone`). The series is then in the library on its own, and the dialog says so.
   */
  edition?: AddedEdition;
  /**
   * What kind of job this is (v0.49.0): `add` for an add from Discover (and its nothing-yet carrier card),
   * otherwise the origin startDownloadJob was given -- `fetch`, `fill` or `refetch`. Sent, so the Downloads view
   * can say which kind of job failed; `left` is set only where POST /api/sources/fetch can redo the job
   * (`REDOABLE`).
   */
  origin: Origin;
}
const jobs = new Map<string, Job>();
/**
 * A helper job owns its folder until its detached tail (settle hooks, scan and stamps included) is finished.
 * A card may become `error` before that tail ends, so the card status alone is not a writer lock.
 */
const activeJobFolders = new Set<string>();
const pendingJobClaims = new Map<string, symbol>();

/** Opaque synchronous reservation used by routes that must await audit/DB work before starting the job. */
export interface DownloadJobClaim { readonly folder: string; readonly token: symbol }

/**
 * Reserve one folder without awaiting. `runsInside` closes the opposite race: updateSeries increments it before
 * its first await, so either the check owns the series or this claim does, never both.
 */
function reserveDownloadJob(folder: string, seriesId: string, waitBehindSharedWriter: boolean): DownloadJobClaim | null {
  if (activeJobFolders.has(folder) || pendingJobClaims.has(folder) || jobs.get(folder)?.status === 'downloading') return null;
  if (!waitBehindSharedWriter && busyFolders.has(folder)) return null;
  if (seriesId && runsInside(seriesId) > 0) return null;
  const token = Symbol(folder);
  pendingJobClaims.set(folder, token);
  return { folder, token };
}

export function claimDownloadJob(folder: string, seriesId = ''): DownloadJobClaim | null {
  return reserveDownloadJob(folder, seriesId, false);
}

/** Release an unconsumed claim. Consumed/stale claims are harmless no-ops. */
export function releaseDownloadJobClaim(claim: DownloadJobClaim | null | undefined): void {
  if (claim && pendingJobClaims.get(claim.folder) === claim.token) pendingJobClaims.delete(claim.folder);
}

/**
 * The jobs a Try again can redo through POST /api/sources/fetch, and so the only ones a `left` is set on. That
 * route fetches only numbers a FOLLOWED source lists and the library does not hold. A fill took its chapters
 * from a plan's source the series need not follow, so its numbers would come back `not_listed`; a refetch's
 * numbers are already here (a failed one puts the old copy back), so they would come back `already_here`. A
 * Try again that can only answer "nothing to fetch" is a dead button, so those cards carry no `left`, and the
 * view offers no Try again on them. Reintroduce by setting `left` whatever the origin: "a failed fill or
 * refetch card names nothing to try again" in downloadsView.int.test.ts reads [2, 3, 4].
 */
const REDOABLE: ReadonlySet<Origin> = new Set<Origin>(['fetch', 'add']);

/** Every chapter a job was asked for and did not land, ascending. */
function shortOf(asked: ReadonlyArray<{ number: number }>, landed: ReadonlyArray<{ number: number }>, onDisk: readonly number[]): number[] {
  const have = new Set([...landed.map((l) => l.number), ...onDisk]);
  return [...new Set(asked.map((c) => c.number))].filter((n) => !have.has(n)).sort((a, b) => a - b);
}

/** A failed job's chapters that did not land, for its Try again (`Job.left`). */
const leftOf = (...of: Parameters<typeof shortOf>): number[] => shortOf(...of).slice(0, FILL_MAX_CHAPTERS);

/**
 * Write down what a failed card did not land (`Job.short`), and what its Try again asks for (`Job.left`) where there is
 * one. Never for a refetch: its chapter is in the library all along (a failed one puts the old copy back), so its card
 * would read as settled the moment it failed.
 */
function noteShort(j: Job, ...of: Parameters<typeof shortOf>): void {
  if (j.origin === 'refetch') return;
  j.short = shortOf(...of);
  if (REDOABLE.has(j.origin)) j.left = j.short.slice(0, FILL_MAX_CHAPTERS);
}

/** Why a chapter of this job failed, as its card says it. */
function noteError(j: Job, number: number, err: unknown): string {
  const error = String((err as Error)?.message || err).slice(0, 120);
  (j.errors ??= new Map()).set(number, error);
  return error;
}

/**
 * Which of these chapters the library holds now, by their place in the list. A live row, never a tombstone, and by the
 * number a Fetch goes by (fetchRules `here`): override-aware under posting order, and a range file holds every number in
 * it. With `since`, only a chapter whose file was written, or first seen, from then on: a failed Fetch again or a failed
 * upgrade leaves the old copy where it was, and that is not the chapter arriving.
 */
async function arrivedOf(asks: ReadonlyArray<{ folder: string; number: number; since?: number }>): Promise<Set<number>> {
  if (!asks.length) return new Set();
  const rows = await q<{ i: number }>(
    `SELECT w.i::int AS i
       FROM unnest($1::text[], $2::real[], $3::float8[]) WITH ORDINALITY AS w(folder, number, since, i)
      WHERE EXISTS (
        SELECT 1 FROM lib_series s JOIN lib_books b ON b.series_id = s.id LEFT JOIN book_overrides ov ON ov.book_id = b.id
         WHERE s.folder = w.folder AND s.folder = ANY($1::text[]) AND ${visibleToAll('s')} AND b.pruned_at IS NULL
           AND CASE WHEN s.numbering = 'posting_order' THEN ${holds('b', 'ov', 'w.number')} ELSE ${holdsRaw('b', 'w.number')} END
           AND (w.since IS NULL OR GREATEST(b.mtime::float8, extract(epoch FROM b.created_at)::float8 * 1000) >= w.since))`,
    [asks.map((a) => a.folder), asks.map((a) => a.number), asks.map((a) => a.since ?? null)],
  ).catch(() => []); // a card that cannot be checked stays as it is
  return new Set(rows.map((r) => Number(r.i) - 1));
}

/**
 * A failed card is over once what it lacked is in the library, whoever brought it: the finishing sweep from another
 * source, a repair, a Fetch of one chapter, an upload. It used to stand until somebody dismissed it, and its Try again
 * answered "That chapter is already here." (live: a chapter one site served 6 of 9 pages of came whole from another
 * eight minutes later, and the warning was still there the next day). It ends `done` rather than going at once: an add
 * dialog still open on it reads this card, and a finished one ages out (sweepJobs). With some of it here, the card
 * counts, and Try again asks for, only the rest. Read when the cards are, so every way a chapter can arrive counts
 * without each having to say so.
 * Reintroduce by dropping the call from GET /api/sources/jobs: "a failed card goes once its chapters arrive" in
 * downloadsView.int.test.ts still finds it failed.
 */
async function settleCards(): Promise<void> {
  // Not while the job's own tail runs: it has yet to say what it lacked.
  const cards = [...jobs].filter(([folder, j]) => j.status === 'error' && !activeJobFolders.has(folder) && (j.short?.length || j.unscanned?.length));
  const asks = cards.flatMap(([folder, j]) => [...(j.short ?? []), ...(j.unscanned ?? [])].map((number) => ({ folder, number })));
  const here = await arrivedOf(asks);
  if (!here.size) return;
  const arrived = new Map<string, Set<number>>();
  for (const i of here) {
    const { folder, number } = asks[i];
    arrived.set(folder, (arrived.get(folder) ?? new Set()).add(number));
  }
  for (const [folder, j] of cards) {
    const got = arrived.get(folder);
    if (!got || jobs.get(folder) !== j || j.status !== 'error') continue; // tried again, or dismissed, meanwhile
    j.short = j.short?.filter((n) => !got.has(n));
    j.unscanned = j.unscanned?.filter((n) => !got.has(n));
    const lacks = (j.short?.length ?? 0) + (j.unscanned?.length ?? 0);
    j.done = Math.max(j.done, j.total - lacks);
    if (lacks) {
      if (j.left) j.left = (j.short ?? []).slice(0, FILL_MAX_CHAPTERS);
      retell(j);
      continue;
    }
    j.status = 'done';
    j.finishedAt = Date.now();
    delete j.reason; delete j.reasonSaid; delete j.left; delete j.short; delete j.unscanned; delete j.errors;
  }
}

/** A failed card's counts said again, some of its chapters having arrived since: how many failed, and how many it saved. */
function retell(j: Job): void {
  const failed = [...(j.errors ?? [])].filter(([n]) => j.short?.includes(n));
  const parts: Part[] = [];
  for (const p of j.reasonSaid ?? []) {
    const again = p.code === 'job.failed' && failed.length ? say('job.failed', { n: failed.length, error: failed[failed.length - 1][1] })
      : p.code === 'job.saved' ? say('job.saved', { done: j.done, total: j.total }) : null;
    const text = again?.text ?? englishOf({ code: p.code, params: p.params });
    if (text === null) return; // words that are not this registry's: the reason stays as it was
    parts.push({ ...p, ...again, text });
  }
  if (parts.length) tell(j, ...parts);
}

/** How long a completed download stays listed. `jobs.delete` had exactly one call site -- the chapter-1
 *  failure path -- so a successful job was never removed and the strip filled with green cards that only a
 *  restart cleared. Swept lazily on read rather than on a timer: the client polls this often enough.
 *  A day since #82 (it was five minutes): "what did it fetch this morning" is a question Library -> Downloads
 *  answers now, while Discover's strip still shows only the last few minutes (web lib/jobs.ts). */
const DONE_TTL = 24 * 3600_000;
function sweepJobs(now = Date.now()): void {
  for (const [folder, j] of jobs) {
    if (j.status === 'done' && j.finishedAt && now - j.finishedAt > DONE_TTL) jobs.delete(folder);
  }
}

/**
 * Is a download running for this series folder right now. Jobs are keyed by folder, as lib_series.folder is.
 * The bulk "Fetch newest" run (lib/bulkNewest.ts) is a writer too, and one this map never sees: it goes
 * through updateSeries, not startDownloadJob. Its own set says which folder it is inside, so a Fetch on
 * that series page is refused rather than doubled while the run is on it -- the same 409 the strip's jobs
 * earn. Reintroduce by dropping the `busyFolders` test: "a series-page fetch during the run is refused as
 * busy" in bulkNewest.int.test.ts starts the second download.
 */
export function jobBusy(folder: string): boolean {
  return activeJobFolders.has(folder) || pendingJobClaims.has(folder)
    || jobs.get(folder)?.status === 'downloading' || busyFolders.has(folder);
}
// A renumber (lib/numbering.ts) never renames under a job that is writing into the folder, and a failed card's
// Try again list names the chapters it lacked by number: after a renumber those are other posts, so the list
// moves with the files -- and a number the renumber has no place for is dropped rather than fetched as the wrong
// post.
registerBusyProbe((folder) => activeJobFolders.has(folder) || pendingJobClaims.has(folder) || jobs.get(folder)?.status === 'downloading');

/**
 * Why a manual fetch or a fill must wait, when it must (#116): a renumber is pending review or half-applied, and
 * every chapter fetched now would land under a number the plan is about to move -- the plan would only grow. A
 * fill from another source into a posting-order series is refused for good: that source's numbers are not ours.
 */
function renumberRefusal(s: { numbering?: string | null; numbering_pending?: string | null; renumber_plan?: unknown; source_id?: string | null }, source?: string) {
  if (s.numbering_pending || s.renumber_plan) {
    return { error: 'renumber_pending', message: 'This series is waiting to be renumbered. Review it on the series page first.' };
  }
  if (s.numbering === 'posting_order' && source && source !== s.source_id) return { error: 'posting_order', message: POSTING_ORDER_REFUSAL };
  return null;
}
onRenumbered((folder, map) => {
  const j = jobs.get(folder);
  if (!j) return;
  const moved = (ns: number[] | undefined) => ns
    && [...new Set(ns.map((n) => map.get(numKey(n))).filter((n): n is number => n !== undefined))].sort((a, b) => a - b);
  j.left = moved(j.left);
  j.short = moved(j.short);
  j.unscanned = moved(j.unscanned);
  if (j.errors) j.errors = new Map([...j.errors].flatMap(([n, e]) => { const to = map.get(numKey(n)); return to === undefined ? [] : [[to, e] as const]; }));
});

export interface DownloadJobInput {
  folder: string;
  title: string;
  seriesId: string;
  /**
   * Ascending. Every copy carries `source`: the adapter it is fetched through. A copy marked `pinned` is
   * one a person picked by name (a versions-list pick): it is fetched from that source and no other.
   */
  chapters: Array<SourceChapter & { pinned?: boolean }>;
  /** OUR series row's metadata, never a candidate's -- see the note on `meta` inside the loop. */
  meta: DownloadInput['meta'];
  /** What the downloads view says started it (lib/downloadActivity.ts). Default: a Fetch. */
  origin?: Origin;
  /**
   * Which sources THIS viewer may reach (visibility.sourceAllowedFor), for the copies the job may fall
   * back to: a capped member's fetch must not have the server take a chapter from an adult source on
   * their behalf. Absent = every source (the admin's routes; admins are unrestricted by construction).
   */
  allowed?: (source: string) => boolean;
  /** Current authority for the exact source copy, re-read inside its source gate. Pins do not bypass this. */
  sourceAllowedNow?: (chapter: SourceChapter) => Promise<boolean>;
  /**
   * Called once per chapter with whether it landed: right after its attempt, or at the end of the job for
   * a chapter the job never reached (a full disk, a refusing source, a shutdown). The refetch route uses it
   * to drop or put back the copy it set aside; a job that ends must settle every chapter it was given, or
   * a chapter skipped by a refusal would leave its old file renamed away for good.
   */
  onSettled?: (ch: SourceChapter, landed: boolean) => Promise<void>;
  /** Who asked: they may cancel it (#82). */
  by?: string;
}

/** The sentence on a job that stopped because someone pressed Cancel. */
/** Set a card's reason: its English, and its codes beside it. */
function tell(j: Job, ...parts: Array<Part | null | false>): void {
  j.reason = english(parts);
  j.reasonSaid = saids(parts);
}
/** "3 of 5 chapters saved.", after the sentence that says why the job stopped. */
const savedSoFar = (j: Job) => joined('period', say('job.saved', { done: j.done, total: j.total }));
/** A cancelled job's reason: how far it got, and what it lost before the Cancel. */
const cancelledParts = (j: Job, failures: number) => [
  say('job.cancelled', { done: j.done, total: j.total }),
  failures > 0 && joined('sentence', say('job.notSaved', { n: failures })),
];

/**
 * Fetch a list of chapters into a series folder as one job card, detached from the request.
 *
 * This is the fill's loop, lifted out so a manual fetch of ghost chapters and an admin's "fetch again"
 * run the same code rather than three copies of it. The job answers `total` at once; the work happens
 * after, and the client polls GET /api/sources/jobs. The generalisations over the fill's original: each
 * copy names its own source (the fill's chapters all name one, so it behaves as before); a source that
 * refuses is not asked again but the others still are; a copy that fails is taken from another FOLLOWED
 * source that lists the same number, or saved with placeholder pages when enough of it arrived
 * (lib/chapterFallback.ts -- the one download policy every loop shares); the loop ends when every source
 * the job could still draw on is refusing, which for a series with one source is the first refusal,
 * exactly as before; and it checks `runtime.stopping` between chapters, as the updater's does, so a
 * `docker compose up -d` mid-fetch ends at a chapter boundary instead of mid-write.
 *
 * The job never hunts for a NEW source: a person is watching this card, and a search across six sites is
 * the sweep's to run tonight, once, on its own budget. A copy the person picked by name (`pinned`) is
 * never switched either.
 *
 * The caller has already authorised the chapters and recorded the audit line; this function does neither.
 */
/** A scan that throws is logged, never swallowed: with nothing in the log, #109 had nothing to go on. */
const logScanError = (e: unknown) => console.warn(`[scan] library scan threw: ${(e as Error)?.message || e}`);

/**
 * Who may see what the Downloads view lists (v0.49.0): one rule, in one place, for job cards, the activity
 * feed, a run's current series and -- keyed by series id rather than folder -- the slow archive's rows (#117).
 *
 * A folder's series row decides, through browsable(): library grants, the age cap and the 18+ hide, the same
 * rule as the series themselves, since a title is a listing. A folder with no row yet (an add whose first
 * chapter has not been scanned in) is its starter's and an admin's: it cannot be in anyone's library yet. One
 * query per poll, whatever the lists hold.
 *
 * Its starter keeps their own download whatever the row says (the owner's call): an add can land in a library
 * the member has no grant to, or be rated above their cap once scanned, and the card -- progress, Cancel, the
 * reason it failed -- used to vanish mid-download, from the add dialog polling it too. They typed that title
 * themselves, so its title is no leak; what the row would add is. So an item names the series' id or carries
 * its cover only when the viewer may browse the row (`openId` here, `cardFor` for the cards).
 *
 * Before v0.49.0 job cards were filtered only while the 18+ hide was on, so a member walled off from a library
 * by grant or age cap still received every card's title. And a failed lookup showed everything; now it reads
 * as "no row", so each item goes to its starter and admins only -- closed, not open.
 */
async function downloadsAudience(ctx: ViewCtx, me: string | null, admin: boolean, keys: { folders: Iterable<string>; seriesIds?: Iterable<string> }) {
  const folders = [...new Set(keys.folders)];
  const ids = [...new Set(keys.seriesIds ?? [])].filter(Boolean);
  const p = new Params();
  const rows = folders.length || ids.length
    ? await q<{ id: string; folder: string; ok: boolean }>(
      `SELECT s.id, s.folder, (${browsable('s', ctx, p)}) AS ok FROM lib_series s
        WHERE s.folder = ANY(${p.add(folders)}) OR s.id = ANY(${p.add(ids)})`,
      p.values as any[],
    ).catch(() => [])
    : [];
  const { byFolder, okIds } = speakingRows(rows, folders);
  const mine = (by: string | null | undefined) => !!by && by === me;
  return {
    /** The row that speaks for a folder, when it has one: its id, and whether this viewer may browse it. */
    row: (folder: string) => byFolder.get(folder),
    /**
     * The folder's series id, for an item to name -- only when this viewer may browse that row: a starter
     * shown their own download in a library they cannot open gets the title they typed, not a way in.
     */
    openId: (folder: string) => { const s = byFolder.get(folder); return s?.ok ? s.id : undefined; },
    /**
     * May this viewer see a download into `folder` that `by` started. Reintroduce by answering `s.ok` alone for
     * a folder with a row: "a starter keeps their own card when it lands where they cannot browse" in
     * downloadsView.int.test.ts finds no card.
     */
    folder: (folder: string, by: string | null | undefined) => {
      const s = byFolder.get(folder);
      if (reservedPrivateFolder(folder) && privateFolderOwner(folder) !== me) return false;
      return s ? s.ok || mine(by) : admin || mine(by);
    },
    /** May this viewer see series `id`: a run's current series now, the archive's rows with #117. */
    series: (id: string) => okIds.has(id),
  };
}
type DownloadsAudience = Awaited<ReturnType<typeof downloadsAudience>>;
async function downloadViewer(userId:string):Promise<ViewCtx|null>{
  try{
    const account=await one<{role:string;disabled:boolean;perms:{canDownload?:boolean}}> ('SELECT role,disabled,perms FROM users WHERE id=$1',[userId]);
    if(!account || account.disabled || account.role!=='admin' && account.perms?.canDownload===false)return null;
    const viewer=await viewCtxFor(userId,account.role);
    if(viewer.libraryIds && (!viewer.libraryIds.length || viewer.libraryIds.includes('')))return null;
    return viewer;
  }catch{return null;}
}


/**
 * `downloadsAudience`'s rows, sorted out: the row that speaks for each asked-for folder, and the ids this viewer
 * may browse. A folder can have a deleted twin beside its live row (lib/library.ts persistScan): the row this
 * viewer can browse is the one that speaks for it, whichever the query returned first -- `browsable` already
 * refuses a deleted or merged row. Apart from the query so a test can hand it both orders: the heap's order is
 * the database's to choose. Reintroduce by keeping the first row a folder meets (`if (!had)` alone): "the
 * browsable twin speaks for the folder, whichever comes first" in downloadsView.int.test.ts reads the deleted one.
 */
export function speakingRows(rows: ReadonlyArray<{ id: string; folder: string; ok: boolean }>, folders: Iterable<string>) {
  const wanted = new Set(folders);
  const byFolder = new Map<string, { id: string; ok: boolean }>();
  const okIds = new Set<string>();
  for (const r of rows) {
    if (r.ok) okIds.add(r.id);
    if (!wanted.has(r.folder)) continue;
    const had = byFolder.get(r.folder);
    if (!had || (r.ok && !had.ok)) byFolder.set(r.folder, { id: r.id, ok: r.ok });
  }
  return { byFolder, okIds };
}

/**
 * The download activity (lib/downloadActivity.ts) as one viewer may see it: every chapter coming in, whatever
 * started it, by the Downloads view's one rule (`downloadsAudience`). Who started a download is not sent, only
 * whether it was this viewer.
 */
function activityFor(seen: DownloadsAudience, me: string | null, { active, recent }: ReturnType<typeof listActivity>) {
  const shown = (e: ActivityEntry) => seen.folder(e.folder, e.by);
  // A series' first chapter from the slow archive is listed once the library holds it (lib/archive.ts
  // archiveScanPending). Reintroduce by listing it at once: "listed in the downloads once the library holds it" in
  // archive.int.test.ts finds it listed while its scan is held.
  const inLibrary = (e: ActivityEntry) => e.origin !== 'archive' || !archiveScanPending(e.folder, e.number);
  const out = ({ by, heldAt: _h, source, ...e }: ActivityEntry) => ({
    ...e, seriesId: seen.openId(e.folder) ?? null, source: getSource(source)?.name ?? source, mine: !!by && by === me,
  });
  return { active: active.filter(shown).map(out), recent: recent.filter((e) => shown(e) && inLibrary(e)).map(out) };
}

/**
 * Does GET /api/sources/jobs hand this viewer this card: the folder's rule (`downloadsAudience`), and a FAILED
 * card only to its starter and admins on top of that -- it is never swept (sweepJobs), so a member would
 * otherwise carry everyone's failures for good. One function, because Cancel and Dismiss answer by it too.
 */
function receives(seen: DownloadsAudience, admin: boolean, me: string | null, folder: string, j: Job): boolean {
  return seen.folder(folder, j.by) && (admin || j.status !== 'error' || (!!j.by && j.by === me));
}

/**
 * A card as this viewer receives it. Who started a job stays on the server; `mine` says whether it is this
 * viewer's, which is what decides Cancel and Dismiss. `seriesId` from the folder's row when the job does not
 * name one: a Fetch, a fill or a refetch card never did, and the view needs it for a cover and a link. A card
 * shown only because this viewer started it, in a series they may not browse, keeps its title and loses the
 * id and the cover (`downloadsAudience`). Reintroduce by keeping them: "a starter keeps their own card when it
 * lands where they cannot browse" in downloadsView.int.test.ts reads the series id.
 */
function cardFor(seen: DownloadsAudience, me: string | null, folder: string, { by, seriesId, cover, short: _s, unscanned: _u, errors: _e, ...j }: Job) {
  const row = seen.row(folder);
  const open = !row || row.ok;
  return { folder, ...j, ...(open ? { seriesId: seriesId ?? row?.id, ...(cover ? { cover } : {}) } : {}), mine: !!by && by === me };
}

/**
 * How many chapters of one Fetch may come in at once, each from a different image server (v0.55.4, #158). Only a Fetch
 * whose chapters are the same release on several followed sources has more than one lane; every other job is one.
 */
const JOB_LANES = 3;
/** How often a job that found its folder taken by another writer looks again (startDownloadJob). */
const FOLDER_WAIT_MS = 500;

export function startDownloadJob(input: DownloadJobInput, reserved: DownloadJobClaim): { total: number };
export function startDownloadJob(input: DownloadJobInput): { total: number } | null;
export function startDownloadJob(input: DownloadJobInput, reserved?: DownloadJobClaim): { total: number } | null {
  const { folder, title, seriesId, chapters, meta } = input;
  const origin = input.origin ?? 'fetch';
  // The no-reservation form keeps the long-standing direct-helper behaviour: if a Rescan acquired its mark
  // between a route's check and this call, the detached job reserves its card and waits behind it. Routes that
  // mutate state before start use claimDownloadJob instead, which refuses an already-held shared folder.
  const claim = reserved ?? reserveDownloadJob(folder, seriesId, true);
  if (!claim) return null;
  if (claim.folder !== folder || pendingJobClaims.get(folder) !== claim.token) {
    if (reserved) throw new Error('download job reservation was lost');
    return null;
  }
  // From this instruction onward another synchronous claimant sees `activeJobFolders`; there is no unlocked turn
  // between consuming the reservation and publishing the job card.
  activeJobFolders.add(folder);
  jobs.set(folder, { title, total: chapters.length, done: 0, status: 'downloading', startedAt: Date.now(), origin, ...(input.by ? { by: input.by } : {}) });
  pendingJobClaims.delete(folder);
  const settle = async (ch: SourceChapter, landed: boolean) => {
    if (!input.onSettled) return;
    // A hook that throws must not take the job's tail with it: the scan and the stamps still have to run.
    await input.onSettled(ch, landed).catch((e) => console.warn(`[download] settle hook failed for ${folder} ch ${ch.number}: ${(e as Error)?.message || e}`));
  };
  const nameOf = (id: string) => getSource(id)?.name ?? id;

  void withOrigin(origin, input.by ?? null, async () => {
    let failures = 0;
    // What this job wrote, for the provenance stamp; a skipped copy was already on disk and is not ours.
    const landed: Array<{ number: number; scanlator?: string; source?: string; missing?: number[]; title?: string; chapterId?: string }> = [];
    const settled = new Set<SourceChapter>();
    // Numbers that landed from a copy the person picked by name: stamped `picked_at` at the end, so the
    // nightly group upgrade (lib/repair.ts stepGroups) never swaps a chosen version for another group's.
    const pickedLanded: number[] = [];
    // Chapters whose file was already on disk (#109): nothing to fetch, but the scan at the end has to pick
    // them up, and when it does not the card says so instead of ending quietly after a second.
    const onDisk: number[] = [];
    // A source that has refused once this job is not asked again, but the others still are: a rate-limited
    // primary must not stop the follower's chapters. Each source costs at most one strike per job. Written
    // by the helper (a copy that earns `blockStatus` puts its source here) and read by it.
    const refusing = new Set<string>();
    // What the helper called the failure that switched a chapter, per source, so a LATER chapter whose
    // chosen copy is merely skipped for refusing can still be worded as "asked us to slow down" when a
    // 429 was what started it.
    const whyBySource = new Map<string, string>();
    // The sources this job may draw on: the copies' own, and everything the series follows (the listing's
    // other copies are only ever taken from followed sources -- the same rule as a manual fetch, where a
    // listing row's source is trusted only while the series follows it). Read once, before any download.
    const sources = new Set(chapters.map((c) => c.source ?? ''));
    const series = await one<{ source_id: string | null; numbering: string | null; source_prefs: unknown }>(
      'SELECT source_id, numbering, source_prefs FROM lib_series WHERE id = $1', [seriesId]).catch(() => null);
    const followed = new Set([
      ...(series?.source_id ? [series.source_id] : []),
      ...(await q<{ source_id: string }>('SELECT source_id FROM series_sources WHERE series_id = $1', [seriesId]).catch(() => [])).map((r) => r.source_id),
    ]);
    const exhausted = () => [...sources, ...followed].every((sid) => refusing.has(sid));
    // v0.79.0: a Fetch, a fill or an add's job that every source refuses hands what is left to "Finish downloads on their
    // own" (lib/finishDownloads.ts) -- first in its line, which comes back when a source can answer -- instead of
    // ending a card that a person must remember to press again. Reintroduce by dropping `handsOn`: "a Fetch job every
    // source refuses hands the rest on" in fetchRotation.int.test.ts finds source_checked_at unchanged.
    const handsOn = !!seriesId && (origin === 'fetch' || origin === 'add' || origin === 'fill') && await finishDownloadsOn().catch(() => false);
    // Whichever way it failed -- a full disk, every source refusing, chapters that would not save, a scan that
    // missed them -- a failed card says what is still to fetch (`Job.left`). Twice: the moment the loop stops,
    // because the library scan after it can take minutes and the card already reads failed; and at the very
    // end, where the last reasons to fail are known. Reintroduce by making this a no-op: "a job that ends in
    // error names the chapters it did not land" in downloadsView.int.test.ts finds no `left`.
    const noteLeft = () => { const j = jobs.get(folder); if (j?.status === 'error') noteShort(j, chapters, landed, onDisk); };
    /** The listing's other copies of a number, from followed sources; the helper drops the copy's own source. */
    const alternatesOf = async (n: number): Promise<SourceChapter[]> => {
      const row = await one<{ title: string | null; copies: ListingCopy[] }>(
        'SELECT title, copies FROM series_listing WHERE series_id = $1 AND number = $2::real', [seriesId, n]).catch(() => null);
      const open = await automaticCopiesFor(seriesId, row?.copies ?? []);
      return open.filter((c) => followed.has(c.source)).map((c) => copyToChapter(c, { number: n, title: row!.title }));
    };

    // Which other copies each chapter may come from (v0.55.4, #158): the same release on the series' other followed
    // sources (lib/seriesListing.ts sameRelease), so that a Fetch all is spread over the sites that carry it rather than
    // asked of one -- faster, and less likely to be refused. Only a Fetch of chapters the release rules chose: never a
    // copy a person picked (`pinned`), nor a number they once picked a version of (lib_books.picked_at), nor a fill's,
    // a refetch's or an add's, nor on a series numbered by posting order or with a source order of its own.
    // Reintroduce by leaving `copiesOf` empty: "a Fetch all is spread over two image servers" in
    // fetchRotation.int.test.ts takes every chapter from the chosen site, one at a time.
    const copiesOf = new Map<SourceChapter, SourceChapter[]>();
    const loose = origin === 'fetch' && series?.numbering !== 'posting_order'
      && !cleanSourceOrder((series?.source_prefs as { priority?: unknown } | null)?.priority).length
      ? chapters.filter((c) => !c.pinned) : [];
    if (loose.length) {
      const nums = loose.map((c) => c.number);
      const picked = new Set((await q<{ number: number }>(
        'SELECT number FROM lib_books WHERE series_id = $1 AND number = ANY($2::real[]) AND picked_at IS NOT NULL', [seriesId, nums],
      ).catch(() => [])).map((r) => Number(r.number)));
      const rows = new Map((await q<{ number: number; title: string | null; copies: ListingCopy[] }>(
        'SELECT number, title, copies FROM series_listing WHERE series_id = $1 AND number = ANY($2::real[])', [seriesId, nums],
      ).catch(() => [])).map((r) => [Number(r.number), r] as const));
      for (const ch of loose) {
        const row = rows.get(ch.number);
        const own = row?.copies?.find((c) => c.source === ch.source && c.sourceId === ch.sourceId);
        if (!row || !own || picked.has(ch.number)) continue;
        const open = await automaticCopiesFor(seriesId, row.copies);
        if (!open.includes(own)) continue;
        const same = sameRelease(own, open, { followed, langOf: declaredLang }).slice(1);
        if (same.length) copiesOf.set(ch, same.map((c) => copyToChapter(c, { number: ch.number, title: row.title })));
      }
    }

    // One lane per image server, at most JOB_LANES: the chapters of one Fetch come in side by side only from different
    // rate keys (lib/pace.ts rateKeyOf) -- two sites on one image server are one site, and a second lane there would only
    // ask it twice as often. A job nothing can rotate is one lane, chapter after chapter, exactly as before.
    // Reintroduce `lanes = 1`: "a Fetch all is spread over two image servers" never has the two at once; by keying the
    // lanes by source (laneOn): "two sources on one image server are one site" downloads two chapters at once on it.
    const lanes = copiesOf.size ? JOB_LANES : 1;
    const pending = [...chapters];
    const running = new Set<{ source: string; done: Promise<void> }>();
    /** Chapters this job has started per rate key: what a chapter's copies are taken in turn by. */
    const used = new Map<string, number>();
    let stop = false;
    const laneOn = (src: string) => { const key = rateKeyOf(src); return [...running].some((l) => rateKeyOf(l.source) === key); };

    /**
     * Of a chapter's copies, the one to start now: on a rate key no lane of this job is on, from a source that may be
     * asked (loaded, allowed, switched on, out of a cooldown, not refusing this job), at full speed and not resting
     * before one that is slowed (lib/pace.ts), then the key this job has asked least, then the chapter's own copy. Both
     * by key, so two sites on one image server are one: they are busy together and asked as often as one, and the
     * chapter's own copy wins their tie. Null: wait for a lane to free. A chapter none of whose sources may be asked goes
     * as its own copy, as before rotation: the helper skips a refusing source and turns to the alternates.
     * Reintroduce by counting `used` per source: "two sources on one image server are one site" in
     * fetchRotation.int.test.ts takes turns between them.
     */
    const pickCopy = async (ch: SourceChapter, may: (src: string) => Promise<boolean>): Promise<SourceChapter | null> => {
      const others = copiesOf.get(ch);
      if (!others) return laneOn(ch.source ?? '') ? null : ch;
      let best: { c: SourceChapter; slow: number; n: number } | null = null;
      let anyMay = false;
      for (const c of [ch, ...others]) {
        const src = c.source ?? '';
        if (!(await may(src))) continue;
        anyMay = true;
        if (laneOn(src)) continue;
        const slow = paceLevel(src) || restLeft(src) ? 1 : 0;
        const n = used.get(rateKeyOf(src)) ?? 0;
        if (!best || slow < best.slow || (slow === best.slow && n < best.n)) best = { c, slow, n };
      }
      if (best) return best.c;
      return anyMay || laneOn(ch.source ?? '') ? null : ch;
    };

    /** One chapter, start to settle: the old loop's body, for whichever copy pickCopy chose. `ch` is what the job was given. */
    const runOne = async (ch: SourceChapter & { pinned?: boolean }, use: SourceChapter): Promise<void> => {
      settled.add(ch);
      let out;
      try {
        // A detached job can outlive a scanlator-settings save. Recheck the selected copy immediately
        // before the helper starts network work. Only a versions-list pick may deliberately override a
        // block; if an automatic choice was blocked meanwhile, take the freshly ranked open copy instead.
        // A brand-new add has no series id (persistScan mints its row after chapter one lands), so there is no
        // per-series decision to re-read yet. Treating that missing decision as a block drops the first chapter
        // before downloadChapter can start it. Existing series still re-read the effective blocklist here.
        if (seriesId && !ch.pinned && !(await automaticChapterAllowedFor(seriesId, use))) {
          const next = (await alternatesOf(ch.number))[0];
          if (!next) { await settle(ch, false); return; }
          use = next;
        }
        /**
         * `meta` comes from OUR series row, never from the candidate.
         *
         * `downloadChapter` writes meta.series into the CBZ's ComicInfo <Series>, and every persistScan
         * re-reads the FIRST chapter's ComicInfo and overwrites the series row's title, summary, author,
         * status, genres and web from it (lib/library.ts, ON CONFLICT DO UPDATE). Filling a gap at the
         * START of a series writes the new first chapter -- so passing the candidate's title here would
         * silently rename the series, for everyone, on the next scan. It fires even when the match is
         * RIGHT, because a right match is often under a different English title.
         */
        out = await downloadWithFallback({
          seriesId, title, folder, meta, chapter: use,
          alternates: () => alternatesOf(ch.number),
          refusing, allowed: input.allowed, hunt: undefined,
          // A pre-row helper job has no per-series release policy to re-read. It may bypass that missing decision
          // only when its caller supplied an exact current-source capability; a blank id by itself stays closed.
          automaticAllowed: async (candidate) => (!seriesId && !!input.sourceAllowedNow)
            || await automaticChapterAllowedFor(seriesId, candidate),
          sourceAllowedNow: async candidate=>{
            if(input.by && seriesId){
              const viewer=await downloadViewer(input.by);
              if(!viewer || !(await seriesVisible(seriesId,viewer)) || !sourceAllowedFor(getSource(candidate.source??''),viewer.maxAgeRating))return false;
            }
            return input.sourceAllowedNow ? input.sourceAllowedNow(candidate) : seriesFollowsSource(seriesId,candidate.source??'');
          },
        });
      } catch (e: any) {
        const j = jobs.get(folder);
        if (e?.diskFull) {
          if (j) { j.status = 'error'; tell(j, say('job.noSpace', { error: String(e.message) }), savedSoFar(j)); j.finishedAt = Date.now(); }
          await settle(ch, false);
          stop = true;
          return;
        }
        throw e;
      }
      const j = jobs.get(folder);
      if (out.kind === 'landed' || out.kind === 'partial') {
        landed.push({
          number: ch.number, scanlator: out.chapterUsed.scanlator, source: out.via, title: out.chapterUsed.title, chapterId: out.chapterUsed.sourceId,
          ...(out.kind === 'partial' ? { missing: out.missing.map((i) => i + 1) } : {}),
        });
        if (ch.pinned && !out.switched) pickedLanded.push(ch.number);
        if (j) {
          j.done++;
          if (out.switched) {
            const why = out.switched.why === 'refusing' ? whyBySource.get(out.switched.from) ?? 'refusing' : out.switched.why;
            whyBySource.set(out.switched.from, why);
            (j.switched ??= []).push({ number: ch.number, from: out.switched.from, to: out.via, why });
            tell(j, why === 'rate_limited'
              ? say('job.slowedDown', { from: nameOf(out.switched.from), to: nameOf(out.via) })
              : say('job.switched', { from: nameOf(out.switched.from), number: ch.number, to: nameOf(out.via) }));
          }
          if (out.kind === 'partial') {
            j.partial = (j.partial ?? 0) + 1;
            tell(j, say('job.partial', { number: ch.number, n: out.missing.length }));
          }
          // This folder, not the library: a full pass is hours on a large library, and until it reaches this
          // folder the series has no row -- Discover offers it again, and adding it again finds the file on disk.
          if (j.done % 5 === 0) await persistScan(folder).catch(logScanError);
        }
        await settle(ch, true);
      } else if (out.kind === 'skipped') {
        // On disk already, or its source is refusing with nothing else to ask: neither is this job's
        // failure, and neither advances the bar.
        if (out.why === 'on_disk') onDisk.push(ch.number);
        await settle(ch, false);
      } else {
        failures++;
        await noteChapterFailure({ seriesId, title, number: ch.number, sourceId: out.via, err: out.err });
        await settle(ch, false);
        if (refusing.has(out.via)) {
          if (j) {
            tell(j, handsOn && exhausted() ? say('job.stoppedWillFinish', { source: nameOf(out.via) }) : say('job.stopped', { source: nameOf(out.via) }), savedSoFar(j));
            if (exhausted()) { j.status = 'error'; j.finishedAt = Date.now(); }
          }
        } else if (j) {
          tell(j, say('job.failed', { n: failures, error: noteError(j, ch.number, out.err) }));
        }
        // NOT counted: a chapter that was not written must never advance the bar.
      }
      // Every source this job could draw on has refused: the rest of the queue has nowhere to land.
      if (refusing.size && exhausted()) {
        if (j && j.status !== 'error') { j.status = 'error'; if (j.reason === undefined) tell(j, say('job.saved', { done: j.done, total: j.total })); j.finishedAt = Date.now(); }
        stop = true;
      }
    };

    // Start what may start, wait for a lane, again. Stopping (a shutdown, Cancel #82, a full disk, every source refusing)
    // is between chapters, never mid-write: what is in flight finishes, nothing new starts.
    const halted = () => stop || runtime.stopping || !!jobs.get(folder)?.cancelRequested;
    // ⚠️ Another writer may have taken the folder between the route's jobBusy check and this start -- every route that
    // starts a job awaits a listing refresh, the chapters' states or an audit entry in between: a Rescan everything
    // Apply (lib/rescan.ts holdSeries), the slow archive's chapter, Fetch newest or a repair holds it in busyFolders.
    // None of them looks again once it has it, and the lanes below would write beside it, into a series being judged or
    // renumbered. So the job waits for it to let go; from here on the job's own card holds the folder (jobBusy), and
    // nothing else takes it. Reintroduce by dropping the wait: "a Fetch that starts while a Rescan holds its series
    // waits for it" in fetchRotation.int.test.ts lands a chapter while the folder is held.
    while (busyFolders.has(folder) && !halted()) await new Promise((r) => setTimeout(r, FOLDER_WAIT_MS));
    while (pending.length && !halted()) {
      // Whether a source may be asked, read once per round rather than once per chapter: a Fetch all is 300 of them.
      const asked = new Map<string, Promise<boolean>>();
      const may = (src: string) => {
        let v = asked.get(src);
        if (!v) {
          v = (async () => !!src && !!getSource(src) && !refusing.has(src) && (!input.allowed || input.allowed(src))
            && !(await isDisabled(src).catch(() => false)) && !(await blockedNow(src).catch(() => null)))();
          asked.set(src, v);
        }
        return v;
      };
      while (running.size < lanes && pending.length && !halted()) {
        let next: { i: number; use: SourceChapter } | null = null;
        for (let i = 0; i < pending.length && !next; i++) {
          const use = await pickCopy(pending[i], may);
          if (use) next = { i, use };
        }
        if (!next) break;
        const ch = pending.splice(next.i, 1)[0];
        const key = rateKeyOf(next.use.source ?? '');
        used.set(key, (used.get(key) ?? 0) + 1);
        const lane = { source: next.use.source ?? '', done: Promise.resolve() };
        lane.done = runOne(ch, next.use).finally(() => { running.delete(lane); });
        running.add(lane);
      }
      if (!running.size) break; // nothing could start and nothing is running: nothing ever will
      await Promise.race([...running].map((l) => l.done));
    }
    await Promise.all([...running].map((l) => l.done));
    noteLeft();
    if (handsOn && refusing.size && exhausted()) {
      await backFirst(seriesId);
      // v0.80.0: and the scout looks for the rest elsewhere (lib/sourceScout.ts). A fill's chapters came from a source
      // the series may not follow: it is the first the scout tries. Reintroduce by dropping it: "a Fetch job every
      // source refuses hands the rest on" in fetchRotation.int.test.ts finds no request.
      const rest = leftOf(chapters, landed, onDisk);
      // With the series' auto-update off, the finishing sweep comes back for these and for nothing else
      // (lib/finishDownloads.ts owed_numbers): the card says they will download on their own.
      await owe(seriesId, shortOf(chapters, landed, onDisk));
      await requestScout(seriesId, origin === 'fill' ? 'capped' : 'refused', {
        numbers: rest, ...(origin === 'fill' ? { seeds: [...new Set(chapters.map((c) => c.source ?? '').filter(Boolean))] } : {}),
      });
    }
    // Settled BEFORE the scan, so a copy the hook puts back is on disk when the scanner looks.
    for (const ch of chapters) if (!settled.has(ch)) await settle(ch, false);
    // This folder, not the library (see persistScan): the row must exist before the check below reads it, and
    // on a large library a full pass is hours away.
    await persistScan(folder).catch((e) => console.warn(`[download] ${folder}: the library scan after the job threw: ${(e as Error)?.message || e}`));
    // On disk and still not in the library after that scan: the file is there and the scanner did not index it.
    // Said on the card, because a Fetch that ends in a second with nothing added looks exactly like a Fetch that
    // worked (#109). EVERY chapter this job put there -- landed or found already on disk -- and by its FILE:
    // v0.48.0 checked only the ones found on disk, by series and number, so a chapter that downloaded into a
    // folder the scan never reached ended "done", and one the library held from another folder read as fine.
    // Reintroduce by checking `onDisk` alone: "a Fetch whose download the scan never reaches says so" in
    // scanResilience.int.test.ts ends `done`.
    const unindexed = await notInLibrary(folder, [...landed.map((l) => l.number), ...onDisk]).catch(() => [] as number[]);
    await setBookDates(folder, chapters).catch(() => {});
    await setBookMeta(folder, landed).catch(() => {});
    if (pickedLanded.length) {
      await q('UPDATE lib_books SET picked_at = now() WHERE series_id = $1 AND number = ANY($2::real[]) AND pruned_at IS NULL',
        [seriesId, pickedLanded]).catch(() => {});
    }
    const j = jobs.get(folder);
    if (j && unindexed.length) {
      j.status = 'error'; j.finishedAt = Date.now();
      j.unscanned = unindexed;
      tell(j, ...notInLibraryParts(folder, unindexed));
    }
    // A cancelled job says so, and ends `done`: stopping was the request, not a failure. A chapter that
    // failed before the Cancel is still counted in the sentence, so nothing it lost goes unreported.
    if (j && j.status !== 'error' && j.cancelRequested) {
      j.cancelled = true; j.status = 'done'; j.finishedAt = Date.now();
      tell(j, ...cancelledParts(j, failures));
      if (seriesId) await disown(seriesId, chapters.map((c) => c.number)); // an add's chapters, tried again and then stopped
    } else if (j && j.status !== 'error') { j.status = failures ? 'error' : 'done'; j.finishedAt = Date.now(); }
    noteLeft();
  }).catch((e) => {
    const j = jobs.get(folder);
    if (j?.status === 'downloading') {
      j.status = 'error';
      j.finishedAt = Date.now();
      tell(j, say('job.failed', { n: 1, error: String((e as Error)?.message || e).slice(0, 120) }));
    }
    console.warn(`[download] ${folder}: detached job threw: ${(e as Error)?.message || e}`);
  }).finally(() => { activeJobFolders.delete(folder); });

  return { total: chapters.length };
}

/** Canonical title key used for dedupe, grouping and "already in library" checks. */
export const norm = (t: string) => t.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{M}\p{N}]+/gu, '');

// Provider order for cross-source "find": by each source's declared preferredOrder (Aqua = 0), then
// registry/load order. Derived from the loaded sources so it works with whatever the user has installed.
function findOrder(): string[] {
  return listSources().slice().sort((a, b) => (a.preferredOrder ?? 999) - (b.preferredOrder ?? 999)).map((s) => s.id);
}
// The title-match rule (`pickBest`, `pickBestScored`, `MatchConfidence`) moved to lib/titleMatch.ts in
// v0.40.0 so the source hunt -- a lib -- can apply it without importing this route. Re-exported so the
// type keeps its old address for anyone who imported it from here.
import { pickBest, pickBestScored, type MatchConfidence } from '../lib/titleMatch';
import { withOrigin, listActivity, dismissFailed, type Origin, type ActivityEntry } from '../lib/downloadActivity';
import { cleanGenres } from '../lib/genres';
export type { MatchConfidence };

/**
 * Which library series a Discover item is (v0.56.0, lib/discoverIdentity.ts heldFor): its very source series, then any
 * name the series goes by -- each followed source's own name for it included -- then the work its name is known to be.
 * Before, only the library's own title was compared, by an ASCII-only key: a series followed on a site that spells it
 * differently, held under another name, or named in another script, read as not held. Every series holding it, with the
 * language each is in, so `owned` below can answer for this source's language. On the server, not the viewer: whether
 * adding this would be a second copy is a property of the server (the add route's duplicate check reads it the same way).
 */
function heldOf(idx: LibraryIndex, item: { title: string; sourceId: string; author?: string | null }, source: string): Held[] {
  return heldFor(idx, { source, sourceId: item.sourceId, title: item.title, author: item.author });
}

/** One series per id, in the order found: a card's providers may point at the same series more than once. */
const uniqueHeld = (all: Held[]): Held[] => all.filter((h, i) => all.findIndex((x) => x.id === h.id) === i);

/**
 * One source's items as Discover answers them (v0.56.0): each with what its card says about the library for this
 * source's language (`owned` below), the work its card folds by (`work`), and whether the library holds that work in ANY
 * language (`owned`: browsing leaves those out, search marks them). Names nobody has looked up yet are queued for the
 * online lookups, which never hold this answer up. A library that cannot be read is an empty one, as it always was here.
 */
async function decorate<T extends { title: string; sourceId: string; author?: string | null }>(items: T[], source: string, ctx: ViewCtx) {
  const idx = await libraryIndex(ctx).catch(() => noIndex());
  const may = await nameableFor(idx, ctx);
  noteTitles(items.map((r) => r.title));
  return items.map((r) => {
    const held = heldOf(idx, r, source);
    const seen = held.filter((h) => may(h.id));
    return { ...r, ...owned(held, source, seen), work: workOf(idx, { source, sourceId: r.sourceId, title: r.title, author: r.author }, seen), owned: held.length > 0 };
  });
}

/**
 * What a card says about the library for ONE source's copy of a title (v0.52.0): `inLibrary` when a series holding
 * the title is in that source's language -- a source in every language ("all") owns it in any -- the languages the
 * library holds it in, and the entry to open: the one in the source's language, else the first. `lang` is what the
 * source declares, null when it says nothing: the add dialog's language chip, and its "Sources that do not say".
 * Reintroduce by answering `inLibrary: !!held.length`: "a Spanish provider of a title held in English is not owned"
 * in editions.int.test.ts reads true.
 */
function owned(held: Held[] | undefined, source: string, seen: Held[] = held ?? []): { inLibrary: boolean; librarySeriesId?: string; libraryLangs?: string[]; lang: string | null } {
  const lang = canonLang(getSource(source)?.lang);
  if (!held?.length) return { inLibrary: false, lang };
  const serves = sourceLanguage(source);
  const mine = serves === 'any' ? held[0] : held.find((h) => sameLanguage(h.lang, serves));
  // `inLibrary` is the server's fact (would adding this be a second copy); the id and the languages only from `seen`, the
  // series this viewer may open (nameableFor, v0.69.1).
  if (!seen.length) return { inLibrary: !!mine, lang };
  const shown = serves === 'any' ? seen[0] : seen.find((h) => sameLanguage(h.lang, serves));
  return { inLibrary: !!mine, librarySeriesId: (shown ?? seen[0]).id, libraryLangs: [...new Set(seen.map((h) => h.lang))], lang };
}

/**
 * A search card carrying several providers: owned only when EVERY provider's language is held, so a card with an
 * English and a Spanish provider stays addable while only the English edition is here. Each provider says for
 * itself (`inLibrary`, `lang`): the add dialog marks the held ones "in your library".
 */
function ownedGroup<G extends { providers: Array<{ source: string }> }>(g: G, held: Held[] | undefined, seen: Held[] = held ?? []) {
  const providers = g.providers.map((p) => {
    const o = owned(held, p.source);
    return { ...p, inLibrary: o.inLibrary, lang: o.lang };
  });
  const mine = providers.find((p) => p.inLibrary);
  return {
    ...g, providers,
    inLibrary: providers.length > 0 && providers.every((p) => p.inLibrary),
    // Named only from the series this viewer may open, as owned() above.
    ...(seen.length ? {
      librarySeriesId: (mine ? owned(held, mine.source, seen).librarySeriesId : undefined) ?? seen[0].id,
      libraryLangs: [...new Set(seen.map((h) => h.lang))],
    } : {}),
  };
}

/**
 * How long one source gets to answer "what is new".
 *
 * This handler was the only one of its siblings with no bound of its own: `search-all` caps the adapter at
 * 20s and `find` at 25s, while this called `src.latest()` bare and inherited whatever the adapter allowed
 * itself -- 30s for Suwayomi, 95s for a FlareSolverr-backed site. Production's worst measured call was 63.5s
 * for a single source, against a median of 355ms. Eight seconds is well past the p90 of 2.5s.
 */
const LATEST_TIMEOUT = env.SOURCE_LATEST_TIMEOUT_MS;
/** The add dialog's "find this title" asks this many sources at a time (v0.59.0, /api/sources/find). */
const FIND_AT_ONCE = 6;
/**
 * A listing's budget (v0.59.0, lib/sources/budget.ts): 45 s behind the Cloudflare solver, where a cold solve takes 15-25 s.
 * The search gives those sources the whole solver budget (90 s); a wall caps it lower so a dead site does not hold its
 * Still loading card for a minute and a half.
 */
const listBudget = (src: SourceAdapter) => listBudgetFor(src);
const LATEST_TTL = 10 * 60_000;
/** What the two lookups an add must do inline are allowed to take. Matches the /find handler's budget. */
const ADD_LOOKUP_TIMEOUT = 20_000;
/** The wall an edition search (GET /api/sources/edition-candidates?lang=) may take over all its sources and names. */
const EDITION_SEARCH_MS = 30_000;

/**
 * What `/api/sources/detail` just fetched, so an add does not fetch it all over again.
 *
 * The add dialog calls `detail` to show the cover, summary and chapter count, and `add` then made the exact
 * same two calls seconds later -- on a Cloudflare source that is two more challenge solves, and it was
 * measured at 22.8s of an add that had already moved its downloading to the background. Ten minutes,
 * not the ninety seconds this began with: the dialog now fetches the detail of a card's first providers
 * the moment the card opens, and the person may read the summary, compare sources and come back, so the
 * pre-warm has to outlive a slow decision -- and a chapter list that is ten minutes old is still the list
 * the sweep would act on. Anything a person adds within that window is what the site said within it.
 *
 * Keyed by source and series only: this is what the SITE said, identical for every viewer, exactly like
 * `latestCache` above. The in-flight map is what makes the dialog's pre-warm and the pick a single fetch:
 * without it the pick, arriving while the pre-warm is still solving a challenge, started a second solve
 * of its own and waited for the slower of the two.
 */
const DETAIL_TTL = 600_000;
const detailCache = new Map<string, { at: number; series: SourceSeries | null; chapters: SourceChapter[] }>();
const detailInflight = new Map<string, Promise<{ series: SourceSeries | null; chapters: SourceChapter[] }>>();

export async function seriesAndChapters(src: SourceAdapter, sourceId: string):
  Promise<{ series: SourceSeries | null; chapters: SourceChapter[] }> {
  const key = `${src.id}:${sourceId}`;
  const hit = detailCache.get(key);
  if (hit && Date.now() - hit.at < DETAIL_TTL) return { series: hit.series, chapters: hit.chapters };
  const flying = detailInflight.get(key);
  if (flying) return flying;

  const fetchBoth = async (): Promise<{ series: SourceSeries | null; chapters: SourceChapter[] }> => {
    // In parallel. `add` ran these one after the other while `detail` had always run them together, so an
    // add paid the sum of two solves where the dialog beside it paid the larger of the two.
    //
    // `failed` is tracked separately from the empty value, because the two are indistinguishable otherwise:
    // both `getSeries` and `listChapters` answer a timeout or a throw with null/[], which is exactly what a
    // title with genuinely nothing on it looks like.
    let failed = false;
    // #115: what the lookup learned about the chapter stage is evidence for Health (non-escalating). Our own
    // timeout is not: a slow answer is not a failing source. ONE note per lookup, whichever call threw first:
    // both ask the same site about the same title, and on a broken extension both throw, so a note per call
    // made one lookup two failures in a row and two lookups "three in a row" (TRAFFIC_CONFIRM).
    let lookupError: string | undefined;
    const caught = (e: any) => {
      failed = true;
      if (!e?.selfTimeout) lookupError ??= String(e?.message || 'lookup failed');
    };
    const [series, chapters] = await Promise.all([
      withTimeout(src.getSeries(sourceId), budgetFor(src, ADD_LOOKUP_TIMEOUT)).catch((e) => { caught(e); return null; }),
      withTimeout(src.listChapters(sourceId), budgetFor(src, ADD_LOOKUP_TIMEOUT)).catch((e) => { caught(e); return [] as SourceChapter[]; }),
    ]);
    if (chapters.length) void noteStage(src.id, 'chapters', 'ok');
    else if (lookupError !== undefined) void noteStage(src.id, 'chapters', 'fail', { error: lookupError });
    // v0.49.1: when this pair is some series' MAIN source, its description is that series' own, and the other
    // names it lists are kept (lib/altTitles.ts) -- the fill scan's read of the series' own source is one of these.
    // Only names not stored yet: one an admin removed stays removed (its tombstone is the row already there).
    // Detached and never throwing: a lookup must not wait on, or fail over, a ledger of names.
    if (series?.summary) void learnFromMainSource(src.id, sourceId, series.summary);
    // v0.56.0: the other names the page lists join the work its title is (lib/discoverIdentity.ts), so a Discover card
    // under any of them folds with the card under the title. Detached, never throwing, like the line above.
    if (series?.summary && series.title) void learnPageNames(series.title, parseAltTitles(series.summary)).catch(() => {});
    // Only a real answer is remembered. Caching the failure -- which this did when the cache was added --
    // turns a hiccup into a confident "No readable chapters for this title on this source. Try a different
    // source." pinned for ten minutes, so retrying inside the window returns the same wrong advice. Before
    // the cache existed the same catch was here, but a retry worked; the cache is what made it stick. The
    // in-flight join below is not that: two callers of ONE attempt share its failure, and the next call
    // asks again.
    if (!failed) detailCache.set(key, { at: Date.now(), series, chapters });
    return { series, chapters };
  };

  // Registered before anything can await, and removed only if it is still the entry we put there -- the
  // `latestInflight` idiom below. ⚠️ Not named `run` (and this comment must not spell that declaration
  // out either): sourceSlow.int.test.ts finds the first arrow so named in this file's raw text and
  // expects it to be latestPage's, whose catch it inspects.
  const p = fetchBoth();
  detailInflight.set(key, p);
  void p.finally(() => { if (detailInflight.get(key) === p) detailInflight.delete(key); });
  return p;
}

/** Exposed for tests: the cache is process-global and would otherwise leak between cases. */
export function clearDetailCache(): void {
  detailCache.clear();
  detailInflight.clear();
  previewPages.clear();
}

/**
 * Forget what one source listed: an extension preference that changes how it numbers (#116) makes every cached
 * chapter list of that source wrong at once, and the add dialog would otherwise count by the old numbers for ten
 * minutes.
 */
export function clearDetailCacheFor(adapterId: string): void {
  for (const k of [...detailCache.keys()]) if (k.startsWith(`${adapterId}:`)) detailCache.delete(k);
  for (const k of [...previewPages.keys()]) if (k.startsWith(`${adapterId}\u0000`)) previewPages.delete(k);
}

/**
 * Reading a chapter from a source before adding the series (#91, @Squeaks72's idea, rebuilt).
 *
 * ⚠️ NO STRING FROM THE CALLER EVER REACHES A SOURCE'S PAGE FETCHER. The first version took a `chapterId` and
 * handed it to `getPageUrls`, and for the add-a-site engines that is `cfGet(chapterId)`: FlareSolverr's
 * browser, on the Docker network beside the database, visiting whatever a signed-in account named -- the same
 * hole v0.45.1 closed in the cover proxy (docs: memory uchiyomi-solver-ssrf). A chapter here is named by its
 * NUMBER in the listing the server itself fetched for that series (the add dialog's cached detail); the
 * series id is the one thing the caller names, and every engine already forces it onto the source's own host
 * (`rebase` in the site engines). The page bytes are then fetched by the server, by index, through the
 * guarded image fetcher (routes/images.ts), never from a URL the client sends.
 *
 * Refused outright for an account with an age limit: a preview reads a site's pages before any library -- and
 * so any library's rating -- is involved, and add-a-site sources declare nothing about their content.
 * Disabled and cooling-down sources are refused as everywhere else, the listing and page list are bounded
 * by the source's own time budget, and the answers are generic: a site's error text is not echoed back.
 */
export type PreviewRefusal = { code: 400 | 403 | 404 | 429 | 502; error: string; message: string };
const refused = (code: PreviewRefusal['code'], error: string, message: string): PreviewRefusal => ({ code, error, message });
export const isRefusal = (r: object): r is PreviewRefusal => 'code' in r && 'error' in r;

/** One chapter's page list, briefly: a 40-page chapter is 40 image requests that each need it. */
const PREVIEW_PAGES_TTL = 10 * 60_000;
const PREVIEW_PAGES_MAX = 200;
const previewPages = new Map<string, { at: number; urls: string[] }>();

export async function previewChapters(ctx: ViewCtx, source: string | undefined, sourceId: string | undefined):
  Promise<{ src: SourceAdapter; series: SourceSeries | null; chapters: SourceChapter[] } | PreviewRefusal> {
  if (ctx.maxAgeRating != null) return refused(403, 'age_limited', 'Previews are not available on an account with an age limit.');
  const src = source ? getSource(source) : null;
  if (!src || !sourceId || sourceId.length > 2048) return refused(400, 'bad_request', 'Name a source and a series on it.');
  if (!sourceAllowedFor(src, ctx.maxAgeRating)) return refused(403, 'source_denied', 'That source is not available on this account.');
  if (await isDisabled(src.id).catch(() => false)) return refused(403, 'disabled', `${src.name} is switched off.`);
  if (await blockedNow(src.id).catch(() => null)) return refused(429, 'cooldown', `${src.name} asked us to slow down. Try again later.`);
  const { series, chapters: raw } = await seriesAndChapters(src, sourceId);
  // Numbered as the add would number them (#116, lib/numbering.ts), so the chapter a preview calls 20 is the
  // chapter 20 the add lands.
  const chapters = numberingFor(raw, 'auto').chapters;
  // One copy per number, as an add would take it; an external link (pages === 0) cannot be read here either.
  const chosen = chooseReleases(chapters, await effectivePrefsFor(null, 0)).releases.filter((c) => c.sourceId && c.pages !== 0);
  if (!chosen.length) return refused(502, 'unreadable', 'That source did not list any chapters it can serve.');
  return { src, series, chapters: chosen };
}

/** The page list of the chapter numbered `number` in that listing, or why not. */
export async function previewPageList(ctx: ViewCtx, source: string | undefined, sourceId: string | undefined, number: unknown):
  Promise<{ src: SourceAdapter; chapter: SourceChapter; urls: string[] } | PreviewRefusal> {
  const r = await previewChapters(ctx, source, sourceId);
  if (isRefusal(r)) return r;
  const n = Number(number);
  const chapter = Number.isFinite(n) ? r.chapters.find((c) => c.number === n) : undefined;
  if (!chapter) return refused(404, 'not_listed', 'That chapter is not in the listing.');
  const key = `${r.src.id}\u0000${chapter.sourceId}`;
  const hit = previewPages.get(key);
  if (hit && Date.now() - hit.at < PREVIEW_PAGES_TTL) return { src: r.src, chapter, urls: hit.urls };
  const urls = await withTimeout(r.src.getPageUrls(chapter.sourceId), budgetFor(r.src, 20_000)).catch((e) => {
    // #115: page-stage evidence for Health, never a cooldown; our own timeout is not evidence.
    if (!e?.selfTimeout) void noteStage(r.src.id, 'pages', 'fail', { error: String(e?.message || 'getPageUrls failed') });
    return null;
  });
  if (urls?.length) void noteStage(r.src.id, 'pages', 'ok');
  if (!urls?.length) return refused(502, 'unreadable', 'That chapter would not load from the source.');
  if (previewPages.size >= PREVIEW_PAGES_MAX) previewPages.delete(previewPages.keys().next().value!);
  previewPages.set(key, { at: Date.now(), urls });
  return { src: r.src, chapter, urls };
}
/**
 * The page list of ONE named copy of a chapter of a library series, for the compare view (#241, @Squeaks72): unlike a
 * preview, which takes the copy the rules would pick for a number, this is the copy the admin is looking at. The copy
 * must be one the series' own listing holds (source and the source's chapter id), so the id is never a free-form request
 * to the source, and the series must be one `ctx` may see -- a hidden or merged series' listing is not read. Callers
 * check that the viewer is an admin, and the image route that its credential carries the admin scope.
 * Reintroduce by dropping the seriesVisible line: "a hidden series' copies are not served" in copyPages.int.test.ts.
 */
export async function copyPageList(seriesId: string, source: string | undefined, chapterId: string | undefined, ctx: ViewCtx):
  Promise<{ src: SourceAdapter; chapter: SourceChapter; urls: string[] } | PreviewRefusal> {
  const src = source ? getSource(source) : null;
  if (!src || !chapterId || chapterId.length > 2048) return refused(400, 'bad_request', 'Name a source and one of its chapters.');
  if (!(await seriesVisible(seriesId, ctx))) return refused(404, 'not_found', 'That series is not there.');
  const known = await one<{ n: number }>(
    'SELECT 1 AS n FROM series_listing WHERE series_id = $1 AND copies @> $2::jsonb LIMIT 1',
    [seriesId, JSON.stringify([{ source: src.id, sourceId: chapterId }])],
  );
  if (!known) return refused(404, 'not_listed', 'That copy is not in this series\u2019 listing.');
  if (await isDisabled(src.id).catch(() => false)) return refused(403, 'disabled', `${src.name} is switched off.`);
  if (await blockedNow(src.id).catch(() => null)) return refused(429, 'cooldown', `${src.name} asked us to slow down. Try again later.`);
  const chapter = { sourceId: chapterId, number: 0 } as SourceChapter;
  const key = `${src.id}\u0000${chapterId}`;
  const hit = previewPages.get(key);
  if (hit && Date.now() - hit.at < PREVIEW_PAGES_TTL) return { src, chapter, urls: hit.urls };
  const urls = await withTimeout(src.getPageUrls(chapterId), budgetFor(src, 20_000)).catch((e) => {
    if (!e?.selfTimeout) void noteStage(src.id, 'pages', 'fail', { error: String(e?.message || 'getPageUrls failed') });
    return null;
  });
  if (urls?.length) void noteStage(src.id, 'pages', 'ok');
  if (!urls?.length) return refused(502, 'unreadable', 'That chapter would not load from the source.');
  if (previewPages.size >= PREVIEW_PAGES_MAX) previewPages.delete(previewPages.keys().next().value!);
  previewPages.set(key, { at: Date.now(), urls });
  return { src, chapter, urls };
}
const latestCache = new Map<string, { at: number; items: SourceSeries[] }>();
const latestInflight = new Map<string, Promise<SourceSeries[]>>();

/**
 * One source's newest page, cached and de-duplicated.
 *
 * Keyed by source and page and NOT by user, deliberately: a source's newest page is the same bytes for
 * everyone, and *which sources you may ask for* is decided before this is ever called. That separation is
 * also why the service worker must not cache this endpoint -- the Cache API keys by URL with no `Vary`, so
 * on a shared household device it would serve one account's wall to another.
 *
 * The in-flight map matters more than the TTL here: six chips, several tabs and a page refresh otherwise
 * become six identical outbound scrapes of the same site within a second of each other.
 */
export type ListMode = 'latest' | 'popular';

/**
 * A rest a source earned only by being slow (reportSlow's five-minute breather): its status is still 'ok' -- a failure
 * sets one of its own (reportFail). With nothing cached for the page, the listing asks anyway (v0.59.0): Popular's
 * cache is rarely filled, and on the owner's install five working sites answered Popular with nothing for the length of
 * a breather. A failure's cooldown is unchanged: a site that refused us is not asked again early. Reintroduce by always
 * serving the cache: "a slow source's breather does not blank a listing it has never cached" in
 * discoverSources.int.test.ts reads nothing.
 */
const restingForSlowness = (h: { status?: string | null; slow_streak?: number | null }) =>
  (h.status ?? 'ok') === 'ok' && (h.slow_streak ?? 0) > 0;

async function latestPage(src: SourceAdapter, page: number, mode: ListMode = 'latest'): Promise<SourceSeries[]> {
  // The mode belongs in the key. Without it the two listings share a cache entry and an in-flight promise,
  // so whichever is asked for first answers both -- Popular would serve Newest's results for ten minutes,
  // or the reverse, depending only on which the reader happened to open.
  const key = `${src.id}:${mode}:${page}`;
  const hit = latestCache.get(key);
  if (hit && Date.now() - hit.at < LATEST_TTL) return hit.items;
  const flying = latestInflight.get(key);
  if (flying) return flying;

  const run = async (): Promise<SourceSeries[]> => {
    try {
      const fetchList = mode === 'popular' ? src.popular! : src.latest!;
      // The solves the adapter queues carry the same deadline (lib/sources/flaresolverr.ts withSolverDeadline): one
      // still waiting for a slot when the listing gives up is dropped, not solved for nobody.
      const budget = listBudget(src);
      const raw = await withTimeout(withSolverDeadline(budget, () => fetchList(page)), budget);
      const seen = new Set<string>();
      // dedupe by sourceId (duplicate ids collide on the React key -> wrong cover/title on a card)
      const items = raw.filter((r) => !!r.sourceId && !seen.has(r.sourceId) && (seen.add(r.sourceId), true)).slice(0, 24);
      // An empty answer must not evict a good page. This ran unconditionally, and BEFORE the length check
      // below, so one transient empty reply both poisoned this source for the next ten minutes and could
      // overwrite a page that had real titles on it. Keep the older, better answer; leaving its timestamp
      // stale is deliberate, so the next visit retries instead of serving the empty one for ten minutes.
      if (items.length || !hit?.items.length) latestCache.set(key, { at: Date.now(), items });
      // Only a page with something on it counts as proof of life, and that has not changed: `reportLatest`
      // reports OK only when something came back. Several adapters answer a failed Cloudflare challenge with
      // an empty array rather than by throwing -- on this install Aqua Manga and Natomanga both do -- and
      // `reportOk` CLEARS `blocked_until` and resets the failure count, so browsing Discover would wipe a
      // cooldown the downloader had legitimately recorded.
      //
      // What HAS changed is that the empty case is no longer silent. It used to write nothing at all, which
      // meant a Cloudflare interstitial served as HTTP 200, and a site whose markup had drifted, were both
      // completely undetectable: "nothing new" and "I could not read the page" looked identical to the
      // server as well as to the reader. `reportLatest` records the empty streak and touches nothing else,
      // so the two can finally be told apart without a quiet source earning a cooldown for it. Page is
      // passed because only page 1 is evidence -- see the function.
      // Only the NEWEST listing is evidence about a source's health. An empty popular page much more often
      // means the source has no popularity listing worth the name than that its parser has drifted, and
      // feeding that into `empty_streak` would mark working sources as broken. Failures that throw still
      // report through the catch below, for either mode.
      if (mode === 'latest') void reportLatest(src.id, items.length, page);
      return items;
    } catch (e) {
      // Two different facts, recorded two different ways. A source that actually failed earns the escalating
      // cooldown, because asking a refusing site again soon is pure cost. A source that merely outran OUR
      // budget does not: it is counted, and at worst gets a short fixed breather. The escalating version
      // removed the very requests that would have shown it working, which is how a healthy source went
      // missing for a day while every diagnostic said it was fine.
      if ((e as { selfTimeout?: boolean })?.selfTimeout) {
        if (page === 1) void reportSlow(src.id, (e as { ms?: number }).ms ?? listBudget(src));
        // Page 1 only, as reportLatest counts (v0.59.0): a later page is asked while the reader scrolls, often behind
        // the solver's queue, and its timeouts made five working sites "slow" for a day on the owner's install --
        // which the wall then asked last. Reintroduce by reporting every page: "only page 1 makes a source slow" in
        // discoverSources.int.test.ts counts page 3.
      } else {
        // Nothing reported health from here, so a source that failed on every single visit kept its `ok`
        // status forever and the client's ranking kept putting it first. Reporting earns it a cooldown.
        void reportFail(src.id, classify(e) ?? 'down', (e as Error)?.message || `${mode} failed`);
      }
      // Stale beats empty: an old page is still this source's newest page, whereas an empty one reads as
      // "this source has nothing", which is a different and false statement. /api/discover/trending already
      // serves stale on failure for the same reason.
      return hit?.items ?? [];
    }
  };

  // Registered before anything can await, and removed only if it is still the entry we put there.
  const p = run();
  latestInflight.set(key, p);
  void p.finally(() => { if (latestInflight.get(key) === p) latestInflight.delete(key); });
  return p;
}

/** Whatever is on hand for this source and page, however old. Used when a source is in cooldown. */
const cachedLatest = (id: string, page: number, mode: ListMode = 'latest'): SourceSeries[] =>
  latestCache.get(`${id}:${mode}:${page}`)?.items ?? [];

/** Exposed for tests: the cache is process-global and would otherwise leak between cases. */
export function clearLatestCache(): void {
  latestCache.clear();
  latestInflight.clear();
}

/** What an add of a language edition came to (v0.52.0): see `Job.edition`. */
export interface AddedEdition { lang: string; workId?: string; unlinked?: 'taken' | 'gone' }

export interface AddResult {
  ok: boolean; status: number; error?: string; message?: string;
  title?: string; folder?: string; chapters?: number;
  /** The copy a refusal is about: the duplicate's source, or the edition holding the language (`lang`, `hidden`). */
  existing?: { id: string; title: string; source?: string; lang?: string; hidden?: boolean }; blockStatus?: string;
  /**
   * v0.52.0 (#72). On a `duplicate`: the server's offer to add this as a language edition of `of` instead, when the
   * picked source's language is not one the library holds the title in (`heldLangs`). On a success: the edition this
   * add made (`Job.edition`).
   */
  edition?: { of: string; heldLangs: string[]; lang: string } | AddedEdition;
  /** The download was started rather than completed. Absent when the series was already in the library. */
  started?: boolean;
  /** A "nothing yet" add: the series was created and floored, and no chapter was fetched or queued. */
  nothing?: boolean;
  /**
   * The library id of the series this add landed on, whenever the add can know it (#67): the row it found
   * already there, the row it minted, the row it revived, and the row it stamped with nothing left to
   * fetch. Absent on a DETACHED fresh download and only then -- persistScan mints that row minutes after
   * the answer -- and the id reaches the dialog on the job card instead (`Job.seriesId`).
   *
   * ⚠️ This function is shared with the bulk importer and has no viewer, so it answers the id to its
   * caller unconditionally. The ROUTE is where the viewer lives, and it withholds the id from a caller
   * who may not see the series (`seriesVisible`). An id handed out here is a fact about the library; an
   * id handed out over HTTP is a fact about what the person asking may look at.
   */
  seriesId?: string;
  /**
   * How many of the chapters the person selected were already in the library, on the one branch where
   * that is ALL of them (#65): nothing was fetched, and `chapters` is 0. Absent otherwise -- including on
   * a partial re-add, where `chapters` is what is still to come and the rest needs no wording.
   */
  alreadyHere?: number;
  /**
   * What became of `archive: true` (#117): the rest queued for the slow archive (or why not), or `later` on a
   * detached download, which queues it once chapter one has landed and the listing is written.
   */
  archive?: EnqueueOutcome | 'later';
}

/**
 * Judge an add's `alsoFollow` candidates against the listing just written, onto the series' job card.
 *
 * Detached, and never awaited by the add or by its download loop: the judgement is up to six sources
 * under the scan's slots with a 90-second wall (lib/autoFollow.ts), and the download loop can run for
 * hours. Run CONCURRENTLY with the loop rather than after it, because the person is watching the dialog
 * now -- the results are wanted within the minute, not when chapter 300 lands -- and the candidates are
 * OTHER sources, so the judgement neither competes for the primary's rate limit nor delays its pages; it
 * shares only the solver's slots, which the scan's concurrency already bounds. The card is marked `done`
 * whatever happens, or the dialog would read "Checking…" for good; a nothing-yet card (`total: 0`, no
 * loop to stamp it) is stamped finished here so the sweep can age it out. And it is marked done WITH a
 * line per candidate even when the judgement itself threw (a database error before any source was
 * asked, say): lib/autoFollow.ts answers every failure of a candidate's own as a value, so a rejection
 * here is the one failure that would otherwise leave the card reading done with an empty report -- and
 * the dialog prints nothing at all for an empty report, so the person would be told neither "followed"
 * nor why not. `not_tried` is the honest word: no source was asked.
 */
function judgeAlsoFollow(folder: string, seriesId: string, opts: {
  alsoFollow?: FollowCandidate[]; userId?: string | null; req?: FastifyRequest; sourceAllowed?: (source: string) => boolean;
}): void {
  const j = jobs.get(folder);
  if (!j || !opts.alsoFollow?.length) return;
  const candidates = opts.alsoFollow;
  j.autoFollow = { done: false, results: [] };
  void autoFollow(seriesId, candidates, { userId: opts.userId, req: opts.req, allowed: opts.sourceAllowed })
    .then((results) => { const card = jobs.get(folder); if (card?.autoFollow) card.autoFollow.results = results; })
    .catch((e) => {
      console.warn(`[add] auto-follow failed for ${folder}: ${(e as Error)?.message || e}`);
      const card = jobs.get(folder);
      if (card?.autoFollow) card.autoFollow.results = refusals(candidates, 'not_tried');
    })
    .finally(() => {
      const card = jobs.get(folder);
      if (!card) return;
      if (card.autoFollow) card.autoFollow.done = true;
      if (card.status !== 'downloading' && !card.finishedAt) card.finishedAt = Date.now();
    });
}

/**
 * An add's "archive the rest slowly": queued like the Library's action, and never the reason an add fails.
 *
 * `later` when the add left the series' numbering for an admin's review (#116: a folder that already holds books
 * is never renumbered blind): the row is queued, but its boundary is placed only once the renumber has settled,
 * in the numbers the series keeps (lib/archive.ts enqueueArchive) -- the critic's "never enqueue while
 * numbering_pending is set: the answer is `later`". Reintroduce by answering the enqueue's own `queued`: "a revived
 * folder waits for its review" in numbering.int.test.ts reads queued.
 */
async function archiveRest(seriesId: string, a: { by: string | null; ctx: ViewCtx }): Promise<EnqueueOutcome | 'later'> {
  const out = await enqueueArchive(seriesId, a.by, a.ctx).catch((e) => {
    console.warn(`[add] could not queue ${seriesId} for the slow archive: ${(e as Error)?.message || e}`);
    return 'nothing' as const;
  });
  if (out !== 'queued') return out;
  const held = await one<{ held: boolean }>(
    'SELECT (numbering_pending IS NOT NULL OR renumber_plan IS NOT NULL) AS held FROM lib_series WHERE id = $1', [seriesId]).catch(() => null);
  return held?.held ? 'later' : out;
}

/**
 * AniList's art for a series an add just made or found, merged under what it already has: the banner it lacks, and the
 * cover only when its source gave none. Kept only when AniList's entry is named as the series is (v0.55.7, #168,
 * lib/onlineMatch.ts namesMatch) -- by every name the series goes by, its source's title and the other names its
 * description listed (learned before this runs) -- and another work's answer is stored as the miss a 404 is. The same
 * match's country is the weakest evidence of the reading direction and the type. Detached and best effort: an add
 * neither waits for AniList nor fails over it. By folder where the add has not learned the id yet.
 * Reintroduce by keeping AniList's answer unchecked: "an add keeps AniList's art only from an entry named as the
 * series" in onlineMatch.int.test.ts finds the other work's banner stored.
 *
 * `addedBy` (v0.68.0, #223): the person whose add this is. Once the lookup has run -- linked or not, answered or not, the
 * series may be linked already, as an edition copies its links -- their trackers get the series as Plan to Read if they
 * asked for that (lib/trackers.ts planSeriesOnAdd). After it, because a fresh add has its AniList link from here.
 */
async function artByTitle(where: { id: string } | { folder: string }, title: string, addedBy: string | null = null): Promise<void> {
  let seriesId: string | null = 'id' in where ? where.id : null;
  try {
    // This add-time enrichment is implicit. Resolve the policy from the series' current library immediately before
    // sending its title; by-folder covers a fresh download after persistScan, and fails closed if that row vanished.
    // A manual Admin Art search deliberately bypasses this helper.
    if (!(await automaticAniListAllowed(where, true))) return;
    const names = await namesOf(where);
    if (!names.includes(title)) names.unshift(title);
    // Resolving names can await the database while the series is moved.  The destination's privacy choice at the
    // actual outbound boundary wins over the earlier eligibility read.
    if (!(await automaticAniListAllowed(where, true))) return;
    const a = await fetchAniListArt(title, names);
    // A move can also happen while AniList is answering.  Its response must not mutate art, links, type or direction
    // for a series whose new destination has opted out meanwhile.
    if (!(await automaticAniListAllowed(where, true))) return;
    // A source cover can have created the row while automatic lookups were disabled. Completing the lookup later
    // fills only what is missing. The series/library locks make the final privacy decision and all derived DML one
    // atomic act: a move or opt-out cannot slip between the last check and art/link/type/direction writes.
    const done = await withAniListMutation(where, 'automatic', async (qq, seriesId) => {
      await qq(`INSERT INTO series_art (series_id, banner, cover, checked_at) VALUES ($1, $2, $3, now())
        ON CONFLICT (series_id) DO UPDATE SET
          banner = COALESCE(series_art.banner, EXCLUDED.banner),
          cover = COALESCE(series_art.cover, EXCLUDED.cover),
          fetched_at = now(), checked_at = now()`, [seriesId, a.banner, a.cover]);
      if (a.mediaId) await linkSeriesWith(qq, seriesId, a.mediaId, a.mediaTitle ?? null);
      await learnDirectionWith(qq, { id: seriesId }, directionFromAniListMatch(names, a), 'anilist');
      await learnTypeFromAniListWith(qq, { id: seriesId }, names, a);
    }, true);
    seriesId = done.seriesId ?? seriesId;
  } catch { /* AniList is best effort on an add */ }
  if (!addedBy) return;
  if (!seriesId && 'folder' in where) {
    seriesId = (await one<{ id: string }>(`SELECT id FROM lib_series WHERE folder = $1 AND ${visibleToAll('lib_series')}`, [where.folder])
      .catch(() => null))?.id ?? null;
  }
  if (seriesId) planSeriesOnAddAsync(addedBy, seriesId);
}

/** Add one series from a source to the library (downloads chapter 1 synchronously, the rest in background).
 *  Shared by POST /api/sources/add and the bulk importer. Returns a result instead of touching the reply. */
export async function addSeriesFromSource(opts: {
  source?: string; sourceId?: string; force?: boolean; chapterCount?: number; autoUpdate?: boolean;
  scope?: AddScope;
  /** Old clients omit a destination: retain an existing shared shelf’s deliberate library assignment. */
  preserveSharedDestination?: boolean;
  /** Which end of the list `chapterCount` counts from. Adapters list ascending, so the default is the oldest N. */
  chapterFrom?: ChapterFrom;
  /**
   * Await the first chapter before returning.
   *
   * The bulk importer does, because it counts what actually landed and has its own progress surface. A
   * person pressing a button must not: that await is the whole of this request's cost -- measured at 15.5s,
   * 48.3s and 59.2s on one install -- and it held the button on "Working…" for all of it while the download
   * had in fact already started. Defaults to true so every existing caller is unchanged.
   */
  wait?: boolean;
  /**
   * Other sources the dialog found carrying this title, to be judged and followed once the listing exists
   * (lib/autoFollow.ts). Results land on the job card, never on this answer. Only the add route passes it.
   */
  alsoFollow?: FollowCandidate[];
  /** Who is adding, for the follow audit lines; the follower rows themselves are written as automatic. */
  userId?: string | null;
  req?: FastifyRequest;
  /** Which sources THIS viewer may reach; a candidate outside it is reported `unavailable` and never asked. */
  sourceAllowed?: (source: string) => boolean;
  /**
   * Refuse a title its source rates adults-only (erotica, pornographic): set for an account capped below 18. The
   * source-level check above cannot see it, because MangaDex as a whole is not an adult source.
   */
  refuseAdultTitle?: boolean;
  /**
   * Queue the rest of the series for the slow archive once the add has settled (#117), as `by`, seen through
   * `ctx` (lib/archive.ts enqueueArchive: the same rules as the queue route). Ignored when the selection is the
   * whole listing: there is no rest.
   */
  archive?: { by: string | null; ctx: ViewCtx };
  /**
   * How to number the series (#116, lib/numbering.ts): `auto` (the default) numbers by posting order when the
   * detector finds a source giving many different posts one number; `posting_order` and `source` are a person's
   * choice from the add dialog's switch.
   */
  numbering?: NumberingChoice;
  /**
   * Add it as a language edition of the series `of` (v0.52.0, #72): `lang` is this copy's language (absent: what
   * the source declares), `ofLang` the language of `of`, applied only when `of` does not state one. The caller has
   * checked that `of` is a series its viewer may open.
   */
  edition?: { of: string; lang?: string; ofLang?: string };
  /**
   * The series' own group prefs from the add dialog (#531): copies are chosen
   * under them and the row keeps them. The caller checked the viewer may set them.
   */
  scanlatorPrefs?: StoredPrefs;
}): Promise<AddResult> {
  const { source, sourceId, force, chapterCount, chapterFrom, autoUpdate } = opts;
  const src = source ? getSource(source) : null;
  if (!src || !sourceId) return { ok: false, status: 400, error: 'bad_request' };
  if (await isDisabled(source!)) return { ok: false, status: 403, error: 'disabled', message: `${src.name} is disabled by the admin.` };

  // The only network work left inline. It decides what to TELL the caller -- does it exist, is it a
  // duplicate, has it any chapters -- so it cannot move behind the reply. Shared with `/api/sources/detail`,
  // which the add dialog calls seconds earlier for the very same two things: without that, opening the
  // dialog and pressing Add paid for four challenge solves to learn two facts.
  const { series, chapters: listed } = await seriesAndChapters(src, sourceId);
  if (opts.refuseAdultTitle && adultSourceSeries(series)) {
    return { ok: false, status: 403, error: 'forbidden', message: 'That source is not available on this account.' };
  }
  // No title, no add. This used to fall back to the literal string 'Series', which becomes the folder --
  // so a `getSeries` that timed out while `listChapters` succeeded filed the title under `<Source>/Series`,
  // and the NEXT one to do that was told "already in library" and quietly merged into the same shelf.
  // A network hiccup could therefore collapse unrelated titles into one, which is library corruption rather
  // than a failed add, and nothing anywhere would have said so.
  const title = series?.title?.trim();
  if (!title) {
    return {
      ok: false, status: 503, error: 'no_title',
      message: `${src.name} did not return this title just now. Try again in a moment.`,
    };
  }
  const automaticFolder = `${src.name}/${sanitize(title)}`;
  const preferredShared = !opts.edition ? await one<{folder:string;library_id:string}>(`SELECT s.folder,s.library_id FROM lib_series s
    JOIN libraries l ON l.id=s.library_id WHERE NOT s.is_private AND NOT l.managed_private AND s.merged_into IS NULL
      AND ((s.source_id=$1 AND s.source_series_id=$2) OR s.folder=$3)
    ORDER BY (s.deleted_at IS NOT NULL), (s.source_id=$1 AND s.source_series_id=$2) DESC,s.created_at LIMIT 1`,[source,sourceId,automaticFolder]) : null;
  const automaticLibraryId = preferredShared?.library_id ?? libraryIdFor(automaticFolder, await libraryRows());
  let scope: AddScope = opts.scope ?? { key: `shared:${automaticLibraryId}`, libraryId: automaticLibraryId,
    ownerUserId: null, visibility: 'shared', folderPrefix: '' };
  if(opts.scope?.visibility==='shared' && opts.preserveSharedDestination && preferredShared && preferredShared.library_id!==scope.libraryId && opts.userId){
    scope=await resolveAddScope(await viewCtxFor(opts.userId),{visibility:'shared',libraryId:preferredShared.library_id});
  }
  const scoped = <T>(sql: string, values: unknown[] = [], alias = 's') => {
    const params = new Params();
    values.forEach(value => params.add(value));
    const clause = scopeSql(alias, scope, params);
    return q<T>(sql.replace('__SCOPE__', clause), params.values);
  };
  const scopedOne = async <T>(sql: string, values: unknown[] = [], alias = 's'): Promise<T | null> => (await scoped<T>(sql, values, alias))[0] ?? null;
  /**
   * A language edition of a series already here (v0.52.0, #72). Its language is the one asked for, else the one
   * the source declares; a source that declares none, or every one, cannot say, and the dialog asks. Weighed
   * before anything is fetched or written against every edition of the work, a removed one included -- it keeps
   * its slot, so Put back can never collide -- and `of`'s own language as it will be stated: its own, else the
   * dialog's "The copy you have is in", else what it is inferred to be. Exact codes, as the unique index compares:
   * es and es-419 are two editions. Reintroduce by dropping the check: "a language the work holds is refused" in
   * editions.int.test.ts sees the second Spanish edition added on its own, the index refusing only the link.
   */
  let edition: { of: string; lang: string; ofLang?: string } | null = null;
  if (opts.edition) {
    const lang = canonLang(opts.edition.lang) ?? canonLang(src.lang);
    if (!lang) {
      return { ok: false, status: 400, error: 'edition_lang', message: `${src.name} does not say which language it is in. Choose the language of this edition.` };
    }
    if (!(await scopedOne('SELECT s.id FROM lib_series s WHERE s.id=$1 AND __SCOPE__', [opts.edition.of]))) return { ok:false,status:404,error:'not_found' };
    const rows = await workRows(opts.edition.of);
    const of = rows.find((r) => r.id === opts.edition!.of);
    if (!of || of.hidden) return { ok: false, status: 404, error: 'not_found', message: 'That series is not in the library any more.' };
    const langOf = (r: WorkRow) => (r === of && !r.stated ? canonLang(opts.edition!.ofLang) ?? r.lang : r.lang);
    const taken = rows.find((r) => langOf(r) === lang);
    if (taken) {
      return {
        ok: false, status: 409, error: taken.hidden ? 'edition_hidden' : 'edition_exists',
        existing: { id: taken.id, title: taken.title, lang, ...(taken.hidden ? { hidden: true } : {}) },
        message: taken.hidden
          ? `"${taken.title}" holds that language but was removed from the library. Put it back under Admin → Library, or forget it.`
          : `"${taken.title}" is already in the library in that language.`,
      };
    }
    edition = { of: of.id, lang, ...(opts.edition.ofLang ? { ofLang: opts.edition.ofLang } : {}) };
  }
  // ⚠️ Windows: the source's name is the first folder, and a custom site's name is whatever the admin typed --
  // `Site: EN` is not a legal Windows name at all (the colon names a data stream) and `CON` or a trailing dot
  // is one Explorer cannot open -- so there it gets the same treatment as the title. Linux keeps the name
  // exactly: every folder already on a server is spelled that way.
  const srcDir = process.platform === 'win32' ? sanitize(src.name) : src.name;
  // An edition's folder carries its language (lib/editions.ts editionFolder), so it never lands in the original's.
  let folder = edition ? editionFolder(srcDir, title, edition.lang) : `${srcDir}/${sanitize(title)}`;
  folder = !edition && scope.visibility==='shared' && preferredShared?.library_id===scope.libraryId
    ? preferredShared.folder : await folderForScope(scope,folder);
  // ⚠️ Desktop, case-insensitive disks (NTFS, APFS): a source that now spells the title `Solo leveling`
  // still downloads into the existing `Solo Leveling` folder, and the scanner reads that folder back with
  // its on-disk spelling -- so a row keyed on the new spelling never met its own chapters, and the series
  // split in two. Reuse the spelling already stored, then the one already on disk; only a folder that
  // exists nowhere keeps the new one. The server's disks are case-sensitive and keep the exact match.
  if (isDesktop()) {
    const stored = await scopedOne<{ folder: string }>(
      'SELECT s.folder FROM lib_series s WHERE lower(s.folder) = lower($1) AND __SCOPE__ ORDER BY (s.deleted_at IS NOT NULL), s.created_at LIMIT 1', [folder]);
    folder = stored?.folder ?? await diskSpelling([DL_ROOT, LIBRARY_ROOT], folder);
  }

  // Source identity survives a title change. An exact entry already followed by this library keeps its shelf.
  if (!edition) {
    const exact = await scopedOne<{ folder: string }>(
      `SELECT s.folder FROM lib_series s WHERE s.source_id = $1 AND s.source_series_id = $2 AND s.merged_into IS NULL AND __SCOPE__
        ORDER BY (s.deleted_at IS NOT NULL), s.created_at LIMIT 1`, [source, sourceId]);
    if (exact) folder = exact.folder;
  }

  // A deleted series does not count as present: re-adding it is how you undo a delete from the app side.
  type ExistingShelf = { id: string; deleted_at: string | null; source_id: string | null; source_series_id: string | null };
  const shelfAt = (name: string) => scopedOne<ExistingShelf>(
    'SELECT s.id, s.deleted_at, s.source_id, s.source_series_id FROM lib_series s WHERE s.folder = $1 AND s.merged_into IS NULL AND __SCOPE__', [name]);
  let existing = await shelfAt(folder);
  // Publishing retains physical paths. A later private add must not write into that now-shared folder.
  if (!existing && await one('SELECT 1 FROM lib_series WHERE folder=$1 LIMIT 1',[folder])) {
    // Stable public identifiers distinguish storage namespaces; this digest is a
    // deterministic folder suffix, with no credential or password material.
    const namespace=scope.visibility==='private'?'private:'+scope.ownerUserId:'shared:'+scope.libraryId;
    const suffix=createHash('sha256').update(namespace+'\0'+pairKey(source!,sourceId!)).digest('hex').slice(0,12);
    folder=`${folder} [${suffix}]`;
    existing=await shelfAt(folder);
    if (!existing && await one('SELECT 1 FROM lib_series WHERE folder=$1 LIMIT 1',[folder])) return {ok:false,status:409,error:'folder_collision'};
  }
  const differentEntry = (row: ExistingShelf | null) => !!(row?.source_id && row.source_series_id
    && pairKey(row.source_id, row.source_series_id) !== pairKey(source!, sourceId!));
  // Two entries can have an identical title, or sanitize to one filename. They must never share chapter files.
  // A stable source-derived suffix also makes repeating the second add idempotent.
  if (differentEntry(existing)) {
    const identity = createHash('sha256').update(pairKey(source!, sourceId!)).digest('hex').slice(0, 12);
    folder = `${folder} [${identity}]`;
    existing = await shelfAt(folder);
    if (differentEntry(existing)) return { ok: false, status: 409, error: 'folder_collision', message: 'Another series uses that download folder. Rename its folder before adding this entry.' };
  }
  if (existing?.deleted_at) {
    await q('UPDATE lib_series SET deleted_at = NULL WHERE id = $1', [existing.id]).catch(() => {});
  }
  /**
   * Link the series this add landed on as the edition asked for, once its row exists: right after each of the three
   * writes below, and before the judgement of the other sources, so the follow guard sees the work. A link that
   * loses -- another add took the language a moment earlier, or `of` went -- leaves the series on its own, and the
   * answer and the job card say so.
   */
  const linkHere = async (id: string): Promise<AddedEdition | undefined> => {
    if (!edition) return undefined;
    const r = await linkEdition(id, edition).catch((e) => {
      console.warn(`[add] ${folder}: edition not linked: ${(e as Error)?.message || e}`);
      return 'gone' as const;
    });
    return typeof r === 'object' ? { lang: r.lang, workId: r.workId } : { lang: edition.lang, unlinked: r };
  };
  // A shelf with no source is not this add already done: the scanner mints one from a folder whose add was cut off
  // (a restart, a crash) or that was already on disk, and "already in library" would leave it sourceless for good --
  // no floor, no listing, no sweep. It falls through, and the writes below link it and fetch what the folder lacks.
  if (existing && !existing.deleted_at && existing.source_id) {
    // The edition's own folder, already here: added again, or left on its own by an unlink. It is that edition.
    const linked = await linkHere(existing.id);
    // Added again by someone (#223): their intent is the same as a first add's, and its links are already here.
    if (opts.userId) planSeriesOnAddAsync(opts.userId, existing.id);
    return { ok: true, status: 200, title, folder, chapters: 0, seriesId: existing.id, message: 'already in library', ...(linked ? { edition: linked } : {}) };
  }
  // Numbered here, before the chooser (#116): the selection, the floor, the have-set, the listing and the files
  // the downloader names all take these numbers, so a Webtoons series whose 226 posts share 13 numbers arrives
  // as 226 chapters rather than 13 chapters with versions. A folder already holding books is not renamed here --
  // addNumbering adds it for review instead. Reintroduce by numbering nothing (`listed` straight through):
  // "a Webtoons-shaped add is numbered by posting order" in numbering.int.test.ts floors the series above the
  // source's last number (8) rather than the last post's (226).
  const numbered = await addNumbering(listed, opts.numbering ?? 'auto', { folder, sourceId: source!, existingId: existing?.id ?? null });
  // Tagged with their source ONCE, before the chooser: listingRows tells the chosen copy from the rest by
  // identity (chooseReleases hands back the very objects it was given), and it used to be handed a second,
  // freshly tagged copy of the list -- so every row an add wrote listed its chosen copy twice, and the versions
  // sheet showed each version twice until the first sweep rewrote the listing.
  // Reintroduce by tagging a fresh copy for listingRows again: "a Webtoons-shaped add is numbered by posting
  // order" in numbering.int.test.ts finds two copies on a row.
  const chapters = numbered.chapters.map((c) => ({ ...c, source: source! }));
  // Other sources' numbers do not line up with posting numbers, so there is nothing to judge a follower by.
  if (numbered.applied === 'posting_order' && opts.alsoFollow?.length) opts = { ...opts, alsoFollow: undefined };
  if (!force && !edition) {
    // ⚠️ `visibleToAll` stays: this asks "would adding this be a duplicate on THIS SERVER", which is a
    // property of the server, not of the person asking (the same reasoning as `inLibrary` above), so it
    // has to catch a copy in a library the caller cannot open. The id now comes back with it so the
    // dialog can offer "Open it" -- and precisely because the row may be one the caller cannot see, the
    // route gates the id on `seriesVisible` before it answers. The title and the source were always
    // answered here and are unchanged.
    // Read title matches from the database as well: a scanner/import can have added a row since the cached index.
    // Its source pairs must agree before a title is allowed to identify it.
    const titleMatches = await scoped<{
      id: string; title: string; source: string;
      pairs: Array<{ source: string; id: string | null }>;
    }>(
      `SELECT s.id, s.title, s.source,
              (SELECT COALESCE(jsonb_agg(p), '[]'::jsonb) FROM (
                SELECT s.source_id AS source, s.source_series_id AS id WHERE s.source_id IS NOT NULL
                UNION ALL SELECT ss.source_id AS source, ss.source_series_id AS id FROM series_sources ss WHERE ss.series_id = s.id
              ) p) AS pairs
         FROM lib_series s
        WHERE $1::text IS NOT NULL AND s.folder <> $2 AND __SCOPE__
          AND ${visibleToAll('s')} ORDER BY s.id`, [norm(title), folder]);
    const matched = titleMatches.find((r) => norm(r.title) === norm(title) && !r.pairs.some((p) => p.source === source && p.id
      && pairKey(p.source, p.id) !== pairKey(source!, sourceId!)));
    let dup: { id: string; title: string; source: string } | null = matched
      ? { id: matched.id, title: matched.title, source: matched.source } : null;
    if (!dup) {
      // v0.56.0: the same work under another name, or this very source series already followed by a series under another
      // title (lib/discoverIdentity.ts heldFor). Only the same title, by the ASCII key, was a duplicate before, so an add
      // from a site that names the series differently made a second copy of it. Reintroduce by dropping this: "a series
      // you hold under another name is a duplicate" in discoverIdentity.int.test.ts adds the second copy.
      const idx = await libraryIndex(scope.visibility === 'private' ? await viewCtxFor(scope.ownerUserId) : undefined).catch(() => null);
      const ids = idx ? heldFor(idx, { source: source!, sourceId: sourceId!, title, author: series?.author }).map((h) => h.id) : [];
      if (ids.length) {
        dup = await scopedOne<{ id: string; title: string; source: string }>(
          `SELECT id, title, source FROM lib_series
            WHERE id = ANY($1::text[]) AND folder <> $2 AND __SCOPE__ AND ${visibleToAll('lib_series')} ORDER BY id LIMIT 1`,
          [ids, folder], 'lib_series');
      }
    }
    if (dup) {
      // The same title in a language the library does not hold it in is a new edition, not a second copy (v0.52.0):
      // the answer carries the offer, which the route passes on only to a viewer who may open `of`. A source in
      // every language says nothing about this copy, so it is offered nothing. Reintroduce by dropping the offer:
      // "a Spanish copy of a title held in English is offered as an edition" in editions.int.test.ts finds none.
      const held = [...new Set((await workRows(dup.id).catch(() => [] as WorkRow[])).filter((r) => !r.hidden).map((r) => r.lang))];
      const serves = sourceLanguage(source!);
      const offer = serves !== 'any' && held.length && !held.some((l) => sameLanguage(l, serves)) ? { of: dup.id, heldLangs: held, lang: serves } : undefined;
      return {
        ok: false, status: 409, error: 'duplicate', existing: dup, message: `You already have "${dup.title}" from ${dup.source}. Add this copy anyway?`,
        ...(offer ? { edition: offer } : {}),
      };
    }
  }

  // One copy per number, under the global prefs and the dialog's own (#531),
  // patience 0 as a person is waiting. Blocks apply here too: the sweep never
  // replaces a chapter on disk, so a blocked copy taken now is kept for good.
  const prefs = await effectivePrefsFor(opts.scanlatorPrefs ?? null, 0);
  // ⚠️ Stored by each of the four row writes below; NULL keeps the row's own. A
  // write that leaves scanlator_prefs out fetches under the choice and then forgets
  // it, so the sweep goes back to the server's groups.
  const ownPrefs = opts.scanlatorPrefs ? JSON.stringify(opts.scanlatorPrefs) : null;
  const { releases: chosen } = chooseReleases(chapters, prefs);
  // The language this add states for the series (v0.52.0): the edition's; else what most of the chosen copies are in
  // -- MangaDex marks every chapter, and its English adapter falls back to Spanish for a title with no English -- in
  // the app's codes (es-la is es-419); else what the source declares. Nothing when none of them says: the series then
  // reads as the server's unstated language. Written COALESCE'd at all three writes, so a language an admin stated is
  // never overwritten. Reintroduce by writing NULL: "an add states the language" in addSeries.int.test.ts reads null.
  const stateLang = edition?.lang ?? majorityLang(chosen) ?? canonLang(src.lang);
  // The description as the page will show it: MangaDex writes Markdown, and this is what goes into every
  // ComicInfo the downloader writes and, through the scanner, into lib_series.summary.
  // Its genres without a site's genre menu (lib/genres.ts, v0.55.5), whichever source read them: they go into the row and
  // every chapter file's ComicInfo, which a scan reads back.
  const meta = { series: title, summary: cleanDescription(series?.summary), author: series?.author, genres: cleanGenres(series?.genres), url: series?.url, status: series?.status, contentRating: series?.contentRating };
  // The rating the source itself gives the title. It was dropped here, so a MangaDex title rated erotica was stored
  // unrated and visible() let every age-capped account read it. Written with GREATEST below: an existing or higher
  // rating is never lowered, and an admin's override still wins in visible(). Every chapter's ComicInfo carries it
  // too (downloader.ts), so a rescan from the files keeps it. Reintroduce by writing NULL: "a MangaDex title rated
  // erotica is stored 18+" in ageRatingOnAdd.int.test.ts reads null.
  const addedAgeRating = adultSourceSeries(series) ? ADULT_RATING : null;

  /**
   * "Nothing yet": the series is created and followed, and no chapter is fetched.
   *
   * ⚠️ The row has to be written HERE. Every other add lets persistScan mint it from the first chapter's
   * folder, but findSeriesDirs only registers a directory that directly holds chapters (library.ts), so a
   * folder with nothing in it -- there is not even a folder yet -- would never become a row, and the add
   * would have created nothing to follow. The columns are the ones persistScan writes plus the routing
   * stamps the normal path adds afterwards; `library_id` is the same `libraryIdFor` answer persistScan would
   * pick for a brand-new folder, so when the first chapter arrives its `ON CONFLICT (library_id, folder)`
   * lands on THIS row and updates it in place rather than minting a second id -- and so the row sits in
   * the library its folder says it is in, as every scanned row does.
   *
   * The floor is a hair ABOVE the newest listed number, not at it: `chapter_floor` is inclusive from below
   * (`number < floor` is below, seriesListing.ts; `number >= floor` is wanted, updater.ts), so a floor of
   * `max + 0.001` puts every number the source lists today below the sweep's scope and the next release --
   * `max + 0.5`, `max + 1` -- inside it. A chapter numbered between `max` and `max + 0.001` would read as
   * older; no real numbering does that, and the openapi description says so. NULL when the source lists
   * nothing: there is nothing to be above, and every future chapter is wanted. An empty listing is not
   * `no_chapters` here -- an announced title with no chapters yet is the one this add exists for.
   *
   * No job, no download, no persistScan: the listing and the cover are written as the normal path writes
   * them, and the AniList art call runs as it does for every add. Re-adding hits the `existing` check above.
   * The next sweep (or a person fetching from the series page) creates the folder through the downloader's
   * mkdir, and persistScan then finds the row by folder.
   *
   * ⚠️ A row this folder already has is REVIVED, not shadowed. `existing` reaches this point when the row was
   * deleted and the check above has just un-deleted it, or when it holds no source at all (a shelf the scanner
   * minted) -- and the unique index is (library_id,
   * folder), so a plain INSERT answered 23505 for a series removed from the library and added back as
   * "nothing yet", AFTER the un-delete had already put it back: the dialog read "Add failed. Try another
   * source." for a series that was in the library again, and the next tap read "already in library". The
   * conflict lands on that row and refreshes its routing in place, so its id -- and every favourite, note
   * and read mark hung on it -- survives, as persistScan's own upsert keeps them across a rescan. The
   * library has to be the row's OWN for the conflict to find it: an admin can move a series to a library
   * its path would not pick (a deliberate UPDATE, library.ts), and `libraryIdFor` would then mint a second
   * row of the same folder one library over, which is exactly the stranding the index exists to stop.
   * Only a brand-new folder is assigned by path, as persistScan assigns one.
   *
   * Stamped as CHECKED, as stampChecked in updater.ts stamps a row after every sweep: this add has just
   * asked the source. Left NULL, the series page read `not checked yet` above a run row that listed the
   * very chapters this check had found, and the sources sheet showed no count and no "checked {ago}",
   * until the first sweep reached the row. `source_chapters` is the chooser's count -- one per number,
   * what the sweep stamps -- and `source_missing` is 0: every listed number is below the floor, so the
   * sweep wants none of them.
   */
  if (chapterFrom === 'none') {
    const floor = chosen.length ? Math.max(...chosen.map((c) => c.number)) + 0.001 : null;
    const libs = await libraryRows();
    const libraryId = existing
      ? (await one<{ library_id: string }>('SELECT library_id FROM lib_series WHERE id = $1', [existing.id]))?.library_id ?? libraryIdFor(folder, libs)
      : scope.libraryId;
    const { id } = (await q<{ id: string }>(
      `INSERT INTO lib_series (id, source, title, summary, author, status, genres, web, folder, books_count, library_id, scanned_at,
                               auto_update, source_id, source_series_id, chapter_floor, source_checked_at, source_chapters, source_missing, lang, age_rating, owner_user_id, is_private, scanlator_prefs)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,0,$10,now(),$11,$12,$13,$14,now(),$15,0,$16,$17,$18,$19,$20::jsonb)
       ON CONFLICT (library_id, folder) DO UPDATE SET
         auto_update = EXCLUDED.auto_update, owed_numbers = NULL, source_id = EXCLUDED.source_id, source_series_id = EXCLUDED.source_series_id,
         chapter_floor = EXCLUDED.chapter_floor, scanned_at = now(), deleted_at = NULL,
         source_checked_at = now(), source_chapters = EXCLUDED.source_chapters, source_missing = EXCLUDED.source_missing,
         lang = COALESCE(lib_series.lang, EXCLUDED.lang), age_rating = GREATEST(lib_series.age_rating, EXCLUDED.age_rating),
         scanlator_prefs = COALESCE(EXCLUDED.scanlator_prefs, lib_series.scanlator_prefs)
       RETURNING id`,
      [newSeriesId(), src.name, title, meta.summary || null, meta.author ?? null, meta.status ?? null, meta.genres ?? [], meta.url ?? null,
       folder, libraryId, autoUpdate !== false, source, sourceId, floor, chosen.length, stateLang, addedAgeRating, scope.ownerUserId, scope.visibility === 'private', ownPrefs],
    ))[0];
    const linked = await linkHere(id);
    await stampAddNumbering({ id }, source!, numbered.decision).catch((e) => console.warn(`[add] ${folder}: numbering not recorded: ${(e as Error)?.message || e}`));
    await replaceListing(id, listingRows(chapters, chosen, new Set(), source!, releaseOrder(prefs))).catch(() => {});
    // The other names its source's description lists (v0.49.1, lib/altTitles.ts), from the RAW description --
    // cleanDescription would flatten the lines the parser reads by -- and before the judgement below, which
    // matches candidates under them. Never able to fail the add.
    await learnAltTitles(id, series?.summary);
    // After the numbering and the listing (#116 before #117): the archive's boundary is the floor just written, in
    // the numbers the listing now has, and what it will fetch is read from that listing.
    const archive = opts.archive ? await archiveRest(id, opts.archive) : undefined;
    // The other sources are judged only now, against the listing above: it is what stands in for "what
    // we hold" on a series that holds nothing. A nothing-yet add has no download and so no card, so one
    // is minted purely to carry the results to the dialog's poll -- and only when there is something to
    // judge, as "nothing was fetched, queued or created" is what a plain nothing-yet add promises.
    if (opts.alsoFollow?.length) {
      // Its starter's, as every card an add makes: the Downloads view hands a card to whoever started it wherever
      // it lands (an 18+ library an admin hides, a library a member cannot browse), and the dialog polls this one
      // for the follow results. Reintroduce by dropping `by`: "a carrier card is its starter's" in
      // downloadsView.int.test.ts finds no card.
      jobs.set(folder, { title, total: 0, done: 0, status: 'done', startedAt: Date.now(), origin: 'add', ...(opts.userId ? { by: opts.userId } : {}), ...(linked ? { edition: linked } : {}) });
      judgeAlsoFollow(folder, id, opts);
    }
    // The source's own cover, then AniList's art for what it does not have. checked_at (lib/matchCheck.ts): a row
    // started here holds nothing found by title unchecked -- the source's cover, then AniList's answer held to the
    // series' names (lib/onlineMatch.ts) -- while a row that was already there keeps its own mark.
    if (series?.coverUrl) {
      await q(`INSERT INTO series_art (series_id, cover, checked_at) VALUES ($1, $2, NULL)
        ON CONFLICT (series_id) DO UPDATE SET cover = COALESCE(series_art.cover, EXCLUDED.cover)`, [id, series.coverUrl]).catch(() => {});
    }
    await learnDirection({ id }, series?.readingDirection, 'source').catch(() => {});
    await learnTypeFromSource({ id }, series);
    void artByTitle({ id }, title, opts.userId ?? null);
    return { ok: true, status: 200, title, folder, chapters: 0, started: false, nothing: true, seriesId: id, ...(archive ? { archive } : {}), ...(linked ? { edition: linked } : {}) };
  }

  if (!chosen.length) return { ok: false, status: 404, error: 'no_chapters', message: 'No readable chapters for this title on this source. Try a different source.' };
  const selected = selectChapters(chosen, chapterCount, chapterFrom);
  // "Archive the rest slowly" has a rest only when the person picked part of the listing.
  const archiveOpt = opts.archive && selected.length < chosen.length ? opts.archive : undefined;

  /**
   * What the library ALREADY holds under this folder, so an add never downloads a chapter that is here (#65).
   *
   * `deleteSeries` (lib/libraryAdmin.ts) only stamps `lib_series.deleted_at` and leaves every `lib_books`
   * row alive, so Remove + "add it again with all chapters" -- which is the app's own advice when a series
   * looks wrong -- re-fetched the whole back catalogue and then filed every chapter a SECOND time:
   * persistScan merges both roots onto one series row by folder, so `Official_Chapter 1.cbz` under the read
   * library and `Chapter 1.cbz` under the download root are two rows with the same number. On the owner's
   * install that is 33,854 chapters under the read-only root, 30 series of which exist ONLY there.
   *
   * Three deliberate decisions:
   *  - By FOLDER, not by `existing?.id`: the folder is what persistScan keys on, and the row may predate
   *    this add entirely. A series the scanner found in the read library was never added through Discover,
   *    so `existing` is null for it -- and that is exactly the case that re-downloads the most.
   *  - `pruned_at IS NULL`, deliberately NOT `heldBooks()` (lib/chapterCleanup.ts). The sweep counts a
   *    Delete-files tombstone as HELD so it does not undo a deliberate deletion every night; an add is a
   *    person asking for those chapters NOW, so a tombstone must be fetched again. This is the one place
   *    in the product where the two rules differ, and it differs on purpose.
   *  - BOTH roots, because persistScan merges them onto the one row (lib/library.ts): the read-only
   *    library is where the missing chapters live, and the path check in lib/downloader.ts can only ever
   *    see DL_ROOT, under one filename convention.
   * The RAW number, as the sweep's own have-set reads it (lib/updater.ts): these numbers came out of a
   * source listing and are compared against one.
   * ⚠️ A failure here reads as "we hold nothing" and the add fetches everything, which is what it did
   * before this existed. Fetching twice is the old bug; skipping a chapter nobody holds would be a new one.
   */
  // Under posting order (a series removed and added back), override-aware as the sweep's is: a book in a root the
  // renumber could not rename holds its posting number in book_overrides (lib/numbering.ts). A file holding a range
  // (v0.55.2, lib/chapterRanges.ts) holds every number in it, as in the sweep's. Reintroduce the start alone: "an add
  // of a series a range file already holds downloads nothing it holds" in chapterRanges.int.test.ts queues 2 to 5.
  const have = heldBy(await q<{ number: number; end: number | null }>(
    numbered.applied === 'posting_order'
      ? `SELECT DISTINCT COALESCE(ov.number, b.number) AS number, ${rangeEnd('b', 'ov')} AS end
           FROM lib_books b JOIN lib_series s ON s.id = b.series_id
           LEFT JOIN book_overrides ov ON ov.book_id = b.id
          WHERE s.folder = $1 AND b.pruned_at IS NULL AND b.number IS NOT NULL`
      : `SELECT DISTINCT b.number, ${rawRangeEnd('b')} AS end FROM lib_books b JOIN lib_series s ON s.id = b.series_id
          WHERE s.folder = $1 AND b.pruned_at IS NULL AND b.number IS NOT NULL`,
    [folder],
  ).catch(() => []));
  const toFetch = selected.filter((c) => !have.has(c.number));

  // "Latest 25 of 200" leaves 1..175 on the source that we do not hold, and the updater treats every
  // chapter it lists that we lack as missing, oldest first. Without this floor the sweep would backfill
  // those 175 five at a time, night after night, with each new release queued behind them -- the exact
  // opposite of what a person who picked "latest" asked for. Below the floor is left to "Find missing
  // chapters", which offers that run from the series' own source. Written on every add, NULL included: a
  // series soft-deleted and added again as "All" must not keep the floor from its earlier life, or a
  // download that stops part-way leaves a remainder the sweep will never touch. The lowest of the
  // selection, not its first element -- a plugin adapter is under no obligation to list ascending.
  // ⚠️ From `selected` and never from `toFetch`: the floor records what the person ASKED for, and a
  // re-add of a series we already hold in full would otherwise floor it at its own maximum and the sweep
  // would stop fetching anything. Computed here, above both writers, so the two cannot drift.
  const floor = chapterFrom === 'newest' && selected.length < chosen.length
    ? Math.min(...selected.map((c) => c.number)) : null;

  /**
   * Nothing left to fetch: every chapter the person selected is already in the library.
   *
   * ⚠️ This branch is not an optimisation, it is a correctness requirement. Everything an add owes the
   * series row -- the routing stamps, the listing, the cover and the AniList art -- is written inside
   * `run()` AFTER the first chapter lands, so with `toFetch` empty and no branch here the add would call
   * `fetchOne(undefined)`, have the throw swallowed into `blockReason = null`, and answer 422 "this title
   * may be licensed" for a series we hold in full -- while the row it just revived kept no source, no
   * floor and no listing. So the stamping is done here directly, in the same order and best-effort as in
   * the run, and the caller is told plainly how many chapters were already here.
   */
  if (!toFetch.length) {
    // By folder, as the run reads it after its own scan: the row exists by construction here, because a
    // non-empty have-set is rows joined to a series with this folder.
    const heldId = (await q<{ id: string }>('SELECT id FROM lib_series WHERE folder = $1', [folder]).catch(() => []))[0]?.id;
    let heldArchive: AddResult['archive'];
    // The numbering before the routing, so no check can reach the row routed and not yet numbered.
    await stampAddNumbering({ folder }, source!, numbered.decision).catch((e) => console.warn(`[add] ${folder}: numbering not recorded: ${(e as Error)?.message || e}`));
    await q('UPDATE lib_series SET auto_update = $1, owed_numbers = NULL, source_id = $2, source_series_id = $3, chapter_floor = $5, lang = COALESCE(lang, $6), age_rating = GREATEST(age_rating, $7::int), scanlator_prefs = COALESCE($8::jsonb, scanlator_prefs) WHERE folder = $4',
      [autoUpdate !== false, source, sourceId, folder, floor, stateLang, addedAgeRating, ownPrefs]).catch(() => {});
    await learnDirection({ folder }, series?.readingDirection, 'source').catch(() => {});
    await learnTypeFromSource({ folder }, series);
    // The same call the run makes on its full selection, and for the same reason: these dates are the
    // source's own, and the chapters they belong to are here -- they were simply fetched by somebody else.
    await setBookDates(folder, selected).catch(() => {});
    const heldEdition = heldId ? await linkHere(heldId) : undefined;
    if (heldId) {
      await replaceListing(heldId, listingRows(chapters, chosen, new Set(), source!, releaseOrder(prefs))).catch(() => {});
      await learnAltTitles(heldId, series?.summary); // v0.49.1, as on the nothing-yet branch
      if (archiveOpt) heldArchive = await archiveRest(heldId, archiveOpt);
      // As on the nothing-yet branch: no download means no card, so one is minted purely to carry the
      // judgement to the dialog's poll, and only when there is something to judge.
      if (opts.alsoFollow?.length) {
        jobs.set(folder, { title, total: 0, done: 0, status: 'done', seriesId: heldId, startedAt: Date.now(), origin: 'add', ...(opts.userId ? { by: opts.userId } : {}), ...(heldEdition ? { edition: heldEdition } : {}) });
        judgeAlsoFollow(folder, heldId, opts);
      }
    }
    if (series?.coverUrl) {
      await q(`INSERT INTO series_art (series_id, cover, checked_at) SELECT id, $1, NULL FROM lib_series WHERE folder = $2
        ON CONFLICT (series_id) DO UPDATE SET cover = COALESCE(series_art.cover, EXCLUDED.cover)`, [series.coverUrl, folder]).catch(() => {});
    }
    void artByTitle({ folder }, title, opts.userId ?? null);
    return {
      ok: true, status: 200, title, folder, chapters: 0, started: false, alreadyHere: selected.length, seriesId: heldId,
      ...(opts.archive ? { archive: heldArchive ?? 'nothing' } : {}), ...(heldEdition ? { edition: heldEdition } : {}),
    };
  }

  // The cover is for the Downloads view, which draws this card before chapter one is scanned in and the series
  // has a thumbnail of its own.
  jobs.set(folder, { title, total: toFetch.length, done: 0, status: 'downloading', startedAt: Date.now(), origin: 'add', ...(opts.userId ? { by: opts.userId } : {}),
    ...(series?.coverUrl ? { cover: { source: source!, url: series.coverUrl } } : {}), ...(edition ? { edition: { lang: edition.lang } } : {}) });

  /**
   * Everything from here is the WORK, as opposed to the decision.
   *
   * It used to run before the reply, which is why the button sat on "Working…" for up to a minute: the
   * first chapter is fetched a page at a time, up to 45s each, behind a queue with no bound, and on a
   * Cloudflare source every step is a real challenge solve. The job row already existed by this point, so
   * the Discover strip knew the download had started while the caller was still waiting to be told.
   */
  /**
   * "Finish downloads on their own" (lib/finishDownloads.ts): an add whose FIRST chapter a site refused -- a rate limit,
   * a block -- used to leave no series at all. Only the card knew what was asked for, nothing could resume it, and a
   * restart lost even the card. With the switch on, the series is written the way a nothing-yet add writes it, but
   * BEHIND and never checked: the selection's floor (none for All), `source_checked_at` NULL and `source_missing` what
   * was selected, so the next finishing sweep (server.ts) takes it first, once the site's cooldown is over. The other
   * sources the dialog asked to check are judged as on any add, and the rest the person asked to archive is queued.
   * Returns the series id. Reintroduce by answering the refusal alone: "an add whose first chapter a site refused keeps
   * the series, behind" in finishDownloads.int.test.ts finds no row.
   */
  const keepForLater = async (): Promise<string> => {
    const libs = await libraryRows();
    const libraryId = existing
      ? (await one<{ library_id: string }>('SELECT library_id FROM lib_series WHERE id = $1', [existing.id]))?.library_id ?? libraryIdFor(folder, libs)
      : scope.libraryId;
    const { id } = (await q<{ id: string }>(
      `INSERT INTO lib_series (id, source, title, summary, author, status, genres, web, folder, books_count, library_id, scanned_at,
                               auto_update, source_id, source_series_id, chapter_floor, source_checked_at, source_chapters, source_missing, lang, age_rating, owner_user_id, is_private, scanlator_prefs)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,0,$10,now(),$11,$12,$13,$14,NULL,$15,$16,$17,$18,$19,$20,$21::jsonb)
       ON CONFLICT (library_id, folder) DO UPDATE SET
         auto_update = EXCLUDED.auto_update, owed_numbers = NULL, source_id = EXCLUDED.source_id, source_series_id = EXCLUDED.source_series_id,
         chapter_floor = EXCLUDED.chapter_floor, scanned_at = now(), deleted_at = NULL,
         source_checked_at = NULL, source_chapters = EXCLUDED.source_chapters, source_missing = EXCLUDED.source_missing,
         lang = COALESCE(lib_series.lang, EXCLUDED.lang), age_rating = GREATEST(lib_series.age_rating, EXCLUDED.age_rating),
         scanlator_prefs = COALESCE(EXCLUDED.scanlator_prefs, lib_series.scanlator_prefs)
       RETURNING id`,
      [newSeriesId(), src.name, title, meta.summary || null, meta.author ?? null, meta.status ?? null, meta.genres ?? [], meta.url ?? null,
       folder, libraryId, autoUpdate !== false, source, sourceId, floor, chosen.length, toFetch.length, stateLang, addedAgeRating, scope.ownerUserId, scope.visibility === 'private', ownPrefs],
    ))[0];
    await linkHere(id);
    await stampAddNumbering({ id }, source!, numbered.decision).catch((e) => console.warn(`[add] ${folder}: numbering not recorded: ${(e as Error)?.message || e}`));
    await replaceListing(id, listingRows(chapters, chosen, new Set(), source!, releaseOrder(prefs))).catch(() => {});
    await learnAltTitles(id, series?.summary);
    if (series?.coverUrl) {
      await q(`INSERT INTO series_art (series_id, cover, checked_at) VALUES ($1, $2, NULL)
        ON CONFLICT (series_id) DO UPDATE SET cover = COALESCE(series_art.cover, EXCLUDED.cover)`, [id, series.coverUrl]).catch(() => {});
    }
    await learnDirection({ id }, series?.readingDirection, 'source').catch(() => {});
    await learnTypeFromSource({ id }, series);
    void artByTitle({ id }, title, opts.userId ?? null);
    if (archiveOpt) await archiveRest(id, archiveOpt).catch(() => {});
    if (opts.alsoFollow?.length) judgeAlsoFollow(folder, id, opts);
    return id;
  };

  // An explicitly chosen library is authoritative even when the folder is manually assigned or its path map is stale.
  // Register that assignment before bytes arrive so a scan cannot briefly expose the title through the default library.
  if(!existing && libraryIdFor(folder,await libraryRows())!==scope.libraryId){
    const allocated=await keepForLater();
    await q('UPDATE lib_series SET library_pinned=true WHERE id=$1',[allocated]);
  }

  const run = async (): Promise<AddResult> => {
    const switchOn = await finishDownloadsOn().catch(() => false);
    const finishOn = opts.wait === false && switchOn;
    // Added with auto-update off: no sweep visits the series for what is new, so what this add was asked for and does
    // not land is written on it, and the finishing sweep brings exactly that (lib/finishDownloads.ts owed_numbers).
    // From the first chapter on, not at the end: a restart in the middle of an add ends the job without a word.
    // Reintroduce as `false`: "an add with auto-update off gets the chapters it was asked for, and no others" in
    // finishDownloads.int.test.ts finds the series never gone back to, under a card that says it will be.
    const owing = switchOn && autoUpdate === false;
    // Which chapters this run wrote, for the provenance stamp. Only what LANDED, never the selection: a
    // copy the downloader skipped because the file was already there is somebody else's work.
    const landed: Array<{ number: number; scanlator?: string; source?: string; missing?: number[]; title?: string; chapterId?: string }> = [];
    // The add has one source by definition, but it still goes through the same policy as every other
    // download path: pacing, refusal accounting and an explicit partial hold all live in the helper. There
    // are deliberately no alternates and no hunt here -- no followed series exists until chapter one has
    // been scanned, and an Add from one named source must not quietly become an Add from another.
    const refusing = new Set<string>();
    const fetchOne = (chapter: SourceChapter) => downloadWithFallback({
      // A brand-new add has no lib_series id until persistScan sees chapter one. The helper does not query
      // by this id; keeping the field empty is more honest than inventing an id that persistScan will not use.
      seriesId: existing?.id ?? '', title, folder, meta,
      chapter: { ...chapter, source: source! },
      alternates: async () => [], refusing, allowed: opts.sourceAllowed, hunt: undefined,
      // The add request names this source and the adapter supplied these chapter ids. A brand-new series has
      // no follow row yet, so its current authority is this exact one-source selection rather than a DB follow.
      sourceAllowedNow: async candidate=>{
        if(candidate.source!==source)return false;
        if(!opts.userId)return true;
        const viewer=await downloadViewer(opts.userId);
        if(!viewer || !sourceAllowedFor(getSource(candidate.source??''),viewer.maxAgeRating))return false;
        try{await resolveAddScope(viewer,{visibility:scope.visibility,libraryId:scope.libraryId});}catch{return false;}
        const current=await one<{id:string}>('SELECT id FROM lib_series WHERE folder=$1 AND merged_into IS NULL',[folder]);
        return !current || await seriesVisible(current.id,viewer);
      },
    });
    let firstPages = 0; let blockReason: string | null = null; let diskFull: string | null = null;
    // Found already on disk: part of the result, so checked against the library at the end like what landed.
    const onDisk: number[] = [];
    try {
      // `toFetch`, not `selected`: the first chapter this run actually has to go and get. A selection
      // whose first chapters are already in the library starts at the first one that is not (#65).
      const out = await fetchOne(toFetch[0]);
      if (out.kind === 'landed' || out.kind === 'partial') {
        firstPages = out.pages;
        landed.push({
          number: toFetch[0].number, scanlator: out.chapterUsed.scanlator, source: out.via, title: out.chapterUsed.title, chapterId: out.chapterUsed.sourceId,
          ...(out.kind === 'partial' ? { missing: out.missing.map((i) => i + 1) } : {}),
        });
        if (out.kind === 'partial') {
          const j = jobs.get(folder);
          if (j) {
            j.partial = (j.partial ?? 0) + 1;
            tell(j, say('job.partial', { number: toFetch[0].number, n: out.missing.length }));
          }
        }
      } else if (out.kind === 'skipped' && out.why === 'on_disk') {
        firstPages = 1;
        onDisk.push(toFetch[0].number);
      } else if (out.kind === 'skipped' && out.why === 'refusing') {
        // v0.79.0: not asked at all -- the source was already in a cooldown when the add began (a Discover search a
        // moment ago can put it there). That is the same "not now" as a refusal, and with Finish downloads on their own
        // the series is kept for later; it read as an undownloadable title ("Try a different source", 422). Reintroduce
        // by dropping this branch: "an add whose source is cooling keeps the series" in finishDownloads.int.test.ts
        // finds no row.
        const h = await blockedNow(source!).catch(() => null);
        if (h) blockReason = h.status === 'ok' ? 'down' : h.status;
      } else if (out.kind === 'failed') {
        blockReason = out.err?.blockStatus || null;
      }
    }
    catch (e: any) { blockReason = e?.blockStatus || null; diskFull = e?.diskFull ? String(e.message) : null; }
    if (!firstPages && finishOn && blockReason && !diskFull) {
      const kept = await keepForLater().catch((e) => { console.warn(`[add] ${folder}: not kept for later: ${(e as Error)?.message || e}`); return null; });
      if (kept) {
        if (owing) await setOwed(kept, toFetch.map((c) => c.number));
        // v0.80.0: the scout looks for it on the other sources meanwhile (lib/sourceScout.ts), first of all.
        // Reintroduce by dropping it: "an add whose source is cooling keeps the series" in finishDownloads.int.test.ts
        // finds no request.
        await requestScout(kept, 'refused');
        const j = jobs.get(folder);
        if (j) {
          j.status = 'error'; j.seriesId = kept; j.finishedAt = Date.now(); noteShort(j, toFetch, [], []);
          tell(j, say('job.refusingWillFinish', { source: src.name, status: blockReason }));
        }
        return { ok: false, status: 429, error: 'blocked', blockStatus: blockReason, seriesId: kept,
          message: `${say('job.refusingWillFinish', { source: src.name, status: blockReason }).text}` };
      }
    }
    if (!firstPages) {
      // A full disk used to read as "this title may be licensed", which sends a person off to try another
      // source for a problem no source can fix.
      const whyPart = diskFull
        ? say('job.noSpaceToDownload', { error: diskFull })
        : blockReason
        ? say('job.refusing', { source: src.name, status: blockReason })
        : say('job.undownloadable');
      const why = whyPart.text;
      if (opts.wait === false) {
        // Detached: the caller has already been told the download started, so this card IS the failure
        // report. It is deliberately not swept -- see sweepJobs -- and is dismissed by hand.
        const j = jobs.get(folder); if (j) { j.status = 'error'; tell(j, whyPart); j.finishedAt = Date.now(); noteShort(j, toFetch, [], []); }
      } else {
        // Awaited: the caller gets a real HTTP answer and has its own reporting, so leaving a card behind
        // would just be noise -- the bulk importer would strand one per failed title.
        jobs.delete(folder);
      }
      if (diskFull) return { ok: false, status: 507, error: 'disk_full', message: why };
      if (blockReason) {
        return { ok: false, status: 429, error: 'blocked', blockStatus: blockReason, message: `${why} Wait a bit or pick another source.` };
      }
      return { ok: false, status: 422, error: 'undownloadable', message: `${why} Try a different source.` };
    }
    const j0 = jobs.get(folder); if (j0) j0.done = 1;
    let runArchive: AddResult['archive'];
    // This folder, not the library: an inline add must not wait for a full pass to reach it (see persistScan).
    await persistScan(folder).catch(logScanError);
    await setBookDates(folder, selected).catch(() => {});
    await setBookMeta(folder, landed).catch(() => {});
    // The numbering before the routing below, as on the branch above: routed means numbered.
    await stampAddNumbering({ folder }, source!, numbered.decision).catch((e) => console.warn(`[add] ${folder}: numbering not recorded: ${(e as Error)?.message || e}`));
    // The floor the person's selection earns, computed above the "nothing left to fetch" branch so both
    // writers use the one expression -- and from `selected`, which is what was asked for.
    await q('UPDATE lib_series SET auto_update = $1, owed_numbers = NULL, source_id = $2, source_series_id = $3, chapter_floor = $5, lang = COALESCE(lang, $6), age_rating = GREATEST(age_rating, $7::int), scanlator_prefs = COALESCE($8::jsonb, scanlator_prefs) WHERE folder = $4',
      [autoUpdate !== false, source, sourceId, folder, floor, stateLang, addedAgeRating, ownPrefs]).catch(() => {});
    // Which way it reads, when the source can say (MangaDex: the original language). After persistScan, so
    // the row exists; below a ComicInfo that already said otherwise (lib/readingDirection.ts).
    await learnDirection({ folder }, series?.readingDirection, 'source').catch(() => {});
    await learnTypeFromSource({ folder }, series);
    // The listing the series page and "Who scanlates this" read is written here from the chapters this add
    // already fetched -- no second call to the source -- so a title opened straight from Discover shows
    // its groups and versions at once instead of only what is on disk until the sweep reaches it. Held is
    // empty on purpose: the add ran with patience 0. Best effort, like every stamp above.
    const seriesId = (await q<{ id: string }>('SELECT id FROM lib_series WHERE folder = $1', [folder]).catch(() => []))[0]?.id;
    let runEdition: AddedEdition | undefined;
    if (seriesId) {
      // The dialog's "Open in library" navigates by this (#67). A fresh download had no row to name when
      // the add was answered -- persistScan minted it from the chapter above -- so the id reaches the
      // dialog on the card it is already polling, rather than through a title search that can find the
      // wrong series. Set before the listing and the judgement, because neither is waited for.
      const card = jobs.get(folder); if (card) card.seriesId = seriesId;
      runEdition = await linkHere(seriesId);
      if (card && runEdition) card.edition = runEdition;
      await replaceListing(seriesId, listingRows(chapters, chosen, new Set(), source!, releaseOrder(prefs))).catch(() => {});
      await learnAltTitles(seriesId, series?.summary); // v0.49.1, as on the nothing-yet branch
      // Queued once the row, its numbering, its floor and its listing exist; the archive then waits on this add's
      // own card (jobBusy) until the chapters the person picked are in, and only then starts on the rest.
      if (archiveOpt) runArchive = await archiveRest(seriesId, archiveOpt);
      // Only once the listing is written, and only from here: the row did not exist when the dialog was
      // answered (persistScan minted it from chapter 1 above), and the judgement measures against this
      // listing -- against `lib_books` it would see one chapter and refuse everything as `too_few_listed`
      // (autoFollow.int.test.ts, "a download add carries the results on its job card"). Detached; the
      // loop below does not wait for it.
      judgeAlsoFollow(folder, seriesId, opts);
    }
    if (series?.coverUrl) {
      await q(`INSERT INTO series_art (series_id, cover, checked_at) SELECT id, $1, NULL FROM lib_series WHERE folder = $2
        ON CONFLICT (series_id) DO UPDATE SET cover = COALESCE(series_art.cover, EXCLUDED.cover)`, [series.coverUrl, folder]).catch(() => {});
    }
    void artByTitle({ folder }, title, opts.userId ?? null);
    void (async () => {
      let failures = 0;
      // As in startDownloadJob: a failed add says what is still to fetch, when the loop stops and at the end.
      const noteLeft = () => { const j = jobs.get(folder); if (j?.status === 'error') noteShort(j, toFetch, landed, onDisk); };
      for (const ch of toFetch.slice(1)) {
        if (jobs.get(folder)?.cancelRequested) break; // Cancel (#82): between chapters, never mid-write
        let out: Awaited<ReturnType<typeof downloadWithFallback>>;
        try {
          out = await fetchOne(ch);
        } catch (e: any) {
          const j = jobs.get(folder);
          if (e?.diskFull) {
            if (j) {
              j.status = 'error';
              tell(j, say('job.noSpace', { error: String(e.message) }), savedSoFar(j));
              j.finishedAt = Date.now();
            }
            break;
          }
          failures++;
          if (seriesId) await noteChapterFailure({ seriesId, title, number: ch.number, sourceId: source!, err: e }).catch(() => {});
          if (j) tell(j, say('job.failed', { n: failures, error: noteError(j, ch.number, e) }));
          continue;
        }
        const j = jobs.get(folder);
        if (out.kind === 'landed' || out.kind === 'partial') {
          landed.push({
            number: ch.number, scanlator: out.chapterUsed.scanlator, source: out.via, title: out.chapterUsed.title, chapterId: out.chapterUsed.sourceId,
            ...(out.kind === 'partial' ? { missing: out.missing.map((i: number) => i + 1) } : {}),
          });
          if (j) {
            j.done++;
            if (out.kind === 'partial') {
              j.partial = (j.partial ?? 0) + 1;
              tell(j, say('job.partial', { number: ch.number, n: out.missing.length }));
            }
            if (j.done % 5 === 0) await persistScan(folder).catch(logScanError);
          }
          continue;
        }
        if (out.kind === 'skipped') {
          // An old file in a revived folder is part of the requested result; a refusal is not. With no
          // alternate source the latter leaves every remaining chapter nowhere to go, so stop at one strike.
          if (out.why === 'on_disk') {
            onDisk.push(ch.number);
            if (j) { j.done++; if (j.done % 5 === 0) await persistScan(folder).catch(logScanError); }
            continue;
          }
          if (j) {
            j.status = 'error';
            tell(j, finishOn ? say('job.stoppedWillFinish', { source: src.name }) : say('job.stopped', { source: src.name }), savedSoFar(j));
            j.finishedAt = Date.now();
          }
          // What is left goes on the card with the error, before the finishing hand-off's writes: a poll in between read
          // an error card with nothing to try again (downloadsView.int.test.ts, on a slower database). As startDownloadJob.
          noteLeft();
          if (finishOn && seriesId) {
            await backFirst(seriesId);
            await requestScout(seriesId, 'refused', { numbers: leftOf(toFetch, landed, onDisk) });
          }
          break;
        }

        failures++;
        if (seriesId) await noteChapterFailure({ seriesId, title, number: ch.number, sourceId: out.via, err: out.err }).catch(() => {});
        if (refusing.has(out.via)) {
          if (j) {
            j.status = 'error';
            tell(j, finishOn
              ? say('job.stoppedRefusingWillFinish', { source: src.name, status: String(out.err?.blockStatus ?? '') })
              : say('job.stoppedRefusing', { source: src.name, status: String(out.err?.blockStatus ?? '') }), savedSoFar(j));
            j.finishedAt = Date.now();
          }
          noteLeft();
          if (finishOn && seriesId) {
            await backFirst(seriesId);
            await requestScout(seriesId, 'refused', { numbers: leftOf(toFetch, landed, onDisk) });
          }
          break;
        }
        // ANY other failure -- a permission error, a chapter with no readable pages -- must not advance
        // the bar. The next chapter may still be healthy, so keep going as the old loop did.
        if (j) tell(j, say('job.failed', { n: failures, error: noteError(j, ch.number, out.err) }));
      }
      noteLeft();
      await persistScan(folder).catch(logScanError);
      await setBookDates(folder, selected).catch(() => {});
      await setBookMeta(folder, landed).catch(() => {});
      const j = jobs.get(folder);
      // The same check a Fetch makes (#109): an add whose folder the scan never reaches downloaded every chapter
      // into it and ended "done" -- the series nowhere in the library, the card green. Whatever else the run
      // says, this is what the person needs to know first, so it wins over a cancel or a count of failures.
      // Reintroduce by dropping it: "an add whose download the scan never reaches says so" in
      // scanResilience.int.test.ts ends `done`.
      const unindexed = await notInLibrary(folder, [...landed.map((l) => l.number), ...onDisk]).catch(() => [] as number[]);
      if (j && unindexed.length) {
        j.status = 'error'; j.finishedAt = Date.now();
        j.unscanned = unindexed;
        tell(j, ...notInLibraryParts(folder, unindexed));
      } else if (j && j.status !== 'error' && j.cancelRequested) {
        j.cancelled = true; j.status = 'done'; j.finishedAt = Date.now();
        tell(j, ...cancelledParts(j, failures));
      } else if (j && j.status !== 'error') {
        // "Done" has to mean everything landed. A run that lost chapters ends as an error carrying the
        // count, because a green tick over a short library is worse than no tick at all: it tells you to
        // stop looking.
        j.status = failures ? 'error' : 'done';
        j.finishedAt = Date.now();
      }
      noteLeft();
      // What it is still owed, now that the job is over: nothing after a Cancel, which is somebody saying stop.
      if (owing && seriesId) await setOwed(seriesId, j?.cancelRequested ? [] : shortOf(toFetch, landed, onDisk));
    })();
    // `chapters` is what this add will FETCH, which is why it counts `toFetch`: a re-add that finds half
    // the run on disk is downloading half a run, and telling the dialog otherwise would put a progress
    // bar over a count the job can never reach. An awaited caller is answered after the scan above, so
    // the id is known here whatever the branch -- `existing?.id` is only the revive case (#67).
    return {
      ok: true, status: 200, title, folder, chapters: toFetch.length, seriesId: seriesId ?? existing?.id,
      ...(opts.archive ? { archive: runArchive ?? 'nothing' } : {}), ...(runEdition ? { edition: runEdition } : {}),
    };
  };

  if (opts.wait !== false) return run();
  // Detached. `started` is what lets the caller say "downloading now" rather than guessing from
  // `chapters === 0`, which is the only signal an already-in-library answer has ever had.
  //
  // ⚠️ The only branch that cannot answer with a series id: this returns before `run()` has fetched
  // anything, so on a first add persistScan has not minted the row yet. A revive already has its id;
  // everything else reads it off the job card once chapter one is scanned (`Job.seriesId`).
  void withOrigin('add', opts.userId ?? null, run).catch(() => {});
  return {
    ok: true, status: 200, title, folder, chapters: toFetch.length, started: true, seriesId: existing?.id,
    ...(opts.archive ? { archive: archiveOpt ? 'later' as const : 'nothing' as const } : {}),
    // The link waits for the row, which persistScan mints from chapter one: the job card carries the outcome.
    ...(edition ? { edition: { lang: edition.lang } } : {}),
  };
}

/**
 * The language most of these chapters are in, as an app code, or null when none says (v0.52.0). Ties go to the one
 * met first, which is the source's own order.
 */
function majorityLang(chapters: ReadonlyArray<{ lang?: string }>): string | null {
  const n = new Map<string, number>();
  for (const c of chapters) {
    const l = canonLang(c.lang);
    if (l) n.set(l, (n.get(l) ?? 0) + 1);
  }
  let best: string | null = null;
  for (const [l, k] of n) if (best === null || k > n.get(best)!) best = l;
  return best;
}

/**
 * Map a Mihon backup entry's source id to an installed, enabled Suwayomi extension adapter, if any.
 *
 * Suwayomi stores the very same 64-bit Mihon source id in `suwayomi_sources.source_id` (written by
 * `remember()` in lib/sources/suwayomi/register.ts), as a decimal string. Whether that string is the signed
 * or unsigned rendering of the id depends on how the source plugin computed its hash, so both forms parsed
 * out of the backup (`BackupEntry.sourceIdUnsigned` / `sourceIdSigned`) are checked. Only Suwayomi-backed
 * sources can match here — MangaDex, engine sites and custom sites have no Mihon source id to compare
 * against, and fall through to title search in `resolveCandidate` below like they always did.
 */
export async function mihonSourceToAdapter(ids: { sourceIdUnsigned?: string; sourceIdSigned?: string }): Promise<string | null> {
  const candidates = [...new Set([ids.sourceIdUnsigned, ids.sourceIdSigned].filter((x): x is string => !!x))];
  if (!candidates.length) return null;
  const rows = await q<{ source_id: string }>(
    'SELECT source_id FROM suwayomi_sources WHERE source_id = ANY($1) AND enabled = true',
    [candidates],
  ).catch(() => []);
  // Signed/unsigned forms name one source, never permission to choose between two installed sources.
  if (new Set(rows.map((r) => r.source_id)).size !== 1) return null;
  const id = swAdapterId(rows[0].source_id);
  if (await isDisabled(id).catch(() => false)) return null;
  return getSource(id) ? id : null;
}

export interface ResolvedCandidate {
  source: string; sourceId: string; title: string; coverUrl?: string; confidence: MatchConfidence;
  /** The alternate title the match was found under; null when the search title itself found it. */
  matchedVia: string | null;
  ambiguous?: boolean;
}

/** How many of an entry's other names one resolve tries: each is one more outbound search per source that misses. */
const RESOLVE_ALT_TITLES = 3;

/**
 * A Mihon manga url and a Suwayomi `path` for the same entry can differ by a leading or trailing slash
 * (extensions are inconsistent about both), and by nothing else -- so that is all this forgives. Anything
 * looser (case, query string, host) would let two different entries compare equal, which is the one
 * mistake the url exists to rule out.
 */
export const normPath = (p: string) => p.trim().replace(/^\/+/, '').replace(/\/+$/, '');

/**
 * Best cross-source match for one import-batch title, source-id-aware.
 *
 * If the backup entry says which Mihon source it came from and that source is installed here, THAT source
 * is searched first. A hit there is `same_source` ONLY when its extension-relative `path` equals the url
 * the backup stored for the manga: source id + url is Mihon's identity for a manga, so that pair proves
 * "the same catalogue entry" even after the site retitled it. Without that proof a home-source hit is
 * judged by title like any other source's (`pickBestScored`'s own tiers), and then the preferred-order
 * search across every other source runs, same as `findBestMatch`.
 *
 * ⚠️ NEVER take the home source's first result when nothing matched: a source's first result for a title it
 * lacks is an unrelated manga (the "wrong manga" bug `pickBest` exists to prevent), and here it would have
 * carried the top confidence tier, rendered green, and been hidden from "Needs attention". No confident
 * hit anywhere means `null`, and the row stays `unresolved` for a person to search by hand.
 *
 * `altTitles` (a tracker entry's romaji title and synonyms) are searched AFTER the search title, in order.
 * Weak matches remain fallbacks while stronger alternatives are tried: a source that carries "Attack on Titan" only as
 * "Shingeki no Kyojin" is the same match, and without the second try every such row sat in "no match
 * found". Each hit is scored against the term that was searched, and `matchedVia` says which alternate
 * found it (null for the search title) so the review row can say so instead of flagging a romaji hit as a
 * wrong pick. At most 24 preferred-source queries and 60 seconds per title, shared across up to three alternates;
 * manual search still offers every enabled source. Duplicate exact entries remain explicitly reviewable.
 *
 * ⚠️ The TERM loop is the outer one in the cross-source pass: the title on every source, then the first
 * alternate on every source, and so on. Nested the other way (every term on source 1, then source 2), an
 * alternate's weak `contains` hit on the first source pre-empted an exact hit for the title on the second
 * -- AniList synonyms are user-contributed ("AoT", "Atak Tytanów"), and "AoT" on a site that lacks the
 * series answered "Chaotic Love Story" while the next site carried "Attack on Titan" exactly and was never
 * asked. The home source keeps its own block above so a saved source+path can prove identity across every
 * alias before another source's title match is considered.
 */
export async function resolveCandidate(entry: { title: string; altTitles?: string[]; url?: string; sourceIdUnsigned?: string; sourceIdSigned?: string }): Promise<ResolvedCandidate | null> {
  // The search title first, then each distinct alternate; an alternate that normalises to the title (or to
  // an earlier alternate) would only repeat a search that already missed.
  const terms: string[] = [entry.title];
  for (const a of entry.altTitles ?? []) {
    if (terms.length - 1 >= RESOLVE_ALT_TITLES) break;
    const t = a.trim();
    if (t && !terms.some((x) => norm(x) === norm(t))) terms.push(t);
  }
  const viaOf = (term: string): string | null => (term === entry.title ? null : term);
  const deadline = Date.now() + 60_000;
  let queriesLeft = 24;
  const perTerm = Math.max(1, Math.floor(24 / terms.length));
  let fallback: ResolvedCandidate | null = null;
  const rank = (c: MatchConfidence) => c === 'same_source' ? 4 : c === 'exact' ? 3 : c === 'contains' ? 2 : 1;
  const retain = (candidate: ResolvedCandidate): ResolvedCandidate | null => {
    if (!fallback || rank(candidate.confidence) > rank(fallback.confidence) ||
      (rank(candidate.confidence) === rank(fallback.confidence) && fallback.ambiguous && !candidate.ambiguous)) fallback = candidate;
    return !candidate.ambiguous && (candidate.confidence === 'same_source' || candidate.confidence === 'exact') ? candidate : null;
  };
  const choose = (raw: Awaited<ReturnType<NonNullable<ReturnType<typeof getSource>>['search']>>, term: string, source: string): ResolvedCandidate | null => {
    const best = pickBestScored(raw, term);
    if (!best?.item.sourceId) return null;
    const ambiguous = (best.confidence === 'exact' && new Set(raw.filter(r => norm(r.title) === norm(term)).map(r => r.sourceId).filter(Boolean)).size > 1) ||
      importMatchNeedsReview({ confidence: best.confidence, backup_title: entry.title, alt_titles: terms.slice(1), match_title: best.item.title });
    return { source, sourceId: best.item.sourceId, title: best.item.title, coverUrl: best.item.coverUrl,
      confidence: best.confidence, matchedVia: viaOf(term), ambiguous };
  };

  const home = await mihonSourceToAdapter(entry);
  if (home) {
    const src = getSource(home);
    if (src) {
      const want = entry.url ? normPath(entry.url) : '';
      const identity = (raw: SourceSeries[], term: string): ResolvedCandidate | null => {
        const hits = raw.filter((r) => r.source === home && !!r.sourceId && !!r.path && normPath(r.path) === want);
        const hit = hits[0];
        return hit ? { source: home, sourceId: hit.sourceId, title: hit.title, coverUrl: hit.coverUrl,
          confidence: 'same_source', matchedVia: viaOf(term), ambiguous: new Set(hits.map((r) => r.sourceId)).size > 1 } : null;
      };
      // The same entry at an address the site has since moved (#425): a new section or domain prefix in front of the slug
      // or id it always had (`/manga/fire-force.3xj4` saved, `/series/fire-force.3xj4` now). Not proof, so held for a
      // person to confirm; but it is this source's own entry, which a title search under another name never finds.
      const tail = (p: string) => normPath(p).split('/').pop()?.toLowerCase() ?? '';
      const wantTail = want ? tail(want) : '';
      const likely = (raw: SourceSeries[], term: string): ResolvedCandidate | null => {
        const hit = wantTail ? raw.find((r) => r.source === home && !!r.sourceId && !!r.path && tail(r.path) === wantTail) : undefined;
        return hit ? { source: home, sourceId: hit.sourceId, title: hit.title, coverUrl: hit.coverUrl,
          confidence: 'same_source', matchedVia: viaOf(term), ambiguous: true } : null;
      };
      if (want && src.lookupByPath) {
        try {
          const budget = Math.min(deadline - Date.now(), 5000);
          if (budget > 0 && queriesLeft-- > 0) {
            const found = identity(await withTimeout(src.lookupByPath(entry.url!, budget), budget), entry.title);
            if (found) return found;
          }
        } catch { /* cold/unsupported engine catalogue or failed refresh: try titles and aliases safely */ }
      }
      for (const term of terms) {
        try {
          const remaining = deadline - Date.now();
          if (remaining <= 0 || queriesLeft-- <= 0) return fallback;
          const raw = await withTimeout(src.search(term), Math.min(remaining, budgetFor(src, 10000)));
          // Tracker links in Mihon backups carry alternate names. A saved path proves the same entry
          // under ANY of those searches, including a renamed title absent from the original results.
          const byUrl = want ? identity(raw, term) : null;
          if (byUrl) return byUrl;
          // Reintroduce by dropping this: "a moved address on the backup's own source" in importBatch.int.test.ts
          // suggests another series.
          const moved = likely(raw, term);
          if (moved) { retain(moved); continue; }
          const candidate = choose(raw, term, home);
          if (candidate) {
            // A home-source title hit with a conflicting saved path cannot be silently accepted. Keep
            // trying aliases for identity before presenting that suggestion for manual confirmation.
            if (want) candidate.ambiguous = true;
            const exact = retain(candidate); if (exact) return exact;
          }
        } catch { /* fall through to the next term, then the cross-source search */ }
      }
    }
  }
  // The sources to ask, settled once: with the terms outside, the disabled check would otherwise run once
  // per term per source.
  const order: Array<{ id: string; src: NonNullable<ReturnType<typeof getSource>> }> = [];
  for (const id of findOrder()) {
    if (id === home) continue; // already tried above
    const src = getSource(id);
    if (!src) continue;
    if (await isDisabled(id).catch(() => false)) continue;
    order.push({ id, src });
  }
  // A suggestion held on the backup's own source is the person's to confirm. Another source's exact title must not quietly
  // take its place and import from a source they never used (it returned at once, ready to import): it can still become
  // the suggestion if it ranks higher, held the same way. Reintroduce by dropping `homeHeld`: "a held suggestion on the
  // backup's own source" in importBatch.int.test.ts imports from the other source unreviewed.
  const homeHeld = (fallback as ResolvedCandidate | null)?.source === home && !!home;
  for (const term of terms) {
    for (const { id, src } of order.slice(0, perTerm - (home ? 1 : 0))) {
      try {
        const remaining = deadline - Date.now();
        if (remaining <= 0 || queriesLeft-- <= 0) return fallback;
        const candidate = choose(await withTimeout(src.search(term), Math.min(remaining, budgetFor(src, 10000))), term, id);
        if (candidate && homeHeld) candidate.ambiguous = true;
        if (candidate) { const exact = retain(candidate); if (exact) return exact; }
      } catch { /* try the next source, then the next term */ }
    }
  }
  return fallback;
}

/** Best single cross-source match for a title (searches sources in preferred order, returns the first real hit). */
export async function findBestMatch(term: string): Promise<{ source: string; sourceId: string; title: string } | null> {
  const r = await resolveCandidate({ title: term });
  return r && !r.ambiguous ? { source: r.source, sourceId: r.sourceId, title: r.title } : null;
}

export default async function sourceRoutes(app: FastifyInstance) {
  app.addHook('preHandler', authenticate);

  /**
   * Every route in this file is "add something to the library", or a step towards it.
   *
   * `canDownload: false` was enforced in exactly one place in the entire server -- the final POST -- so a
   * denied account could still list every source, search them, browse their newest pages and read full
   * series detail. It only met a wall on the last button. One hook removes the whole surface, and folds in
   * the copy of this check that used to live inside `add`.
   *
   * Semantics are otherwise unchanged: only the literal `false` denies, an absent permission is allowed, and
   * admins are exempt. The one deliberate change is denying when the user row cannot be read, where the old
   * check fell through to allowed -- a database blip should not open the one route that writes to disk.
   */
  app.addHook('preHandler', async (req, reply) => {
    const me = await one<{ role: string; perms: { canDownload?: boolean } | null }>(
      'SELECT role, perms FROM users WHERE id = $1', [userIdOf(req)]).catch(() => null);
    if (!me) return reply.code(403).send({ error: 'forbidden', message: 'Could not check your permissions.' });
    if (!actsAsAdmin(req) && me.perms?.canDownload === false) {
      return reply.code(403).send({ error: 'forbidden', message: "You don't have permission to add series." });
    }
    // Resolved once per request, as in catalog.ts. Only `maxAgeRating` is read here, but taking the whole
    // context means this file cannot drift from everyone else's idea of who the viewer is.
    (req as any).viewCtx = await viewCtxFor(userIdOf(req), roleOf(req), { hideAdult: hideAdult(req) });
  });

  const vc = (req: FastifyRequest): ViewCtx => (req as any).viewCtx as ViewCtx;
  // The slow archive's routes (#117), behind the canDownload hook above like everything else here.
  registerArchiveRoutes(app, vc);
  /** Same shape for every by-id rejection, and it does not say what is being withheld. */
  const denySource = (reply: FastifyReply) =>
    reply.code(403).send({ error: 'forbidden', message: 'That source is not available on this account.' });
  /** An account capped below 18: the age cap's per-title half, for sources (MangaDex) that rate each title. */
  const cappedBelowAdult = (req: FastifyRequest) => { const cap = vc(req).maxAgeRating; return cap !== null && cap < ADULT_RATING; };
  /**
   * What a by-id listing may show this viewer: a title its source rates adults-only is left out for an account capped
   * below 18 and while the "Show 18+" chip is off -- the rule search-all already applies (ratingOf). sourceAllowedFor
   * cannot do it, because MangaDex as a whole is not an adult source; without this its erotica covers listed for a
   * child's account. Reintroduce by returning `items`: "a capped account's MangaDex listing leaves erotica out" in
   * ageRatingOnAdd.int.test.ts lists it.
   */
  const ratedForViewer = <T extends { contentRating?: string; genres?: string[] }>(req: FastifyRequest, items: T[]): T[] =>
    cappedBelowAdult(req) || vc(req).hideAdultLibraries ? items.filter((r) => !adultSourceSeries(r)) : items;
  /** The sources this viewer may reach, in registry order. This is the ACCESS rule and nothing else. */
  const reachable = (req: FastifyRequest): SourceAdapter[] =>
    listSources().filter((s) => sourceAllowedFor(s, vc(req).maxAgeRating));
  /**
   * The sources this viewer may be SHOWN, in registry order: `reachable` minus the adult ones while the
   * "Show 18+" chip is off.
   *
   * This is lib/visibility.ts's `browsable()` / `visible()` split applied to the source registry, for the
   * same reason and with the same shape. `reachable` is `visible()`: an account capped below 18 may not
   * have an adult source at all, and every by-id route refuses it. `surfaceable` is `browsable()`: it
   * answers "do not put this in front of me unasked", it is a preference carried per request (`?adult=1`,
   * see `hideAdult`), and it applies only to routes that LIST sources or paint their covers. Without it the
   * chip hid 18+ libraries while Discover kept listing twelve adult providers and their newest covers --
   * issue #64, and docs/api.md promised the opposite in writing. `/api/sources/jobs` below already does
   * exactly this for download cards, keyed on the series folder; this is the same rule keyed on the source.
   *
   * ⚠️ Deliberately NOT applied to `fill/scan`, `detail` or `add`. Those are explicit acts on a series or a
   * source the person just named, and a series whose own source is adult must stay fillable and fetchable
   * while the chip is off -- hiding it there would break the library rather than tidy a screen, which is
   * the very line `browsable()` draws against `visible()`.
   */
  const surfaceable = (req: FastifyRequest): SourceAdapter[] => {
    // Through `sourceBrowsableFor` rather than `isNsfw` alone, so a source the admin NAMED as adult in
    // server_settings.adult_sources drops out too, even though its extension does not flag itself.
    const ctx = vc(req);
    return reachable(req).filter((s) => sourceBrowsableFor(s, ctx));
  };
  /**
   * The sources a person may browse, search and pick from: `surfaceable` minus the backup extensions' (v0.82.0,
   * lib/backupExtensions.ts) -- the ones Uchiyomi installed by itself to finish downloads, which download like any
   * source and are nobody's choice. The owner: Discover should show "only the sources he actually added". Every
   * Discover fan-out and listing reads this; GET /api/sources still lists them, flagged, because it is also how the
   * reader, the series page and the downloads name a chapter's source. Reintroduce by reading `surfaceable` here:
   * "a backup is listed for its name, flagged, and never asked by Discover" in backupDiscover.int.test.ts finds it searched.
   */
  const discoverable = (req: FastifyRequest): SourceAdapter[] => surfaceable(req).filter((s) => !s.backup);

  app.get('/api/sources', async (req) => {
    const health = new Map((await healthAll()).map((h) => [h.source_id, h]));
    // Which language a source serves is an operator's choice recorded per source, not a property of the
    // adapter (adapters are code), so it lives only in suwayomi_sources. Discover groups by it: forty-five
    // sources across thirty languages is a list nobody can use, and most of them are the same site repeated.
    // A 45-row read on a route the client already polls. `pkg_name`/`ext_name` ride along on the same read:
    // which extension package a source came out of is likewise something only the engine told us at
    // registration, and the Providers page folds one package's language variants into one card by it.
    const swRows = new Map(
      (await q<{ source_id: string; lang: string | null; pkg_name: string | null; ext_name: string | null }>(
        'SELECT source_id, lang, pkg_name, ext_name FROM suwayomi_sources WHERE enabled = true',
      ).catch(() => [])).map((r) => [r.source_id, r]),
    );
    /**
     * The extension behind an `sw:` source, or null for every other kind of source. When the engine gave
     * no package name -- rows remembered before the columns existed and not re-listed since -- the display
     * name minus its trailing ` (EN)` / ` (PT-BR)` / ` (ALL)` stands in as the name, with `pkgName` null so
     * the client knows it is grouping on a guess. The suffix is what Suwayomi appends to a multi-language
     * extension's variants, so stripping it is what makes "3Hentai (EN)" and "3Hentai (JA)" fold together.
     */
    // Only a SHORT, upper-case, letters-and-hyphens tag in the last bracket is a language suffix. Anything
    // else in brackets is part of the name: a site called "Manga (Reader)" must stay one word, not fold.
    const stripLangSuffix = (name: string): string => name.replace(/\s\((?:[A-Z]{2,3}(?:-[A-Z]{2,4})?|ALL)\)$/, '').trim() || name;
    const extensionOf = (s: SourceAdapter): { pkgName: string | null; name: string } | null => {
      // v0.52.0 (#123): MangaDex is one adapter per language, and all of them are one provider to the person
      // looking -- Providers folds them into one card by this, as it folds an extension's languages.
      if (s.rateGroup === MANGADEX_GROUP) return { pkgName: MANGADEX_GROUP, name: 'MangaDex' };
      if (!isSwAdapterId(s.id)) return null;
      const row = swRows.get(s.id.slice(SW_PREFIX.length));
      if (row?.pkg_name || row?.ext_name) return { pkgName: row.pkg_name ?? null, name: row.ext_name || stripLangSuffix(s.name) };
      return { pkgName: null, name: stripLangSuffix(s.name) };
    };
    // How many series the library actually holds from each source, keyed on the ADAPTER ID rather than the
    // display name. `lib_series.source` is the folder's parent, which is the name the source had when the
    // series was added, so renaming a source orphans its history: on this install the same adapter reads as
    // 13 under "Aqua Manga" and 176 under "Aqua Manga (EN)", when it is one source with 189. `source_id` is
    // written by addSeriesFromSource and is the id the ranking is applied to. NULL means "not from a
    // source" -- filed by hand, or imported -- which is not a vote for anything.
    const usedParams=new Params();
    const used = new Map(
      (await q<{ source_id: string; n: string }>(
        `SELECT source_id, count(*)::text AS n FROM lib_series s
          WHERE ${visible('s',{...vc(req),libraryIds:null,maxAgeRating:null},usedParams)} AND s.source_id IS NOT NULL GROUP BY source_id`, usedParams.values,
      ).catch(() => [])).map((r) => [r.source_id, Number(r.n)]),
    );
    const now = Date.now();
    // Both taken from the same registry snapshot, so the count below and the list beside it can never
    // disagree about how many sources were dropped.
    const mayReach = reachable(req);
    const show = surfaceable(req);
    return {
      /**
       * How many sources this viewer may reach but is not being shown, i.e. the adult ones the chip is
       * hiding right now. It exists so Discover can render the reveal chip at all: `AdultToggle` otherwise
       * appears only where an 18+ LIBRARY exists, and an install with adult sources and no adult shelf
       * would lose those sources with no way to ask for them back.
       *
       * ⚠️ Counted as reachable minus surfaceable, never over the whole registry. For an account capped
       * below 18 `reachable` has already dropped every adult source, so this is 0 by construction and a
       * capped account cannot learn from a number what it is not allowed to be told by name.
       */
      hiddenAdult: mayReach.length - show.length,
      // An adult source is not merely hidden from the wall: it never appears in the list the client fans out
      // over, so a capped account cannot learn its id here and then ask for it directly. `surfaceable` adds
      // the reveal chip's own hide on top of that cap (#64) -- see its comment for why the two are separate.
      content: show.map((s) => {
        const h = health.get(s.id);
        const blocked = !!(h?.blocked_until && new Date(h.blocked_until).getTime() > now);
        // v0.59.0: slow is not quiet. Both still get the diagnosis (the sheet's note says which), but only an empty
        // streak makes a source `quiet`, which the wall asks last: a site that answers slowly behind the solver --
        // Natomanga, with 114 of the owner's series -- was being asked 24th of 29. Reintroduce by folding them
        // together: "a slow source is not quiet" in discoverSources.int.test.ts reads quiet.
        const emptySuspect = (h?.empty_streak ?? 0) >= EMPTY_SUSPECT;
        const suspect = emptySuspect || slowStreakNow(h, now) >= EMPTY_SUSPECT;
        const d = (blocked || suspect) && h
          ? diagnose({
              status: h.status, lastError: h.last_error, consecutive: h.consecutive,
              lastOkAt: h.last_ok_at, emptyStreak: h.empty_streak ?? 0,
              blockedUntil: h.blocked_until, disabled: !!h.disabled,
              slowStreak: slowStreakNow(h, now), budgetMs: listBudget(s),
            })
          : null;
        return {
          id: s.id,
          name: s.name,
          // null means "declares no single language", which is not the same as "serves none": a source
          // like MangaDex belongs in every group rather than in an orphan bucket. An adapter may now declare
          // one itself, which is how MangaDex -- hardcoded to ask for English -- stops joining all thirty.
          lang: s.lang ?? (isSwAdapterId(s.id) ? (swRows.get(s.id.slice(SW_PREFIX.length))?.lang ?? null) : null),
          // Which extension package an `sw:` source came out of, or `mangadex` for every MangaDex language (v0.52.0);
          // null for the other built-ins, packs and custom sites. Providers groups by `pkgName` (or by `name` when
          // that is null) so 3Hentai's twenty-nine language variants are one card rather than twenty-nine.
          extension: extensionOf(s),
          // v0.82.0: a backup extension's source (lib/backupExtensions.ts). Listed for its name; Discover and every
          // source picker leave it out (web lib/sourceGroups.ts discoverSources).
          ...(s.backup ? { backup: true } : {}),
          latest: typeof s.latest === 'function',
          // Reported from the method's presence, exactly as `latest` is. A source without it simply
          // drops out of the wall while Popular is selected, the same way one without `latest` does.
          popular: typeof s.popular === 'function',
          // v0.96.0 (#331): whether a search on it goes on past the first page (types.ts searchPage), so Discover
          // loads more of a search on this source alone only where there is more to load.
          searchPages: typeof s.searchPage === 'function',
          creatorSearch: (['author', 'artist'] as const).some((field) => supportsCreatorSearch(s, field)),
          creatorFields: (['author', 'artist'] as const).filter((field) => supportsCreatorSearch(s, field)),
          // What the reader has actually used. Health-then-alphabetical put "18 Porn Comic" and "1Manga.co"
          // at the front of this install's English group while Aqua Manga -- 176 of its 214 series, answering
          // in 2.5s -- was never in the first six fetched.
          used: used.get(s.id) ?? 0,
          // `quiet` is new, and it is the one state that used to be unrepresentable. A source whose listing
          // has drifted answers 200 with an empty page and throws nothing, so it never earned a cooldown and
          // `status` stayed 'ok' forever while the wall kept fetching it first. `budgetFor` sorts on
          // `status !== 'ok'`, so naming it is all it takes to stop ranking it above sources that work.
          status: h?.disabled ? 'disabled' : blocked ? h!.status : emptySuspect ? 'quiet' : 'ok',
          blockedUntil: blocked ? h!.blocked_until : null,
          // The PUBLIC sentence only, and only when something is actually wrong. Never `fix`, which names
          // containers and config files, and never `last_error`, which carries internal hostnames and ports.
          // This route is cached client-side under one query key that does not vary by account, so there is
          // deliberately no admin branch here: two shapes for one cache key leak on a shared device.
          note: d ? d.reason : null,
          // v0.49.1: the diagnosis code the note is the sentence of, so the web says it in the reader's language
          // (a reason belongs to its code: lib/sourceDiagnosis.ts REASONS). The code is as public as the sentence.
          noteCode: d ? d.code : null,
        };
      }),
    };
  });

  // GET /api/sources/status was here, and is deliberately gone. It answered any AUTHENTICATED caller (this
  // file's preHandler is `authenticate`, not `requireAdmin`) with the raw source_health row, `last_error`
  // included -- the very field the comment fifteen lines above forbids exposing, because it carries internal
  // hostnames and ports. Its own comment said "for the admin provider dashboard", and the admin dashboard
  // has always called the properly gated twin at GET /api/admin/sources (routes/admin.ts). Nothing else ever
  // called this one. Deleted rather than gated, because a second door to the same room is what went wrong.

  app.get('/api/sources/search', async (req, reply) => {
    const { source, q: query, page, creator: rawCreator } = req.query as { source?: string; q?: string; page?: string; creator?: string };
    const creator = rawCreator === 'author' || rawCreator === 'artist' ? rawCreator : undefined;
    if (rawCreator !== undefined && !creator) return reply.code(400).send({ error: 'bad_creator' });
    const src = source ? getSource(source) : null;
    if (!src || !query?.trim()) return { content: [] };
    // `page` (v0.96.0, #331): a later page of the same search, for Discover scrolling a search on this source alone.
    // Only a source that pages its search has one (types.ts searchPage); every other answers a later page with nothing,
    // never its first page again. Clamped like the listings' paging.
    const p = Math.min(SEARCH_MAX_PAGE, Math.max(1, parseInt(page || '1', 10) || 1));
    if (creator ? !supportsCreatorSearch(src, creator) : p > 1 && typeof src.searchPage !== 'function') return { content: [] };
    if (!sourceAllowedFor(src, vc(req).maxAgeRating)) return denySource(reply);
    // Reachable but not surfaceable: the chip is off and this source is adult. An empty page, NOT
    // `denySource` -- 403 is the permission answer and this is not a permission (the same account with
    // `?adult=1` gets the results), and `{ content: [] }` is already what this route answers for a source
    // that has nothing. The source is never even asked, so hiding it costs nothing outbound either.
    if (!discoverable(req).some((s) => s.id === src.id)) return { content: [] };
    const raw = await (creator ? src.searchCreator!(query.trim(), creator, p) : p > 1 ? src.searchPage!(query.trim(), p) : src.search(query.trim())).catch(() => []);
    // dedupe by sourceId (duplicate ids collide on the React key → wrong cover/title on a card)
    const seen = new Set<string>();
    const results = ratedForViewer(req, raw.filter((r) => !!r.sourceId && !seen.has(r.sourceId) && (seen.add(r.sourceId), true))).slice(0, 100);
    // flag titles already in the library so the UI can mark them instead of offering a duplicate add
    return { content: await decorate(results, src.id, vc(req)) };
  });

  // Search a title across ALL enabled providers at once, grouped so one card carries every source that
  // has it — the UI then lets you choose which source to add from (like the trending flow).
  /**
   * What is missing from a series, and who could supply it -- answered as it goes (v0.48.4).
   *
   * Read-only. Answers with a plan id; the chapter URLs stay on this side of the wire and the fill below
   * quotes the id back. The client therefore names a chapter NUMBER and nothing else, so no request can
   * point the downloader at content a person was never shown.
   *
   * The scan asks every reachable source for the title and lists the chapters of each one that has it, and a
   * source behind Cloudflare may take SOLVER_BUDGET_MS (90 s) for either. It used to be one request that waited
   * for the slowest of them all: on an install whose series mostly come from such a source it ran 84 to 180 s,
   * the reverse proxy in front cut it off (nginx's proxy_read_timeout is 60 s by default), and the dialog said
   * "The scan failed." -- while the ☁ on a ghost chapter, which asks only the series' own sources, worked. So
   * the scan runs on its own now. POST starts it, or joins the one this person is already running for the same
   * series and title, and answers with whatever has arrived after SCAN_FIRST_ANSWER_MS (all of it, when every
   * source answers quickly). GET /api/sources/fill/scan/:id answers with the rest as it lands. No request waits
   * on a slow source, so no proxy's limit applies, and each source's card appears when THAT source answers:
   * the series' own source is listed from the start instead of after every other source has searched.
   *
   * POST rather than GET because it fans out across every reachable source, and a GET would be prefetchable
   * and service-worker-cacheable -- the same reasoning as `latestPage` above. The progress route is a GET: it
   * starts nothing, and it answers only the person who started the scan.
   */
  app.post('/api/sources/fill/scan', async (req, reply) => {
    const { seriesId, altTitle } = (req.body ?? {}) as { seriesId?: string; altTitle?: string };
    if (!seriesId) return reply.code(400).send({ error: 'bad_request' });

    // Visible to THIS viewer, not merely present: otherwise a capped member could learn about, and write
    // into, a series they are walled off from. Fails closed, as the permission hook above does.
    // One lookup, through visible(): it carries the deleted/merged rule, the per-library grant and the age
    // cap together, so this route cannot drift from the others by hand-writing part of it. Fails closed --
    // a database blip must not make a series someone cannot see fillable. visible(), NOT browsable(): this
    // acts on a series someone opened by id, and "Show 18+" is a surfacing preference, not a permission --
    // through browsable() "Find missing chapters" answered 404 on any series in an 18+ library (and, with
    // the configurable filter, on any series with a genre marked adult) whenever the switch was off.
    const p = new Params();
    const rows = await q<any>(
      `SELECT s.id, s.title, s.folder, s.source_id, s.source_series_id, s.summary, s.author, s.genres, s.web, s.status,
              s.chapter_floor, s.scanlator_prefs, s.numbering, s.numbering_source, s.numbering_note
         FROM lib_series s WHERE s.id = ${p.add(seriesId)} AND ${visible('s', vc(req), p)}`, p.values,
    ).then((r) => r, () => null);
    if (rows === null) return reply.code(503).send({ error: 'unavailable' });
    const s = rows[0];
    if (!s) return reply.code(404).send({ error: 'not_found' });

    // What this series HOLDS, by the one definition (lib/libraryNumbers.ts): a chapter an admin renumbered
    // counts under its new number, a chapter they deliberately deleted is not a hole to offer filling, and
    // a file the verify task found gone is. This query used to be a bare SELECT of the raw number over
    // every row, so the dialog offered to re-fetch a deletion and disagreed with the Health page next door
    // about which chapters were missing at all.
    const have = await haveNumbers(seriesId);
    // The sources the updater already merges into this series (series_sources), so the dialog can mark a
    // candidate as followed rather than offer to follow it twice.
    const following = (await q<{ source_id: string }>(
      'SELECT source_id FROM series_sources WHERE series_id = $1 ORDER BY created_at', [seriesId],
    ).catch(() => [])).map((r) => r.source_id);
    // Coverage measured against two chapters proves nothing at all: any long series covers them.
    if (have.length < MIN_HAVE) {
      return { done: true, seriesId, title: s.title, have: { count: have.length }, gaps: [], candidates: [], following,
        asking: [], waiting: 0,
        refusal: { code: 'too_few_chapters', message: 'Too few chapters here to match against another source.' } };
    }

    // One scan per person, series and title at a time: a second POST while one runs -- a double tap, the dialog
    // opened again, a refetch -- joins it rather than asking every source a second time.
    const me = userIdOf(req);
    const term = (altTitle || '').trim();
    const key = `${me}\u0000${seriesId}\u0000${term}`;
    sweepFillScans();
    let st = [...fillScans.values()].find((x) => x.key === key && x.endedAt === null);
    if (!st) {
      // A person asking under title after title would otherwise start a fan-out across every source per
      // keystroke of patience. Three at once is more than the dialog ever needs.
      const mine = [...fillScans.values()].filter((x) => x.userId === me && x.endedAt === null).length;
      if (mine >= FILL_SCANS_PER_PERSON) {
        return reply.code(429).send({ error: 'busy', message: 'Your other scans are still asking the sources. Try again when one finishes.' });
      }
      // `reachable`, deliberately NOT `surfaceable`: filling is an explicit act on a series already in the
      // library, so the 18+ chip must not reach it -- a series whose own source is adult would otherwise
      // become unfillable the moment the chip is off, which is data loss dressed up as tidying (#64). Read
      // now: the scan outlives this request, and nothing after this line may look at `req`.
      const allowed = new Set(reachable(req).map((x) => x.id));
      st = startFillScan({ s, seriesId, have, following, term, key, me, allowed });
    }
    // Whatever has arrived after a moment -- everything, for a scan whose sources all answer quickly. The timer is
    // cleared when the scan wins: left running, it held the process open for the rest of SCAN_FIRST_ANSWER_MS,
    // which in four test files pinned to 60 s kept each one alive a minute after its last test.
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([st.settled, new Promise((r) => { timer = setTimeout(r, SCAN_FIRST_ANSWER_MS); })]);
    clearTimeout(timer);
    if (!(await seriesVisible(st.head.seriesId,vc(req)))) return reply.code(404).send({error:'not_found'});
    return fillScanView(st);
  });

  /** The rest of a scan, as it lands: the dialog asks every two seconds until `done`. */
  app.get('/api/sources/fill/scan/:id', async (req, reply) => {
    const st = fillScans.get((req.params as { id: string }).id);
    // Only to the person who started it: what a series lacks, and who has it, is what they asked about.
    if (!st || st.userId !== userIdOf(req)) {
      return reply.code(404).send({ error: 'scan_gone', message: 'That scan has ended. Scan again.' });
    }
    if (!(await seriesVisible(st.head.seriesId,vc(req)))) return reply.code(404).send({error:'not_found'});
    return fillScanView(st);
  });

  /** Starts a scan and returns at once; `settled` resolves when it has asked everyone it is going to ask. */
  function startFillScan(o: {
    s: any; seriesId: string; have: number[]; following: string[]; term: string; key: string; me: string; allowed: Set<string>;
  }): FillScan {
    const { s, seriesId, have } = o;
    // The plan exists from the start and fills in as candidates land, so a card is usable the moment it shows.
    const plan = putPlan({ seriesId, folder: s.folder, chapters: new Map(), candidates: [] });
    const st: FillScan = {
      id: `fs_${randomBytes(9).toString('hex')}`, key: o.key, userId: o.me, endedAt: null, settled: Promise.resolve(),
      plan, asking: new Map(), waiting: 0, refusal: null, failed: null,
      head: {
        seriesId, title: s.title, folder: s.folder,
        have: { count: have.length, first: Math.min(...have), last: Math.max(...have) },
        gaps: gapsOf(have), following: o.following, planId: plan.id, expiresIn: PLAN_TTL, fillMax: FILL_MAX_CHAPTERS,
      },
    };
    fillScans.set(st.id, st);
    st.settled = runFillScan(st, o)
      .catch((e) => {
        console.warn(`[fill] the scan of ${seriesId} failed: ${(e as Error)?.message || e}`);
        st.failed = 'The scan failed. Try again.';
      })
      .finally(() => {
        const end = Date.now();
        st.asking.clear();
        st.waiting = 0;
        st.endedAt = end;
        // The plan's five minutes start when the list is complete, not when the first source was asked: a
        // scan that took three minutes would otherwise leave two to read it in.
        plan.at = end;
      });
    return st;
  }

  async function runFillScan(st: FillScan, o: { s: any; seriesId: string; have: number[]; term: string; allowed: Set<string>; following?: string[] }): Promise<void> {
    const { s, seriesId, have, allowed } = o;
    const plan = st.plan;
    const posting = s.numbering === 'posting_order' && (!s.numbering_source || s.numbering_source === s.source_id);
    // The source a series numbered by its chapter titles was numbered by (#379); for any other series, its own.
    const titlesSource = s.numbering === 'titles' ? (s.numbering_source ?? s.source_id) : s.source_id;
    // The title, up to SEARCH_NAMES of the series' other names (v0.49.1, lib/altTitles.ts) and the typed name, in
    // that order, one key each. An other name is matched EXACTLY (exactHit), never by pickBest's containment and
    // word-overlap tiers: those are what a sequel listed among the names would pass. The three-source stop below
    // is unchanged. Reintroduce by searching the title and the typed name alone: "the fill scan searches under the
    // other names" in altTitles.int.test.ts finds no candidate on the source that files it under another name.
    const alts = await altTitlesFor(seriesId, SEARCH_NAMES);
    const terms: Array<{ term: string; exact: boolean }> = s.title ? [{ term: s.title, exact: false }] : [];
    for (const a of alts) {
      if (![s.title, o.term, ...terms.map((t) => t.term)].some((x) => x && norm(x) === norm(a))) terms.push({ term: a, exact: true });
    }
    if (o.term && o.term !== s.title) terms.push({ term: o.term, exact: false });
    // The series' own release preferences over the global ones, with patience off: a person is choosing
    // from this list now, and holding a chapter for a group that may never post here would read as "not
    // on this source".
    const prefs = await effectivePrefsFor(await readSeriesPrefs(seriesId), 0);
    // One read for every source, rather than one blockedNow() per candidate: the same row answers "is it
    // in a cooldown" and "what is its record", and the record is what the dialog was never told.
    const health = new Map((await healthAll().catch(() => [])).map((h) => [h.source_id, h]));

    type Found = { source: string; name: string; sourceId: string; title: string; coverUrl?: string; pinned: boolean };
    const found: Found[] = [];
    const listings: Promise<void>[] = [];
    // A match's chapter list, fetched the moment the match is found -- not after every other source has
    // searched -- and routed through the shared lookup so it reuses whatever the add dialog already fetched.
    const assessOne = async (f: Found): Promise<void> => {
      const src = getSource(f.source);
      if (!src) return;
      st.asking.set(f.source, { source: f.source, name: f.name });
      try {
        let raw: SourceChapter[] = [];
        let why: Refusal = 'ok';
        const h = health.get(f.source);
        if (h?.blocked_until && new Date(h.blocked_until).getTime() > Date.now()) why = 'blocked';
        else {
          try { raw = (await seriesAndChapters(src, f.sourceId)).chapters; }
          catch { why = 'no_chapters'; }
          // The series' own source, in the numbers the series keeps (#116): a posting-order series holds chapter
          // 20, and the source's own list calls that post 2. Read-only -- the check is what persists new posts.
          if (posting && f.pinned && raw.length) raw = await numberedChapters({ seriesId, sourceId: f.source }, raw);
          // By the chapter titles (#379), as the check reads each source (lib/numbering.ts readsByTitles): read raw, a
          // series numbered so was offered its own source's count, the posts after its last chapter by their old numbers.
          // Reintroduce by reading `raw` as it came: "Find missing reads a source by its titles" in
          // titleNumbering.int.test.ts lists the series' own source as 1 to 36, chapters 31 to 36 new.
          else if (raw.length && readsByTitles(s, raw, { numberingSource: f.source === titlesSource, sourceCounts: !!s.numbering_note?.titles })) {
            raw = titleNumbered(raw);
          }
        }
        // One copy per number BEFORE the list is assessed or stored in the plan. `authorise` filters the
        // stored list by number, so a plan holding two copies of chapter 5 would answer a fill of [5] with
        // both: the second is skipped at the file check, but the job's total counts it, and the bar ends
        // one short of full on a fill that did everything it was asked.
        const list = chooseReleases(raw, prefs).releases;
        const nums = list.map((c) => c.number);
        // The run below a "Latest N" add is offered from the series' own source and nowhere else: this is the
        // dialog the add hint sends people to for the older chapters, and it must be able to deliver them.
        const a = assess(have, nums, { older: f.pinned && s.chapter_floor != null });
        // The list first, then the card: a card is only ever shown once a fill of it can be authorised.
        plan.chapters.set(planKey(f.source, f.sourceId), list);
        plan.candidates.push({
          source: f.source, name: f.name, sourceSeriesId: f.sourceId, title: f.title, coverUrl: f.coverUrl,
          count: list.length, first: nums.length ? Math.min(...nums) : null, last: nums.length ? Math.max(...nums) : null,
          coverage: Math.round(a.coverage * 100) / 100, matched: a.matched,
          fillable: a.fillable, newer: a.newer, older: a.older,
          why: why === 'ok' ? verdict(a, list.length) : why,
          pinned: f.pinned,
          health: h && (h.status !== 'ok' || h.consecutive > 0)
            ? { status: h.status, consecutive: h.consecutive, lastFailAt: h.last_fail_at, lastOkAt: h.last_ok_at }
            : null,
        });
      } finally { st.asking.delete(f.source); }
    };
    const also = (source: string, name: string, why: Refusal) => plan.candidates.push({
      source, name, sourceSeriesId: '', title: '',
      count: 0, first: null, last: null, coverage: 0, matched: 0,
      fillable: [], newer: [], older: [], why, pinned: false,
    });

    // The series' own source first (no cross-source guessing at all -- it is where the series already comes
    // from), listed straight away, then one best match per other reachable source.
    if (s.source_id && s.source_series_id && allowed.has(s.source_id)) {
      const own = getSource(s.source_id);
      if (own) {
        const f = { source: own.id, name: own.name, sourceId: s.source_series_id, title: s.title, pinned: true };
        found.push(f);
        listings.push(assessOne(f));
      }
    }
    // Numbered by posting order: no other source's numbers line up with the series', so none is searched. The
    // sources it follows are named with the reason, so the dialog says why they offer nothing.
    // Reintroduce by searching anyway: "followers are not merged under posting order" in numbering.int.test.ts
    // finds no line for the follower ("the follower is named, with the reason").
    if (posting) {
      for (const id of o.following ?? []) {
        if (id !== s.source_id) also(id, getSource(id)?.name ?? id, 'posting_order');
      }
      await Promise.all(listings);
      st.refusal = st.head.gaps.length || plan.candidates.some((c) => c.newer.length || c.older.length) ? null
        : { code: 'no_gaps', message: 'Nothing is missing between the chapters you already have.' };
      return;
    }
    // Sources that were asked and did not answer (`unreachable`), and sources never asked because enough
    // already had the title (`not_tried`). Both are shown; neither is "does not have it", and the old scan
    // called all of them `unreachable`.
    // The series' language orders them, its own first, and a source in another language is never asked (v0.52.0,
    // #123): Find missing chapters offers only sources the series may follow, and a person wanting the series in
    // that language adds it as an edition. Reintroduce by dropping `fits`: "the fill scan never asks a source in
    // another language" in languageGuard.int.test.ts finds it asked.
    const lang = await seriesLanguage(seriesId);
    const fits = await followGuard(seriesId);
    const order = scanOrder(
      findOrder().filter((id) => allowed.has(id) && fits(id)).map((id) => getSource(id)).filter((x): x is NonNullable<typeof x> => !!x),
      { id: s.source_id ?? '', lang: lang.lang },
    ).filter((id) => !found.some((f) => f.source === id && f.pinned));
    // A slot is held before the search starts, so the timeout measures the search and not the queue. The
    // queue is FIFO, so relevance order is the order sources actually get asked in.
    let inFlight = 0;
    const queue: Array<() => void> = [];
    const slot = async () => { if (inFlight >= SCAN_CONCURRENCY) await new Promise<void>((r) => queue.push(r)); inFlight++; };
    const free = () => { inFlight--; queue.shift()?.(); };
    const enough = () => found.filter((f) => !f.pinned).length >= SCAN_ENOUGH;
    st.waiting = order.length;
    await Promise.all(order.map(async (id) => {
      await slot();
      st.waiting--;
      try {
        const src = getSource(id);
        if (!src || await isDisabled(id).catch(() => false)) return;
        if (enough()) { also(src.id, src.name, 'not_tried'); return; }
        st.asking.set(src.id, { source: src.id, name: src.name });
        let failed = false;
        try {
          for (const { term, exact } of terms) {
            try {
              const results = await withTimeout(src.search(term), budgetFor(src, SCAN_SEARCH_MS));
              const hit = exact ? exactHit(results, term) : pickBest(results, term);
              if (hit?.sourceId) {
                const f = { source: src.id, name: src.name, sourceId: hit.sourceId, title: hit.title, coverUrl: hit.coverUrl, pinned: false };
                found.push(f);
                listings.push(assessOne(f));
                return;
              }
            } catch {
              // One source failing is not the scan failing -- but it must not be silent. Nor is that source asked
              // under the next name (v0.49.1): the site, the solver or the extension that failed one search is down
              // for all of them, and every further name would cost it another whole search budget. sourceHunt.ts
              // searchByNames stops the same way. Reintroduce by carrying on: "the fill scan asks a source that
              // failed a search nothing more" in altTitles.int.test.ts finds it asked under the other name too.
              failed = true;
              break;
            }
          }
        } finally {
          // Unless its chapter list has already taken over the entry.
          if (!found.some((f) => f.source === src.id)) st.asking.delete(src.id);
        }
        if (failed) also(src.id, src.name, 'unreachable');
      } finally { free(); }
    }));
    await Promise.all(listings);

    st.refusal = st.head.gaps.length || plan.candidates.some((c) => c.newer.length || c.older.length) ? null
      : { code: 'no_gaps', message: 'Nothing is missing between the chapters you already have.' };
  }

  /** Fetch the chapters a person picked, from the source they picked, and nothing else. */
  app.post('/api/sources/fill', async (req, reply) => {
    const { planId, source, sourceSeriesId, numbers } = (req.body ?? {}) as
      { planId?: string; source?: string; sourceSeriesId?: string; numbers?: number[] };
    if (!planId || !source || !sourceSeriesId || !Array.isArray(numbers)) {
      return reply.code(400).send({ error: 'bad_request' });
    }
    const plan = getPlan(planId);
    if (!plan) return reply.code(409).send({ error: 'plan_stale', message: 'That list has moved on. Scan again.' });
    if (!(await seriesVisible(plan.seriesId,vc(req)))) return reply.code(404).send({error:'not_found'});

    const auth = authorise(plan, source, sourceSeriesId, numbers.map(Number), FILL_MAX_CHAPTERS);
    if (!auth.ok) return reply.code(400).send({ error: auth.error, message: auth.message });

    const maxAgeRating = vc(req).maxAgeRating;
    const src = getSource(source);
    if (!src) return reply.code(400).send({ error: 'bad_request' });
    if (!sourceAllowedFor(src, maxAgeRating)) return denySource(reply);
    if (await isDisabled(source).catch(() => false)) return reply.code(409).send({ error: 'disabled' });
    if (await blockedNow(source).catch(() => false)) return reply.code(429).send({ error: 'blocked' });

    const s = await one<any>(
      `SELECT id, title, folder, summary, author, genres, web, status, source_id, numbering, numbering_pending, renumber_plan
         FROM lib_series WHERE id = $1`, [plan.seriesId]);
    if (!s) return reply.code(404).send({ error: 'not_found' });

    if (jobBusy(s.folder)) return reply.code(409).send({ error: 'busy' });
    const renumbering = renumberRefusal(s, source);
    if (renumbering) return reply.code(409).send(renumbering);

    const picked = auth.chapters;
    const claim = claimDownloadJob(s.folder, plan.seriesId);
    if (!claim) return reply.code(409).send({ error: 'busy' });
    try {
      await logAudit('series.fill', {
        userId: userIdOf(req),
        detail: { seriesId: plan.seriesId, title: s.title, source, sourceSeriesId, numbers: picked.map((c) => c.number) },
        req,
      });
      // Every copy stamped with the source the person picked: the shared loop routes each chapter by its own.
      const { total } = startDownloadJob({
        origin: 'fill',
        folder: s.folder, title: s.title, seriesId: plan.seriesId,
        chapters: picked.map((c) => ({ ...c, source })),
        meta: { series: s.title, summary: s.summary, author: s.author, genres: s.genres, url: s.web, status: s.status },
        allowed: (id) => {
          const candidate = getSource(id);
          return !!candidate && sourceAllowedFor(candidate, maxAgeRating);
        },
        sourceAllowedNow: async (candidate) => candidate.source === source
          && picked.some((chapter) => chapter.sourceId === candidate.sourceId && chapter.number === candidate.number),
        by: userIdOf(req),
      }, claim);
      return { ok: true, started: true, folder: s.folder, total };
    } finally {
      releaseDownloadJobClaim(claim);
    }
  });

  /** Why a Fetch leaves out a number it was asked for (`skipped[].reason`), short of the body's own reasons. */
  type FetchSkip = 'not_listed' | 'blocked_group' | 'other_language' | 'already_here' | 'source_unavailable' | 'cooldown';

  /**
   * POST /api/sources/fetch's rules, read once for one series and the numbers one request names: their listing rows,
   * the sources the series follows, which of the numbers a live chapter holds, and each source's state, asked once per
   * source -- and `plain`, the copy a Fetch of a number takes when no copy is picked, or why there is none ('denied':
   * the copy's source is outside the viewer's age cap, which refuses the whole request). The restore of a deleted
   * chapter (POST /api/books/:id/refetch, #437) asks `plain` of its one number, so it takes what a Fetch takes.
   */
  const fetchRules = async (seriesId: string, s: { source_id?: string | null; numbering?: string | null }, numbers: number[], maxAgeRating: ViewCtx['maxAgeRating']) => {
    const listed = new Map((await q<{ number: number; title: string | null; source_id: string; status: string; chosen: SourceChapter; copies: ListingCopy[] }>(
      'SELECT number, title, source_id, status, chosen, copies FROM series_listing WHERE series_id = $1 AND number = ANY($2::real[])',
      [seriesId, numbers],
    )).map((r) => [Number(r.number), r]));
    // A listing row's source_id is trusted only while the series still follows that source (the primary,
    // or a series_sources row): an unfollow drops the rows it carried, but a stale row must never authorise
    // a download from a source the admin removed. Same check as the admin's refetch.
    // Reintroduce by dropping the `followed` check in stateOf: "a stale listing row never authorises a
    // source the series does not follow" in chapterActions.int.test.ts starts a download from it.
    const followed = new Set([
      ...(s.source_id ? [s.source_id as string] : []),
      ...(await q<{ source_id: string }>('SELECT source_id FROM series_sources WHERE series_id = $1', [seriesId]).catch(() => [])).map((r) => r.source_id),
    ]);
    // A live row, not a tombstone: a chapter the cleanup let go is fetchable again, and "already here"
    // would send the person to a row with no pages behind it. Since #437 the series page sends a deleted chapter's
    // number and picks this way, and the copy lands on the tombstone's own row. Reintroduce by dropping
    // `b.pruned_at IS NULL`: "a deleted chapter comes back from the source the series follows now" in
    // chapterActions.int.test.ts reads 409 `already_here` for the Fetch and the pick.
    // Override-aware under posting order, as the sweep's have-set is (lib/updater.ts): a book the renumber could
    // not rename holds its posting number in book_overrides, and its raw number is some other post's now.
    // A number inside a live range file is here too (lib/chapterRanges.ts): the range rows come along whatever they
    // start at, and heldBy asks each of them. Reintroduce the exact number: "a fetch of a number a range file holds is
    // already here" in chapterRanges.int.test.ts starts a download of 3.
    const here = heldBy(await q<{ number: number; end: number | null }>(
      s.numbering === 'posting_order'
        ? `SELECT COALESCE(ov.number, b.number) AS number, ${rangeEnd('b', 'ov')} AS end
             FROM lib_books b LEFT JOIN book_overrides ov ON ov.book_id = b.id
            WHERE b.series_id = $1 AND (COALESCE(ov.number, b.number) = ANY($2::real[]) OR ${rangeEnd('b', 'ov')} IS NOT NULL)
              AND b.pruned_at IS NULL`
        : `SELECT b.number, ${rawRangeEnd('b')} AS end FROM lib_books b
            WHERE b.series_id = $1 AND (b.number = ANY($2::real[]) OR ${isRange('b')}) AND b.pruned_at IS NULL`,
      [seriesId, numbers],
    ));
    // Numbers held only by a chapter deleted on purpose (lib/chapterCleanup.ts heldBooks): the finishing sweep counts them
    // as held and never fetches them back, so a cooldown on one is "try again later", never "will download on its own".
    // Reintroduce by dropping it: "a deleted chapter caught in a cooldown is never promised" in fetchRotation.int.test.ts
    // reads `later`.
    const deliberate = new Set((await q<{ number: number }>(
      `SELECT ${s.numbering === 'posting_order' ? 'COALESCE(ov.number, b.number)' : 'b.number'} AS number
         FROM lib_books b LEFT JOIN book_overrides ov ON ov.book_id = b.id
        WHERE b.series_id = $1 AND ${s.numbering === 'posting_order' ? 'COALESCE(ov.number, b.number)' : 'b.number'} = ANY($2::real[])
          AND b.pruned_at IS NOT NULL AND ${heldBooks('b')}`,
      [seriesId, numbers],
    ).catch(() => [])).map((r) => Number(r.number)).filter((n) => !here.has(n)));
    // Health is per source, asked once per source rather than once per number.
    const sourceState = new Map<string, 'ok' | 'source_unavailable' | 'cooldown' | 'denied'>();
    // The series' language rules (v0.62.0), read once and only when a blocked number needs explaining.
    let languageRules: Promise<LanguageRules> | null = null;
    const languageOf = () => (languageRules ??= languageRulesFor(seriesId, [...followed]).catch((): LanguageRules => ({})));
    const stateOf = async (sid: string) => {
      let st = sourceState.get(sid);
      if (st) return st;
      const src = getSource(sid);
      if (!followed.has(sid) || !src || await isDisabled(sid).catch(() => false)) st = 'source_unavailable';
      else if (!sourceAllowedFor(src, maxAgeRating)) st = 'denied';
      else if (await blockedNow(sid).catch(() => null)) st = 'cooldown';
      else st = 'ok';
      sourceState.set(sid, st);
      return st;
    };
    const plain = async (n: number): Promise<SourceChapter | FetchSkip | 'denied'> => {
      const row = listed.get(n);
      if (!row) return 'not_listed';
      if (row.status === 'blocked') {
        // v0.62.0: a number whose every copy is in another language than the series' is left out by the language
        // rule (lib/copyLanguage.ts), and unblocking a group would not bring it back: say which it is.
        const language = (await languageOf()).inLanguage;
        return language && row.copies.length > 0 && row.copies.every((c) => !language(c)) ? 'other_language' : 'blocked_group';
      }
      if (here.has(n)) return 'already_here';
      const st = await stateOf(row.source_id);
      if (st === 'cooldown') {
        // v0.79.0: the copy the rules chose is on a source in a cooldown. Another followed source's copy of the same
        // number, as the sweep's fallback would take it (the blocklist and the series' language as they stand), is
        // fetched instead. It worked only by accident before -- the route's listing refresh rewrote the listing from the
        // source that answered -- and stopped working once a cooling source's rows are kept (lib/updater.ts). With none, a
        // Fetch leaves the number to the finishing sweep (`later`, lib/finishDownloads.ts), which comes back when the
        // source can answer. Reintroduce by skipping it as `cooldown`: "a Fetch while the main cools takes the
        // follower's copy" in fetchRotation.int.test.ts reads 409.
        for (const c of await automaticCopiesFor(seriesId, row.copies ?? [])) {
          if (c.source !== row.source_id && (await stateOf(c.source)) === 'ok') return copyToChapter(c, { number: n, title: row.title });
        }
      }
      if (st !== 'ok') return st;
      return { ...row.chosen, source: row.source_id };
    };
    return { listed, followed, here, deliberate, stateOf, plain };
  };

  /** What a Fetch that took nothing says, by the first reason a number was left out. */
  const fetchSkipMessage = (reason: string | undefined): string => (
    reason === 'not_listed' ? 'Not in the last listing -- run Check for new chapters first.'
    : reason === 'blocked_group' ? 'Only blocked groups released that chapter. Unblock the group and check again.'
    : reason === 'other_language' ? 'That chapter is only in another language than the series. Pick a copy under Versions to fetch it anyway.'
    : reason === 'already_here' ? 'That chapter is already here.'
    : reason === 'cooldown' ? 'That source is in a cooldown. Try again later.'
    : reason === 'later' ? 'That source is in a cooldown. These chapters will download on their own when it is ready.'
    : reason === 'hidden' ? 'That chapter is hidden from this series. Restore it under More to fetch it.'
    : 'That source is not available right now.');

  /** A Fetch refused because something is writing into the series' folder: which, as far as the person can act on it. */
  const busyMessage = (folder: string): string => (archiveBusy(folder)
    ? 'The slow archive is fetching a chapter of this series right now. Try again in a minute.'
    : 'A download for that series is already running.');

  /**
   * Put back one chapter that Uchiyomi deliberately deleted.
   *
   * The book id is the capability boundary: it resolves through this viewer's normal series visibility, and the
   * server derives everything else -- the number, the copy, the target -- from the tombstone and the listing. No
   * source id, chapter id, number or path supplied by a client is ever accepted. Only a canonical file previously
   * written under DL_ROOT can land on the same row and retain everybody's reading progress.
   *
   * The copy is the one a Fetch of the number takes (#437): POST /api/sources/fetch's rules (fetchRules), after the
   * same listing refresh, from a source the series follows NOW, and not pinned, so a copy that fails is taken from
   * another followed source as any Fetch's is. The copy stamped on the tombstone is asked only when no followed source
   * lists the number. Then it is its own capability even when its source is no longer followed, pinned so a blocklist
   * may be overridden by this explicit act but fallback can never replace it with an arbitrary copy. It used to be
   * the only copy ever asked, so a chapter deleted after its series moved to another source could not come back from
   * that one: while the old source was unloaded, switched off or cooling, the answer was a bare 409, which the series
   * page read as "Could not start." Reintroduce by going straight to the stamp: "a deleted chapter comes back from the
   * source the series follows now" in chapterActions.int.test.ts asks the old source for its copy.
   *
   * Every refusal says why and what to do in words (`message`; `messageSaid` too where the sentence is this route's
   * own), and a `not_refetchable` one which rule refused (`reason`). Reintroduce a bare one: "a deleted chapter nothing
   * can serve says so" in chapterActions.int.test.ts finds no message.
   */
  app.post('/api/books/:id/refetch', async (req, reply) => {
    const parsed = z.object({ id: z.string().min(1).max(64) }).safeParse(req.params);
    if (!parsed.success) return reply.code(404).send({ error: 'not_found' });

    const p = new Params();
    const rows = await q<{
      id: string; series_id: string; root: string | null; file: string; number: number; number_end: number | null;
      title: string | null; chapter_name: string | null; pruned_at: Date | null; pruned_reason: string | null;
      source_id: string | null; source_chapter_id: string | null; series_source_id: string | null;
      series_title: string; folder: string; summary: string | null; author: string | null; genres: string[];
      web: string | null; status: string | null; numbering: string | null; numbering_pending: string | null;
      renumber_plan: unknown;
    }>(
      `SELECT b.id, b.series_id, b.root, b.file, b.number, b.number_end, b.title, b.chapter_name,
              b.pruned_at, b.pruned_reason, b.source_id, b.source_chapter_id,
              s.source_id AS series_source_id, s.title AS series_title, s.folder, s.summary, s.author,
              s.genres, s.web, s.status, s.numbering, s.numbering_pending, s.renumber_plan
         FROM lib_books b
         JOIN lib_series s ON s.id = b.series_id
        WHERE b.id = ${p.add(parsed.data.id)} AND ${visible('s', vc(req), p)}`,
      p.values,
    ).catch(() => []);
    const row = rows[0];
    // Deliberately indistinguishable from an unknown id for a row outside this account's libraries or age
    // boundary. The query also hides removed/merged series through visible().
    if (!row) return reply.code(404).send({ error: 'not_found' });

    /** Refused by a rule: which one, and why in words -- this route's own sentence with its code, or a Fetch's. */
    const refuse = (reason: string, why: Part | string, more: Record<string, unknown> = {}) => reply.code(409).send({
      error: 'not_refetchable', reason,
      ...(typeof why === 'string' ? { message: why } : { message: why.text, messageSaid: saidOf(why) }),
      ...more,
    });

    const n = Number(row.number);
    // A chapter that has its file, or one whose file went missing rather than being deleted on purpose (Verify, Rescan):
    // the sweep fetches the second back by itself, and neither is this route's to put back.
    if (!deliberatelyDeleted({ pruned: row.pruned_at != null, prunedReason: row.pruned_reason })) {
      return row.pruned_at == null ? refuse('already_here', fetchSkipMessage('already_here')) : refuse('not_deleted', say('restore.notDeleted'));
    }
    const safePath = row.root === DL_ROOT ? await realContainedPath(DL_ROOT, row.file) : null;
    const canonical = !!safePath
      && row.root === DL_ROOT
      && Number.isFinite(n)
      && row.number_end == null
      && isOwnChapterFile(row.file, row.folder, n);
    if (!canonical) return refuse('not_in_place', say('restore.notInPlace'));
    if (jobBusy(row.folder)) return reply.code(409).send({ error: 'busy', message: busyMessage(row.folder) });
    // The series' own numbering and main source. ⚠️ Never `row` itself: its source_id is the tombstone's stamp, which
    // read as the series' main would count the stamp's source as followed.
    const seriesRow = { numbering: row.numbering, numbering_pending: row.numbering_pending, renumber_plan: row.renumber_plan, source_id: row.series_source_id };
    const renumbering = renumberRefusal(seriesRow);
    if (renumbering) return refuse(renumbering.error, renumbering.message);
    // The listing is refreshed first and the renumber asked again after it, exactly as POST /api/sources/fetch does
    // (its comments say why): what comes back is the copy the release rules choose now.
    await withTimeout(updateSeries(row.series_id, 0), REFRESH_BUDGET_MS).catch(() => {});
    const series = await one<{ numbering: string | null; numbering_pending: string | null; renumber_plan: unknown; source_id: string | null }>(
      'SELECT numbering, numbering_pending, renumber_plan, source_id FROM lib_series WHERE id = $1', [row.series_id]).catch(() => null) ?? seriesRow;
    const heldNow = renumberRefusal(series);
    if (heldNow) return refuse(heldNow.error, heldNow.message);
    if ((await hiddenNumbersOf(row.series_id)).has(numKey(n))) return refuse('hidden', fetchSkipMessage('hidden'));

    const maxAgeRating = vc(req).maxAgeRating;
    const rules = await fetchRules(row.series_id, series, [n], maxAgeRating);
    const listedRow = rules.listed.get(n);
    let chapter: SourceChapter & { pinned?: boolean };
    if (listedRow && rules.followed.has(listedRow.source_id)) {
      const got = await rules.plain(n);
      if (got === 'denied') return denySource(reply);
      if (typeof got === 'string') return refuse(got, fetchSkipMessage(got));
      // Under the tombstone's own spelling of its number, so the file lands at its canonical path and on its row:
      // a source may spell 84.3 as 84.29999999999998 (lib/chapterRanges.ts heldBy), and the downloader names the file
      // after the number it is given.
      chapter = { ...got, number: n };
    } else {
      // No source the series follows lists the number: the copy stamped on the tombstone, while it can still be asked.
      const nothing = () => refuse('not_listed', say('restore.notListed', { number: n }));
      if (!row.source_id || !row.source_chapter_id) return nothing();
      const src = getSource(row.source_id);
      // An age-capped account gets the same non-disclosing answer as for any other inaccessible row.
      if (src && !sourceAllowedFor(src, maxAgeRating)) return reply.code(404).send({ error: 'not_found' });
      if (!src || await isDisabled(row.source_id).catch(() => true)) return nothing();
      if (await blockedNow(row.source_id).catch(() => true)) return refuse('cooldown', fetchSkipMessage('cooldown'));
      // A series numbered by posting order takes no other source's numbers (renumberRefusal).
      const posting = renumberRefusal(series, row.source_id);
      if (posting) return refuse(posting.error, posting.message);
      chapter = { source: row.source_id, sourceId: row.source_chapter_id, number: n, title: row.chapter_name ?? row.title ?? undefined, pinned: true };
    }
    const writable = await allWritable([DL_ROOT]);
    if (!writable.ok) return refuse('not_writable', writable.reason, { fix: writable.fix });

    const claim = claimDownloadJob(row.folder, row.series_id);
    if (!claim) return reply.code(409).send({ error: 'busy', message: busyMessage(row.folder) });
    const restoreUserId = userIdOf(req);
    const restoreRole = roleOf(req);
    try {
      // Several source/policy and writability reads happened after the first realpath check. Revalidate after owning
      // the folder and immediately before publishing the writer, so a symlink swap is a synchronous contract refusal
      // instead of an asynchronous failed download card.
      if (await realContainedPath(DL_ROOT, row.file) !== safePath) return refuse('not_in_place', say('restore.notInPlace'));
      await q('DELETE FROM chapter_failures WHERE series_id = $1 AND number = $2::real', [row.series_id, n]).catch(() => {});
      await logAudit('book.refetch', {
        userId: userIdOf(req),
        detail: { bookId: row.id, seriesId: row.series_id, source: chapter.source, sourceId: chapter.sourceId, number: n, ...(chapter.pinned ? { stamped: true } : {}) },
        req,
      });
      const { total } = startDownloadJob({
        origin: 'refetch',
        folder: row.folder,
        title: row.series_title,
        seriesId: row.series_id,
        chapters: [chapter],
        meta: { series: row.series_title, summary: row.summary ?? undefined, author: row.author ?? undefined,
          genres: row.genres, url: row.web ?? undefined, status: row.status ?? undefined },
        // The copies a listed chapter may fall back to stay inside this member's age boundary, as a Fetch's do. Redundant
        // for the stamped copy, which is pinned, and intentional: if the downloader ever grows another recovery path it
        // still cannot cross that boundary.
        allowed: (id) => {
          const candidate = getSource(id);
          return !!candidate && sourceAllowedFor(candidate, maxAgeRating);
        },
        // A copy from the listing is any Fetch's: its source must still be followed when the job reaches it, which is
        // the job's own check when this one is absent. The stamped copy is its own source capability even when that
        // old source is no longer followed. Re-read the exact book identity, visibility and canonical target inside
        // the source gate; changing any of them while the detached job waits refuses the request without fallback.
        ...(chapter.pinned ? { sourceAllowedNow: async (candidate: SourceChapter) => {
          if (candidate.source !== row.source_id || candidate.sourceId !== row.source_chapter_id || candidate.number !== n) return false;
          const currentCtx = await viewCtxFor(restoreUserId, restoreRole).catch(() => null);
          if (!currentCtx) return false;
          const nowParams = new Params();
          const current = (await q<{
            id: string; series_id: string; root: string | null; file: string; number: number; number_end: number | null;
            pruned_at: Date | null; pruned_reason: string | null; source_id: string | null; source_chapter_id: string | null;
            folder: string;
          }>(
            `SELECT b.id, b.series_id, b.root, b.file, b.number, b.number_end, b.pruned_at, b.pruned_reason,
                    b.source_id, b.source_chapter_id, s.folder
               FROM lib_books b JOIN lib_series s ON s.id = b.series_id
              WHERE b.id = ${nowParams.add(row.id)} AND ${visible('s', currentCtx, nowParams)}`,
            nowParams.values,
          ).catch(() => []))[0];
          if (!current || current.series_id !== row.series_id || current.root !== DL_ROOT
              || Number(current.number) !== n || current.number_end != null
              || current.source_id !== row.source_id || current.source_chapter_id !== row.source_chapter_id
              || !isOwnChapterFile(current.file, current.folder, n)
              || !deliberatelyDeleted({ pruned: current.pruned_at != null, prunedReason: current.pruned_reason })) return false;
          const currentPath = await realContainedPath(DL_ROOT, current.file);
          const currentSource = getSource(current.source_id!);
          return !!currentPath && currentPath === safePath && !!currentSource
            && sourceAllowedFor(currentSource, currentCtx.maxAgeRating);
        } } : {}),
        by: restoreUserId,
      }, claim);
      return { ok: true, started: true, folder: row.folder, total };
    } finally {
      releaseDownloadJobClaim(claim);
    }
  });

  /**
   * Fetch chapters the sources list but this server lacks -- the ghost rows on the series page.
   *
   * The last listing (lib/seriesListing.ts) IS the authorisation: a client names chapter NUMBERS, and only
   * a number the sources listed at the last check has a row to fetch from. The same footing as the fill
   * plan, for the same reason: no chapter URL crosses the wire, and a number nobody listed cannot be asked
   * for from anywhere. What is fetched is the copy the release rules chose at that check.
   *
   * Patience is ignored by construction: the chosen copy of a held number is the best copy on offer, and
   * a person clicking Fetch on a "waiting for group B" row is saying they will take it. The BLOCKLIST is
   * never ignored for a NUMBER: a number only blocked groups released has no chosen copy at all
   * (`blocked_group`), and the way to fetch it is to unblock the group and check again. A manual fetch also
   * resets the retry cap -- the ledger row goes, and a failure re-creates it at one attempt -- because "try
   * it again on purpose" is exactly what the cap was designed to leave room for.
   *
   * A PICK names one specific copy -- `{ number, source, sourceId }` out of the versions list -- and is
   * authorised by finding exactly that copy among the number's stored `copies` (`not_listed` otherwise):
   * still no chapter URL crosses the wire, and still only what a source has been seen to list can be asked
   * for. A pick ignores the group rules INCLUDING the blocklist. The blocklist governs what the sweep takes
   * on its own; the versions list labels a copy "blocked" and a person who taps Fetch on it anyway has made
   * an explicit choice of that one copy, which is a different act from asking for "the number". What a pick
   * never overrides is `already_here`: a live row for the number means the action is "fetch again", the
   * admin's, and a member must not be able to replace a file by naming another copy of it.
   */
  app.post('/api/sources/fetch', async (req, reply) => {
    // Bounded, not merely finite: the numbers are cast to `real[]` below, and a value past float4 range
    // (1e308 passes `finite()`) made Postgres throw 22003 -- a 500 carrying the driver's message, logged
    // as a server error, for what is a client mistake. No chapter is numbered negative or past a million.
    // Reintroduce by dropping `.min(0).max(1e6)`: "a chapter number outside float range is a bad request,
    // not a server error" in chapterActions.int.test.ts reads 500.
    const chapterNumber = z.number().finite().min(0).max(1e6);
    const b = z.object({
      seriesId: z.string().min(1).max(64),
      numbers: z.array(chapterNumber).max(FILL_MAX_CHAPTERS).optional(),
      picks: z.array(z.object({
        number: chapterNumber,
        source: z.string().min(1).max(200),
        sourceId: z.string().min(1).max(200),
      })).max(FILL_MAX_CHAPTERS).optional(),
      /**
       * `numbers` name WHOLE chapters (v0.48.3): every listed chapter whose number floors to one of them -- 12
       * takes 12 and 12.5. What the Find missing dialog sends, because the fill scan compares sources by whole
       * numbers (lib/fill.ts assess): its "newer than yours" list says 50 for a source that lists 50.5, and an
       * exact match would find nothing to fetch.
       */
      floored: z.boolean().optional(),
    })
      // One cap over both lists: the job is one job whichever way its chapters were named, and 300 numbers
      // plus 300 picks would be a 600-chapter job through a route documented as 300.
      // Reintroduce by dropping this refine: "picks and numbers together stay under the cap" in
      // chapterActions.int.test.ts reads 200.
      .refine((v) => (v.numbers?.length ?? 0) + (v.picks?.length ?? 0) >= 1, { message: 'nothing named' })
      .refine((v) => (v.numbers?.length ?? 0) + (v.picks?.length ?? 0) <= FILL_MAX_CHAPTERS, { message: 'too many' })
      .safeParse(req.body);
    if (!b.success) return reply.code(400).send({ error: 'bad_request' });
    const { seriesId } = b.data;
    const maxAgeRating = vc(req).maxAgeRating;
    // First pick per number wins, and a number with a pick leaves `numbers`: the explicit choice is the
    // more specific ask, and fetching the number's chosen copy beside it would land two files on one path.
    // A second pick for the same number is reported, not dropped: the web client never sends two, but a
    // scripted caller that does would otherwise see one copy fetched and hear nothing about the other.
    // Reintroduce by dropping the `else` branch: "a second pick for the same number is skipped as a
    // duplicate" in chapterActions.int.test.ts finds `skipped` empty.
    const skipped: Array<{ number: number; reason: string; source?: string; sourceId?: string }> = [];
    const pickOf = new Map<number, { number: number; source: string; sourceId: string }>();
    for (const pk of b.data.picks ?? []) {
      if (!pickOf.has(pk.number)) pickOf.set(pk.number, pk);
      else skipped.push({ number: pk.number, reason: 'duplicate', source: pk.source, sourceId: pk.sourceId });
    }
    let plain = [...new Set(b.data.numbers ?? [])].filter((n) => !pickOf.has(n)).sort((x, y) => x - y);
    let numbers = [...new Set([...plain, ...pickOf.keys()])].sort((x, y) => x - y);

    // Visible to THIS viewer, as the fill scan requires: a capped member must not be able to write into a
    // series they are walled off from, or learn which of its numbers are listed. Fails closed. visible(), not
    // browsable(), for the fill scan's reason: a fetch on a series someone opened is not a listing.
    const p = new Params();
    const rows = await q<any>(
      `SELECT s.id, s.title, s.folder, s.summary, s.author, s.genres, s.web, s.status, s.source_id,
              s.numbering, s.numbering_pending, s.renumber_plan, s.auto_update, s.owed_numbers
         FROM lib_series s WHERE s.id = ${p.add(seriesId)} AND ${visible('s', vc(req), p)}`, p.values,
    ).then((r) => r, () => null);
    if (rows === null) return reply.code(503).send({ error: 'unavailable' });
    const s = rows[0];
    if (!s) return reply.code(404).send({ error: 'not_found' });
    if (jobBusy(s.folder)) return reply.code(409).send({ error: 'busy', message: busyMessage(s.folder) });
    const renumbering = renumberRefusal(s);
    if (renumbering) return reply.code(409).send(renumbering);

    // The listing is refreshed first, so what is fetched is the copy the release rules choose NOW rather
    // than the one the last sweep chose: a preferences save never touches series_listing, and a person who
    // has just ranked a group expects the next Fetch to honour it. maxNew 0 lists and persists and breaks
    // before any download; a source that does not answer leaves the previous listing standing (stale beats
    // empty, lib/updater.ts), and the not_listed / source_unavailable paths below handle that. Best effort:
    // the refresh must never be the thing that stops a fetch, and it runs only after the viewer's gate, so
    // a walled-off member cannot make this server ask a source about a series they cannot see.
    // Reintroduce by dropping this call: "fetch again takes the copy the rules choose now, not the one the
    // last check chose" in chapterActions.int.test.ts downloads the old group's copy.
    // ⚠️ Bounded on its own, not by the source's listing budget: a Cloudflare-fronted source may take 90 s
    // to answer (SOLVER_BUDGET_MS), and a Fetch button that holds the request that long meets the reverse
    // proxy's timeout first while the job starts anyway. Ten seconds covers every direct source; past that
    // the stale listing serves and the refresh finishes in the background for the next click.
    await withTimeout(updateSeries(seriesId, 0), REFRESH_BUDGET_MS).catch(() => {});
    // Asked again after the refresh: it is where the detector first marks a series whose source gives many posts one
    // number (#116), and the first Fetch after an upgrade -- before any sweep -- went on from the raw listing into a
    // series that was held from that moment. Reintroduce by checking only before the refresh: "the refresh that
    // holds a series holds its fetch" in numbering.int.test.ts starts a job.
    const settled = await one<{ numbering: string | null; numbering_pending: string | null; renumber_plan: unknown; source_id: string | null }>(
      'SELECT numbering, numbering_pending, renumber_plan, source_id FROM lib_series WHERE id = $1', [seriesId]).catch(() => null);
    const heldNow = settled ? renumberRefusal(settled) : null;
    if (heldNow) return reply.code(409).send(heldNow);
    if (b.data.floored && plain.length) {
      // Whole numbers become every listed chapter they cover. A whole number nothing lists stays in the list,
      // so it is reported `not_listed` like any other; the cap holds over what it expanded to.
      const wholes = plain.map((n) => Math.floor(n));
      const expanded = (await q<{ number: number }>(
        // `number` as stored (real), not cast to float8: 12.1 read back through float8 is 12.100000381..., which
        // then matches no listing row keyed by the real's own spelling. Never a notice chapter the admin hides
        // (lib/noticeChapters.ts): 12 is the chapters a person can see under 12, and the sweep does not fetch that
        // one either. Reintroduce by dropping the clause: "a whole number leaves a hidden notice behind" in
        // fetchWhole.int.test.ts downloads 30.5.
        `SELECT DISTINCT l.number FROM series_listing l
          WHERE l.series_id = $1 AND floor(l.number) = ANY($2::float8[]) AND NOT ${noticeListed('l')}`,
        [seriesId, wholes],
      )).map((r) => Number(r.number));
      const covered = new Set(expanded.map((n) => Math.floor(n)));
      plain = [...new Set([...expanded, ...wholes.filter((w) => !covered.has(w))])].filter((n) => !pickOf.has(n)).sort((x, y) => x - y);
      // Past the cap (a whole number can cover several listed chapters), the highest are left for another press,
      // and said so: a number dropped silently is a chapter somebody picked and never got.
      if (plain.length + pickOf.size > FILL_MAX_CHAPTERS) {
        for (const n of plain.slice(FILL_MAX_CHAPTERS - pickOf.size)) skipped.push({ number: n, reason: 'over_cap' });
        plain = plain.slice(0, FILL_MAX_CHAPTERS - pickOf.size);
      }
      numbers = [...new Set([...plain, ...pickOf.keys()])].sort((x, y) => x - y);
    }
    // The listing rows, the followed sources, what is here and each source's state: fetchRules, which the restore of a
    // deleted chapter asks too.
    const rules = await fetchRules(seriesId, s, numbers, maxAgeRating);
    const chapters: Array<SourceChapter & { pinned?: boolean }> = [];
    // "Finish downloads on their own" (lib/finishDownloads.ts): a number no source can serve now is handed to it.
    const finishOn = await finishDownloadsOn().catch(() => false);
    let handOff = false;
    // A number an admin hid from the series (#240, lib/hiddenChapters.ts) is fetched by nobody, a pick included: said so
    // rather than started and skipped by the download (lib/chapterFallback.ts), which is what a page from before the
    // hide would otherwise get. Reintroduce by dropping it: "a fetch of a hidden number is skipped as hidden" in
    // hiddenChapters.int.test.ts starts a job.
    const hiddenNums = await hiddenNumbersOf(seriesId);
    for (const n of numbers) {
      const row = rules.listed.get(n);
      const pick = pickOf.get(n);
      if (hiddenNums.has(numKey(n))) {
        skipped.push({ number: n, reason: 'hidden', ...(pick ? { source: pick.source, sourceId: pick.sourceId } : {}) });
        continue;
      }
      if (pick) {
        // A pick is authorised by the stored copy it names, and by nothing else: the row's status (the
        // group rules' verdict on the NUMBER, blocklist included) is deliberately not consulted -- see the
        // route comment. Same source gate as a plain fetch: the copy's source must still be followed,
        // loaded, enabled, and out of cooldown.
        // Reintroduce by adding `if (row.status === 'blocked') { skipped.push(...blocked_group); continue; }`
        // ahead of this lookup: "a pick fetches that copy and no other, blocklist or not" in
        // chapterActions.int.test.ts reads 409.
        const copy = row?.copies?.find((c) => c.source === pick.source && c.sourceId === pick.sourceId);
        if (!row || !copy) { skipped.push({ number: n, reason: 'not_listed', source: pick.source, sourceId: pick.sourceId }); continue; }
        if (rules.here.has(n)) { skipped.push({ number: n, reason: 'already_here', source: pick.source, sourceId: pick.sourceId }); continue; }
        const st = await rules.stateOf(copy.source);
        if (st === 'denied') return denySource(reply);
        if (st !== 'ok') { skipped.push({ number: n, reason: st, source: pick.source, sourceId: pick.sourceId }); continue; }
        chapters.push({ ...copyToChapter(copy, { number: n, title: row.title }), pinned: true });
        continue;
      }
      const got = await rules.plain(n);
      // The same by-id rejection the rest of this file gives, and it does not say what is being withheld.
      if (got === 'denied') return denySource(reply);
      if (typeof got !== 'string') { chapters.push(got); continue; }
      // A cooldown no other followed source's copy could stand in for (fetchRules): left to the finishing sweep, which
      // comes back for it when the source can answer (v0.79.0).
      if (got === 'cooldown' && finishOn && (s.auto_update !== false || owedOf(s).has(numKey(n))) && !rules.deliberate.has(n)) { skipped.push({ number: n, reason: 'later' }); handOff = true; continue; }
      skipped.push({ number: n, reason: got });
    }
    // What a cooldown left (v0.79.0): first in the finishing sweep's line, so it comes back for them the moment it can.
    if (handOff) {
      await backFirst(seriesId);
      // v0.80.0: and the scout looks for them on other sources (lib/sourceScout.ts). Reintroduce by dropping it: "a Fetch
      // while the main cools takes the follower's copy" in fetchRotation.int.test.ts finds no request.
      await requestScout(seriesId, 'refused', { numbers: skipped.filter((x) => x.reason === 'later').map((x) => x.number) });
    }
    chapters.sort((a, b) => a.number - b.number);
    if (!chapters.length) {
      // The first reason that is about a chapter, not about the body: a duplicate pick is never why
      // nothing was fetched, since its number was handled once through its first pick.
      const first = skipped.find((x) => x.reason !== 'duplicate')?.reason ?? skipped[0]?.reason;
      return reply.code(409).send({ error: 'nothing_to_fetch', message: fetchSkipMessage(first), skipped });
    }

    const claim = claimDownloadJob(s.folder, seriesId);
    if (!claim) return reply.code(409).send({ error: 'busy', message: 'A download for that series is already running.' });
    try {
      await q('DELETE FROM chapter_failures WHERE series_id = $1 AND number = ANY($2::real[])',
        [seriesId, chapters.map((c) => c.number)]).catch(() => {});
      const picks = chapters.filter((c) => pickOf.has(c.number)).map((c) => ({ number: c.number, source: c.source, sourceId: c.sourceId }));
      await logAudit('series.chapters_fetch', {
        userId: userIdOf(req),
        detail: { seriesId, title: s.title, numbers: chapters.map((c) => c.number), ...(picks.length ? { picks } : {}), skipped },
        req,
      });
      const { total } = startDownloadJob({
        folder: s.folder, title: s.title, seriesId, chapters,
        meta: { series: s.title, summary: s.summary, author: s.author, genres: s.genres, url: s.web, status: s.status },
        allowed: (id) => {
          const candidate = getSource(id);
          return !!candidate && sourceAllowedFor(candidate, maxAgeRating);
        },
        by: userIdOf(req),
      }, claim);
      return { ok: true, started: true, folder: s.folder, total, skipped };
    } finally {
      releaseDownloadJobClaim(claim);
    }
  });

  /**
   * Search every source this viewer may reach, answering within `wait` (lib/searchAll.ts has the whole
   * mechanism). `content` is shaped exactly as it always was; `sources`, `pending` and `asked` are additive,
   * so a client that ignores them -- the import review sheet -- keeps working, and one that reads `pending`
   * polls the same URL with a short `wait` until it is 0.
   */
  app.get('/api/sources/search-all', async (req, reply) => {
    const { q: rawQ, groupBy, wait, source, sources: rawSources, rating: rawRating, creator: rawCreator } = req.query as { q?: string; groupBy?: string; wait?: string; source?: string; sources?: string; rating?: string; creator?: string };
    const creator = rawCreator === 'author' || rawCreator === 'artist' ? rawCreator : undefined;
    if (rawCreator !== undefined && !creator) return reply.code(400).send({ error: 'bad_creator' });
    // The 18+ filter (v0.55.4, #158): `rating=all|safe|adult`, anything else read as all. Applied to this viewer's
    // answer only, after the shared entry (lib/searchAll.ts ratingOf, groupByTitle). An account capped below 18 is never
    // shown an 18+ result whatever it asks: the add checks only the source, so the cap is held here. And with "Show 18+"
    // off nobody is: that switch already keeps adult SOURCES out of the fan-out, and an 18+ title from a source that is
    // not -- MangaDex's erotica, a genre on the admin's list -- went on showing in search until v0.55.4.
    // Reintroduce by honouring `rating` whatever the cap: "a capped account is held to Hide 18+" in searchAll.int.test.ts
    // finds the 18+ card.
    const ctx = vc(req);
    const ratingAsked: RatingFilter = rawRating === 'safe' || rawRating === 'adult' ? rawRating : 'all';
    const rating: RatingFilter = (ctx.maxAgeRating !== null && ctx.maxAgeRating < ADULT_RATING) || ctx.hideAdultLibraries ? 'safe' : ratingAsked;
    const term = (rawQ || '').trim();
    if (!term) return { content: [], sources: [], pending: 0, asked: 0, rating };
    // Absent means the full first-answer wait, so a caller written before `wait` existed gets the most
    // complete answer one request can give; anything above the cap is clamped rather than refused.
    const asked = wait === undefined || wait === '' ? SEARCH_FIRST_ANSWER_MS : Number(wait);
    const waitMs = Math.min(SEARCH_FIRST_ANSWER_MS, Math.max(0, Number.isFinite(asked) ? asked : SEARCH_FIRST_ANSWER_MS));
    // Filtered rather than rejected: a fan-out has no single source to refuse, and a capped account asking
    // for a title that only exists on adult sources should get "nobody has it", not a partial denial.
    // ⚠️ `ask` is the ONLY thing that decides which sources this viewer starts or reads from the shared
    // entry, so it must be the viewer's surfaceable set and nothing wider: the age cap AND, since #64, the
    // "Show 18+" chip. The chip belongs here and not only in the shaping below, because a source left in
    // `ask` is a source this request STARTS -- an outbound query to an adult site on behalf of someone who
    // asked not to see one, and its results would then also land in the shared entry under this term.
    const all = discoverable(req);
    // `source` narrows the fan-out to one source, for a search made while Discover is filtered to it. The
    // filter was display-only before, and did not survive a search at all: submitting a term asked every
    // source and answered with everything, so choosing a source and then searching within it was not
    // possible. Narrowing here rather than filtering the answer also makes it one outbound request instead
    // of a dozen, which is the difference between an instant answer and the slowest source's timeout.
    //
    // It only ever narrows `surfaceable`, never widens it: an id outside that set -- an adult source with
    // the reveal off, one an age cap puts out of reach, or one that does not exist -- leaves `ask` empty,
    // nobody is asked, and the answer is the ordinary nothing-found shape. The entry is still keyed by the
    // term alone, so a narrowed search and a full one share whatever the sources have already answered.
    const only = typeof source === 'string' ? source : '';
    // `sources`: a comma-separated list of ids, for a search that picks which sources to ask (the Add more sources sheet).
    // Narrows the same way `source` does -- never widens `surfaceable` -- and an empty value is no list.
    const picked = narrowTo(rawSources);
    const ask = all.filter((s) => (!only || s.id === only) && (!picked || picked.has(s.id)) && (!creator || supportsCreatorSearch(s, creator)));
    const health = new Map((await healthAll().catch(() => [])).map((h) => [h.source_id, h] as const));
    const ans = await searchAll(term, ask, { waitMs, health, creator });
    const byId = new Map(ask.map((s) => [s.id, s] as const));
    // Shaped in provider-preference order, as before: the first provider of a card is the default pick.
    const order = findOrder().map((id) => byId.get(id)).filter((s): s is SourceAdapter => !!s);
    // `rating`: the filter this answer applied -- the one asked for, or `safe` when the viewer may not be shown 18+.
    const rest = { sources: ans.sources, pending: ans.pending, asked: ans.asked, rating };
    // Every result's rating, by the admin's lists as they are now (cached briefly: lib/visibility.ts adultFilter).
    const lists = await adultFilter();
    const rated: Rated = { of: (r, src) => ratingOf(r, src, lists), want: rating };

    // Same fan-out either way; only the shaping differs. groupBy=source mirrors Mihon's global-search
    // screen (one rail per provider) for the import-review "search manually" sheet — the title-grouped
    // shape below groups all providers of the SAME title into one card instead, which is what Discover
    // wants but hides which specific source a manual pick would come from.
    if (groupBy === 'source') {
      const rails = bySource(ans.per, order, rated);
      return { content: await Promise.all(rails.map(async (g) => ({ ...g, results: await decorate(g.results, g.source, vc(req)) }))), ...rest };
    }

    // One card per WORK (v0.56.0, lib/discoverIdentity.ts): the work the library holds, else the one the name is known to
    // be, else the name by nameKey -- so two sites naming one series differently are one card, carrying both. `owned`:
    // the library holds the work in any language; the providers still say for their own language (ownedGroup).
    const idx = await libraryIndex(vc(req)).catch(() => noIndex());
    const may = await nameableFor(idx, vc(req));
    noteTitles([...ans.per.values()].flatMap((c) => c.items.map((r) => r.title)));
    const keyOf = (r: DiscoverItem) => {
      const it = { source: r.source, sourceId: r.sourceId, title: r.title, author: r.author };
      return workOf(idx, it, heldFor(idx, it).filter((h) => may(h.id)));
    };
    // A selected provider's next page starts after its whole first page. Capping this at 30 when the
    // provider returned 100 would permanently lose results 31–100 before page two is requested.
    const groups = groupByTitle(ans.per, order, ask.length === 1 ? 100 : 30, rated, keyOf);
    return {
      content: groups.map((g) => {
        const held = uniqueHeld(g.providers.flatMap((p) => heldFor(idx, { source: p.source, sourceId: p.sourceId, title: p.title, author: p.author })));
        return { ...ownedGroup(g, held.length ? held : undefined, held.filter((h) => may(h.id))), owned: held.length > 0 };
      }),
      ...rest,
    };
  });

  // Browse a source's newest / recently-updated series (no query). Same card shape as search.
  app.get('/api/sources/latest', async (req, reply) => {
    const { source, page } = req.query as { source?: string; page?: string };
    const src = source ? getSource(source) : null;
    if (!src || typeof src.latest !== 'function') return { content: [] };
    // Refused by id, not merely hidden in the list. The web app is a static export, so a UI-only filter
    // would leave this returning twenty-four adult covers as JSON to a capped account holding the id.
    if (!sourceAllowedFor(src, vc(req).maxAgeRating)) return denySource(reply);
    // …and hidden, not refused, while the "Show 18+" chip is off: the wall is a listing, so this is the
    // surfacing rule rather than the permission one, and it answers exactly what a source with nothing new
    // answers. It sits beside the disabled short-circuit because it means the same thing to the caller --
    // this source paints no covers right now -- and above it because it needs no database read (#64).
    if (!discoverable(req).some((s) => s.id === src.id)) return { content: [] };
    if (await isDisabled(source!).catch(() => false)) return { content: [] };
    const p = Math.max(1, parseInt(page || '1', 10) || 1);
    // A source serving out a cooldown is not asked again -- that is what the cooldown is FOR. Reporting
    // health from here was only affecting the client's ordering, so a source that had already proved it
    // cannot answer still cost the full timeout on every single visit: on this install two of them burned
    // 8s each, every time, for nothing. Whatever was last cached is still served, because an old page is
    // better than a blank one. blocked_until expires on its own, so the source heals without intervention.
    const resting = await blockedNow(source!).catch(() => null);
    if (resting) {
      const stale = cachedLatest(src.id, p);
      if (stale.length || !restingForSlowness(resting)) return { content: await decorate(ratedForViewer(req, stale), src.id, vc(req)) };
    }
    const results = await latestPage(src, p);
    return { content: await decorate(ratedForViewer(req, results), src.id, vc(req)) };
  });

  /**
   * Browse what a source itself considers popular.
   *
   * Every guard the newest listing has applies identically -- the adult refusal by id, the 18+ hide, the
   * disabled check, the cooldown short-circuit -- so this is deliberately the same handler shape rather
   * than a clever shared one: the two differ only in which adapter method runs, and a wrapper that hid that
   * would make the access checks harder to see rather than easier.
   */
  app.get('/api/sources/popular', async (req, reply) => {
    const { source, page } = req.query as { source?: string; page?: string };
    const src = source ? getSource(source) : null;
    if (!src || typeof src.popular !== 'function') return { content: [] };
    if (!sourceAllowedFor(src, vc(req).maxAgeRating)) return denySource(reply);
    // The 18+ hide, exactly as on the newest listing above and for the same reason (#64).
    if (!discoverable(req).some((s) => s.id === src.id)) return { content: [] };
    if (await isDisabled(source!).catch(() => false)) return { content: [] };
    const p = Math.max(1, parseInt(page || '1', 10) || 1);
    const resting = await blockedNow(source!).catch(() => null);
    if (resting) {
      const stale = cachedLatest(src.id, p, 'popular');
      if (stale.length || !restingForSlowness(resting)) return { content: await decorate(ratedForViewer(req, stale), src.id, vc(req)) };
    }
    const results = await latestPage(src, p, 'popular');
    return { content: await decorate(ratedForViewer(req, results), src.id, vc(req)) };
  });

  /**
   * Is this job one GET /api/sources/jobs hands the caller (`receives`). Cancel and Dismiss answer 404 for one
   * that is not, exactly as for no job at all (the owner's call): a 403 would tell a member that a download is
   * running, or failed, for a title in a library they cannot open -- folders are `<Source>/<Title>`, easy to
   * guess. Reintroduce by answering 404 only for a missing job: "a member is not told of a card they do not
   * receive" in downloadsView.int.test.ts reads 403.
   */
  const receivedBy = async (req: FastifyRequest, folder: string, j: Job) => {
    const me = userIdOf(req);
    const admin = actsAsAdmin(req);
    return receives(await downloadsAudience(vc(req), me, admin, { folders: [folder] }), admin, me, folder, j);
  };

  /**
   * What the Downloads view shows (v0.49.0): the job cards, the server's own runs and every chapter coming in.
   * ONE contract for the view, the nav ring and the series band, all reading this one response; the slow
   * archive (#117) joins it as `archive`, its rows held to the same `downloadsAudience` by series id.
   */
  app.get('/api/sources/jobs', async (req) => {
    sweepJobs();
    await settleCards();
    const me = userIdOf(req);
    const admin = actsAsAdmin(req);
    // The server's own runs (lib/downloadJobs.ts, #82): the sweep, the repair, a bulk "Fetch newest". An
    // admin's to see and stop -- and a bulk run its starter's too, since it is their selection. Nobody
    // else's: the series a sweep is on may be in a library this viewer cannot open.
    // A Find other sources run (v0.49.1) and a Fix everything run (v0.55.0) are an admin's alone, whoever started them.
    const runs = listRuns().filter((r) => admin || (r.kind !== 'find_sources' && r.kind !== 'autofix' && r.by !== null && r.by === me));
    const activity = listActivity();
    // The feed's failures too, by the same rule: a card settled above came straight back as a "chapters" card made of its
    // own failed entries wherever the download that brought them is not in this viewer's feed (an 18+ series while Show
    // 18+ is off, an upload, a day gone by). From when each attempt began: what was here before it is not its arrival.
    // Out of this answer only -- the feed and download_log keep what happened. Reintroduce by dropping it: "a failed card
    // goes once its chapters arrive" in downloadsView.int.test.ts finds the failure in the feed.
    const failed = activity.recent.filter((e) => e.status === 'failed' && e.origin !== 'archive');
    const here = await arrivedOf(failed.map((e) => ({ folder: e.folder, number: e.number, since: e.startedAt })));
    if (here.size) {
      const over = new Set([...here].map((i) => failed[i].id));
      activity.recent = activity.recent.filter((e) => !over.has(e.id));
    }
    // The slow archive's rows (#117), every viewer's from one shared read (lib/archive.ts, ten seconds).
    const archived = await archiveSeriesIds().catch(() => [] as string[]);
    const seen = await downloadsAudience(vc(req), me, admin, {
      folders: [...jobs.keys(), ...activity.active.map((e) => e.folder), ...activity.recent.map((e) => e.folder)],
      // By id: a run's current series, the series a repair's card names, and the slow archive's rows (#117),
      // which answer as `archive` filtered by `seen.series`.
      seriesIds: [...runs.flatMap((r) => [r.current?.id ?? '', r.seriesId ?? '']), ...archived],
    });
    // A card carries the series title, so it is a listing like any other: shown by the folder's series row
    // (`receives`, `cardFor`). Reintroduce by dropping `seen.folder(...)` there: "a member receives no card for
    // a series they cannot open" in downloadsView.int.test.ts sees the other library's card.
    const content = [...jobs.entries()]
      .filter(([folder, j]) => receives(seen, admin, me, folder, j))
      .map(([folder, j]) => cardFor(seen, me, folder, j));
    return {
      content,
      // A run's "now on …" names a series as well, so it is held to the same rule: the count stays, the title
      // of a series this viewer may not list goes. Always, not only under the 18+ hide as before v0.49.0. A
      // repair's `label` is a title too (a one-row Fix on an adult series): it goes with its series, and with a
      // `current` that went. Reintroduce by passing it through: "a repair's card does not name a series the
      // viewer hides" in downloadsView.int.test.ts reads the title.
      runs: runs.map(({ by, ...r }) => {
        const hideCurrent = !!r.current && !seen.series(r.current.id);
        const hideLabel = hideCurrent || (!!r.seriesId && !seen.series(r.seriesId));
        return {
          ...r, mine: !!by && by === me,
          ...(hideCurrent ? { current: undefined } : {}),
          ...(hideLabel ? { label: undefined, number: undefined, seriesId: undefined } : {}),
        };
      }),
      activity: activityFor(seen, me, activity),
      // Filtered HERE, per viewer, by series id, after the shared cache -- never one viewer's answer replayed to
      // the next. Reintroduce by answering every row: "the queue follows the viewer" in archiveRoutes.int.test.ts
      // shows a member another library's series.
      // A database blip there costs the view its archive line, never the downloads it is polling for.
      archive: await archiveView(seen.series, me).catch(() => undefined),
    };
  });

  /**
   * Stop a running download after the chapter in flight (#82). Its starter may, and any admin; the loop
   * checks the flag between chapters, so a half-written file is never the price of stopping. What already
   * landed stays, and the card ends `done` saying how far it got.
   */
  app.post('/api/sources/jobs/:folder/cancel', async (req, reply) => {
    const { folder } = req.params as { folder: string };
    const j = jobs.get(folder);
    if (!j || !(await receivedBy(req, folder, j))) return reply.code(404).send({ error: 'not_found' });
    if (!actsAsAdmin(req) && !(j.by && j.by === userIdOf(req))) return reply.code(403).send({ error: 'forbidden' });
    if (j.status !== 'downloading') return reply.code(409).send({ error: 'not_running' });
    j.cancelRequested = true;
    await logAudit('download.cancel', { userId: userIdOf(req), detail: { folder, title: j.title }, req });
    return { ok: true };
  });

  /** The same for one of the server's own runs: an admin, or the person who started a bulk "Fetch newest". */
  app.post('/api/sources/runs/:kind/cancel', async (req, reply) => {
    const { kind } = req.params as { kind: string };
    const card = listRuns().find((r) => r.kind === kind && r.status === 'running');
    if (!card) return reply.code(404).send({ error: 'not_found' });
    if (!actsAsAdmin(req) && !(card.by && card.by === userIdOf(req))) return reply.code(403).send({ error: 'forbidden' });
    requestStop(card.kind);
    await logAudit('download.cancel', { userId: userIdOf(req), detail: { run: card.kind }, req });
    return { ok: true };
  });

  /** Dismiss a finished run's card. A running one is cancelled, not dismissed. */
  app.delete('/api/sources/runs/:kind', async (req, reply) => {
    const { kind } = req.params as { kind: string };
    const card = listRuns().find((r) => r.kind === kind);
    if (!card) return reply.code(404).send({ error: 'not_found' });
    if (!actsAsAdmin(req) && !(card.by && card.by === userIdOf(req))) return reply.code(403).send({ error: 'forbidden' });
    const r = dismissRun(card.kind);
    if (r === 'running') return reply.code(409).send({ error: 'running' });
    return { ok: true };
  });

  /**
   * Dismiss a finished or failed download.
   *
   * A failed one is never swept, because it is the only record that the download did not work -- an add now
   * answers before the download starts, so this card is where a blocked source or an unreadable chapter
   * actually surfaces. It therefore has to be dismissible, or it would sit there for good.
   */
  app.delete('/api/sources/jobs/:folder', async (req, reply) => {
    const { folder } = req.params as { folder: string };
    const j = jobs.get(folder);
    const admin = actsAsAdmin(req);
    const me = userIdOf(req);
    if (!j) {
      // v0.50.0: a Needs attention card can be only chapters that could not be saved -- the scheduled check's, a
      // Check now's -- with no job behind it, and this answered 404 for it: Dismiss was offered only after Try again
      // had made a job. The same two rules as a job card: the viewer must see the failures (`downloadsAudience`,
      // as the feed does), and they are their starter's or an admin's; the scheduled check's have no starter.
      // Reintroduce by answering 404 here: "Dismiss from the start" in downloadsView.int.test.ts reads 404 where it
      // owes a member a 403 and the admin a 200, and the failure stays in the feed.
      const failed = listActivity().recent.filter((e) => e.folder === folder && e.status === 'failed' && e.origin !== 'archive');
      const seen = failed.length ? await downloadsAudience(vc(req), me, admin, { folders: [folder] }) : null;
      const shown = seen ? failed.filter((e) => seen.folder(folder, e.by)) : [];
      if (!shown.length) return reply.code(404).send({ error: 'not_found' });
      if (!admin && shown.some((e) => !(e.by && e.by === me))) return reply.code(403).send({ error: 'forbidden' });
      dismissFailed(folder, admin ? null : me);
      return { ok: true };
    }
    // A card this viewer is not handed reads as no card at all, as for Cancel (`receivedBy`).
    if (!(await receivedBy(req, folder, j))) return reply.code(404).send({ error: 'not_found' });
    // Its starter's to dismiss, or an admin's, as Cancel is (v0.49.0). Any member who could download used to
    // be able to clear anyone's failed card -- the only record that someone's download did not work.
    // Reintroduce by dropping this: "another member may not dismiss a card they did not start" in
    // downloadsView.int.test.ts reads 200.
    if (!admin && !(j.by && j.by === me)) return reply.code(403).send({ error: 'forbidden' });
    // Only something that has stopped. Dropping a running job would orphan a download that is still going
    // and leave no way to see it again. A judgement still running counts the same way: a nothing-yet
    // carrier card is `done` from birth, and dropping it mid-judgement would let the follows land (the
    // judgement does not read the card) while the report they belong to was gone -- and the dialog, which
    // polls this card until it reads `autoFollow.done`, would show "Checking…" until closed.
    if (j.status === 'downloading' || (j.autoFollow && !j.autoFollow.done)) return reply.code(409).send({ error: 'running' });
    jobs.delete(folder);
    // Its chapters that could not be saved go with it: left in the feed, they came straight back as a card of their
    // own (v0.50.0). A member's dismissal takes their own only, as above.
    dismissFailed(folder, admin ? null : me);
    return { ok: true };
  });

  // How many trending titles reach the client: the hero takes its ten from them, and each trending row shows them all
  // (v0.98.0). AniList returns 40 in the one query already, so raising it costs nothing.
  const TREND_KEEP = 36;

  // Globally trending titles you don't already have, for Discover's hero and rails: `country` KR (manhwa, the default --
  // what this route always answered), JP (manga) or CN (manhua), v0.61.0.
  app.get('/api/discover/trending', async (req, reply) => {
    reply.header('cache-control', 'no-store'); // never let a stale/empty copy get pinned client-side
    reply.header('vary', '*'); // feedback and account visibility make this answer personal
    const asked = (req.query as { country?: unknown }).country;
    const country = (asked === undefined ? 'KR' : typeof asked === 'string' ? asked.toUpperCase() : '') as TrendCountry;
    if (!TREND_COUNTRIES.includes(country)) return reply.code(400).send({ error: 'bad_request', message: 'country is one of KR, JP, CN' });
    // From the stored copy (v0.98.0, lib/trending.ts): at once, after a restart too. `pending` only while a server that
    // has never stored one is still pulling it -- the page asks again.
    const { items, pending } = await trendingFor(country);
    if (!items) return { content: [], pending };
    // `isAdult:false` is an argument to the AniList query, so adult titles never arrive. The copy is shared by every
    // viewer, so it is never filtered per viewer -- that would pin one capped account's view for everyone; the ANSWER is
    // (v0.61.0): a viewer hiding 18+ is not shown a title carrying a genre the admin named as adult, as no listing of
    // the library's own shows them one. Reintroduce the unfiltered answer: "a trending title in an adult genre is not
    // shown to a viewer hiding 18+" in anilistRelated.int.test.ts finds it.
    const ctx = vc(req);
    const idx = await libraryIndex(vc(req)).catch(() => noIndex());
    // Deduped by normalised title, not raw: the hero and its slides are keyed by title, so two spellings of
    // the same series would collide on a React key and swap art under the reader. Rare on one page, less so
    // across two. Left out when the library holds it (v0.56.0): by any name the library knows it by, or by its
    // AniList entry -- before, only by the library's own title.
    const seen = new Set<string>();
    const out = items.filter((t) => {
      const k = norm(t.title);
      const held = heldFor(idx, { source: '', sourceId: '', title: t.title }).length > 0
        || (t.id != null && (idx.byWork.get(`al:${t.id}`)?.length ?? 0) > 0);
      return !held && adultOk({ adult: false, genres: t.genres }, ctx) && !seen.has(k) && (seen.add(k), true);
    });
    return { content: (await withoutHiddenDiscover(userIdOf(req), out)).slice(0, TREND_KEEP), pending: false };
  });

  /**
   * Discover's "Because you read {title}" (v0.61.0, lib/anilistRelated.ts becauseYouRead): what AniList's readers
   * recommend after the series this viewer read lately, less what the server holds and what is 18+ for them. Since v0.98.0
   * every recent read adds its picks and each pick names its own (`because`); `seeds` are the series they name, and `seed`
   * the first of them (null with nothing to show), as a page from before v0.98.0 reads it. Behind this file's canDownload
   * hook, as everything on Discover is: it is a list of things to add. Reads the table only, never AniList.
   */
  app.get('/api/discover/because', async (req, reply) => {
    reply.header('cache-control', 'no-store');
    reply.header('vary', '*');
    const answer = await becauseYouRead(userIdOf(req), vc(req));
    const content = await withoutHiddenDiscover(userIdOf(req), answer.content);
    const seeds = answer.seeds.filter((seed) => content.some((it) => it.because.id === seed.id));
    return { ...answer, content, seeds, seed: seeds[0] ?? null };
  });

  /**
   * What the page's work keys are now (v0.56.0, lib/discoverIdentity.ts currentWork). Discover's wall and search ask again
   * while names are being looked up, so cards fold and the ones the library holds leave the wall without a reload. Up to
   * 200 keys, comma-separated (a key never holds a comma); one the server knows nothing new about comes back as it was.
   * `pending`: how many of them are still being looked up -- the page stops asking at 0. Reintroduce by answering every key
   * as it was: "an n: key placed with a work since comes back as that work" in discoverIdentity.int.test.ts reads n:.
   */
  app.get('/api/discover/works', async (req) => {
    const raw = String((req.query as { keys?: string }).keys ?? '');
    const keys = [...new Set(raw.split(',').map((k) => k.trim()).filter(Boolean))].slice(0, 200);
    const idx = await libraryIndex(vc(req)).catch(() => noIndex());
    const may = await nameableFor(idx, vc(req));
    const works: Record<string, { work: string; owned: boolean }> = {};
    for (const key of keys) works[key] = currentWork(idx, key, may);
    return { works, pending: pendingOf(keys) };
  });

  // Find a title across all providers (Aqua first) → the best match per provider that carries it.
  app.get('/api/sources/find', async (req) => {
    const { q: raw, sources } = req.query as { q?: string; sources?: string };
    const term = (raw || '').trim();
    if (!term) return { content: [] };
    // Scoped, because unscoped this is one outbound request per registered source: forty-five sites hit for
    // one tap. The client already knows which sources the reader is browsing and passes them.
    const wanted = sources ? new Set(sources.split(',').map((x) => x.trim()).filter(Boolean)) : null;
    // `surfaceable`, like search-all above: this is the other cross-source fan-out Discover runs, so a
    // source the "Show 18+" chip is hiding must be neither asked nor listed here (#64). A client naming it
    // in `sources` does not override the hide -- `wanted` only narrows the set, it never widens it.
    const allowed = new Set(discoverable(req).map((x) => x.id));
    const ids = findOrder().filter((id) => allowed.has(id) && (!wanted || wanted.has(id)));
    const one = async (id: string) => {
      const src = getSource(id);
      if (!src) return null;
      // search-all and latest both skip disabled sources and this did not, so it offered a provider an
      // admin had switched off and the add then failed with "disabled by the admin".
      if (await isDisabled(id).catch(() => false)) return null;
      try {
        const best = pickBest(await withTimeout(src.search(term), budgetFor(src, 25000)), term);
        return best ? { source: id, name: src.name, sourceId: best.sourceId, title: best.title, coverUrl: best.coverUrl } : null;
      } catch { return null; }
    };
    // At most FIND_AT_ONCE searches in flight, in the ask order (v0.59.0). This asked every source it was given at
    // the same moment; with Discover asking every source since v0.58.0, a client naming all of them would put
    // twenty-nine searches -- the solver's among them -- on the wire at once. Reintroduce Promise.all over every id:
    // "the add dialog's search asks a few sources at a time" in discoverSources.int.test.ts counts them all at once.
    const found: Array<Awaited<ReturnType<typeof one>>> = new Array(ids.length).fill(null);
    let next = 0;
    await Promise.all(Array.from({ length: Math.min(FIND_AT_ONCE, ids.length) }, async () => {
      for (let i = next++; i < ids.length; i = next++) found[i] = await one(ids[i]);
    }));
    // Each provider says its language and whether the library holds its title in it (v0.52.0), as a Discover card
    // does: the add dialog marks the held ones and offers the others as a new edition.
    const hits = found.filter((f): f is NonNullable<typeof f> => !!f);
    const idx = await libraryIndex(vc(req)).catch(() => noIndex());
    const may = await nameableFor(idx, vc(req));
    return { content: hits.map((f) => { const held = heldOf(idx, f, f.source); return { ...f, ...owned(held, f.source, held.filter((h) => may(h.id))) }; }) };
  });

  /**
   * The languages a series could be added in (v0.52.0, #72): the add dialog's "Which language?" step, opened from
   * the series page. One row per language some source offers -- by what the source declares, every source this
   * viewer may be shown (`surfaceable`) that is neither switched off nor cooling down -- leaving out the languages
   * the work holds already (a removed edition's too: its slot is taken); the sources that declare no single language
   * are a row of their own, where the dialog asks the person to say. Nothing is searched for this answer.
   *
   * With `lang` (a code, or `unstated`), it searches just those sources for the work: the series' title, the other
   * editions' titles and its other names (lib/altTitles.ts), the title by the fill scan's rule and every other name
   * exactly (lib/sourceHunt.ts searchByNames), under the hunt's slots so it never out-runs the solver, within one
   * wall budget. Behind the canDownload hook, like every route here.
   */
  app.get('/api/sources/edition-candidates', async (req, reply) => {
    const { seriesId, lang } = req.query as { seriesId?: string; lang?: string };
    if (!seriesId || !(await seriesVisible(seriesId, vc(req)).catch(() => false))) return reply.code(404).send({ error: 'not_found' });
    const rows = await workRows(seriesId);
    const me = rows.find((r) => r.id === seriesId);
    if (!me) return reply.code(404).send({ error: 'not_found' });
    const taken = new Set(rows.map((r) => r.lang));
    const health = new Map((await healthAll().catch(() => [])).map((h) => [h.source_id, h] as const));
    const now = Date.now();
    const usable = discoverable(req).filter((x) => {
      const h = health.get(x.id);
      return !h?.disabled && !(h?.blocked_until && new Date(h.blocked_until).getTime() > now);
    });
    const byLang = new Map<string, Array<{ id: string; name: string }>>();
    const unstated: Array<{ id: string; name: string }> = [];
    for (const x of usable) {
      const l = canonLang(x.lang);
      if (!l) unstated.push({ id: x.id, name: x.name });
      else if (!taken.has(l)) byLang.set(l, [...(byLang.get(l) ?? []), { id: x.id, name: x.name }]);
    }
    if (lang) {
      const asked = lang === 'unstated' ? unstated : byLang.get(canonLang(lang) ?? '') ?? [];
      const names = [...new Set([
        me.title, ...rows.filter((r) => r.id !== me.id && !r.hidden).map((r) => r.title), ...(await altTitlesFor(seriesId, SEARCH_NAMES)),
      ])];
      const until = Date.now() + EDITION_SEARCH_MS;
      const found = await Promise.all(asked.map(async (x) => {
        const src = getSource(x.id);
        if (!src) return null;
        await takeHuntSlot();
        try {
          const { hit } = await searchByNames(src, names[0], names.slice(1), () => until - Date.now());
          return hit ? { source: src.id, name: src.name, sourceId: hit.sourceId, title: hit.title, coverUrl: hit.coverUrl ?? null, lang: canonLang(src.lang) } : null;
        } catch { return null; } finally { releaseHuntSlot(); }
      }));
      return { providers: found.filter(Boolean) };
    }
    const held = [];
    for (const r of rows) if (!r.hidden && (r.id === me.id || await seriesVisible(r.id, vc(req)).catch(() => false))) held.push({ seriesId: r.id, lang: r.lang });
    return {
      title: me.title, held,
      languages: [...byLang].map(([l, sources]) => ({ lang: l, sources })).sort((a, b) => b.sources.length - a.sources.length || a.lang.localeCompare(b.lang)),
      unstated,
    };
  });

  /**
   * The chapters a preview may open (#91): the add dialog's own listing of that series on that source, one copy
   * per number. Each is named by its number, which is all the page routes take -- see previewChapters.
   */
  app.get('/api/sources/preview', async (req, reply) => {
    const { source, sourceId } = req.query as { source?: string; sourceId?: string };
    const r = await previewChapters(vc(req), source, sourceId);
    if (isRefusal(r)) return reply.code(r.code).send({ error: r.error, message: r.message });
    return {
      title: r.series?.title || '',
      content: r.chapters.map((c) => ({ number: c.number, title: c.title ?? null, scanlator: c.scanlator ?? null, publishedAt: c.publishedAt ?? null })),
    };
  });

  /** How many pages one of those chapters has. The pages themselves are GET /img/sources/preview, by index. */
  app.get('/api/sources/preview/pages', async (req, reply) => {
    const { source, sourceId, number } = req.query as { source?: string; sourceId?: string; number?: string };
    const r = await previewPageList(vc(req), source, sourceId, number);
    if (isRefusal(r)) return reply.code(r.code).send({ error: r.error, message: r.message });
    return { count: r.urls.length };
  });

  // Detail for one provider's match: description + chapter count/range (drives the add dialog).
  app.get('/api/sources/detail', async (req, reply) => {
    const { source, sourceId } = req.query as { source?: string; sourceId?: string };
    const src = source ? getSource(source) : null;
    if (!src || !sourceId) return reply.code(400).send({ error: 'bad_request' });
    // The cap only. This route resolves ONE series the person just named on a source they just named, so
    // the "Show 18+" chip has no business here: it hides what appears unasked, and nothing here is
    // unasked. Same for the add below, which is the button this dialog leads to (#64).
    if (!sourceAllowedFor(src, vc(req).maxAgeRating)) return denySource(reply);
    const requestedScope = req.query as {visibility?:string;libraryId?:string};
    if (requestedScope.visibility !== undefined && !['private','shared'].includes(requestedScope.visibility)) return reply.code(400).send({error:'bad_visibility'});
    const detailVisibility = requestedScope.visibility as 'private'|'shared'|undefined
      ?? (await defaultPrivateFor(userIdOf(req)) ? 'private' : 'shared');
    const detailScope = await resolveAddScope(vc(req), {visibility:detailVisibility,
      ...(requestedScope.libraryId ? {libraryId:requestedScope.libraryId}
        : detailVisibility === 'shared' ? {libraryId:libraryIdFor(`${src.name}/_`,await libraryRows())} : {}) });
    // Through the shared lookup so the add that usually follows this reuses it rather than re-solving.
    const { series, chapters: raw } = await seriesAndChapters(src, sourceId);
    // The cap's per-title half, as the add below applies it: the chip does not apply here (named, not surfaced).
    if (cappedBelowAdult(req) && adultSourceSeries(series)) return denySource(reply);
    // Numbered as the add will number them (#116, lib/numbering.ts): a source that gives many different posts one
    // number is counted in posting order, 1..K, and `numbering` says so -- with the other reading's count under
    // `alt`, for the dialog's "Keep the source's numbers" switch. The cache keeps the raw list: it is shared.
    // Reintroduce by counting `raw`: "a Webtoons-shaped add is numbered by posting order" in
    // numbering.int.test.ts reads 13.
    const n = numberingFor(raw, 'auto');
    const chapters = n.chapters;
    const prefs = await effectivePrefsFor(null, 0);
    // Counted the way the add will take them -- one copy per number, the global blacklist applied -- so
    // the dialog's "120 chapters" is the 120 the add lands and not the 200 rows the source listed.
    const chosen = chooseReleases(chapters, prefs).releases;
    const nums = chosen.map((c) => c.number);
    // The other reading, for the switch: the source's own numbers when the add renumbers (by posting order, or by the
    // chapter titles, #379), else posting order when the detector has something to say.
    const other = n.applied !== 'source' ? raw : n.detect.verdict !== 'none' ? numberingFor(raw, 'posting_order').chapters : [];
    const altNums = chooseReleases(other, prefs).releases.map((c) => c.number);
    const numbering = {
      verdict: n.detect.verdict, ...(n.detect.reason ? { reason: n.detect.reason } : {}), applied: n.applied, ordered: n.detect.ordered,
      posts: n.detect.posts, numbers: n.detect.numbers, biggest: n.detect.biggest, examples: n.detect.examples,
      ...(n.applied === 'titles' ? { titles: { specials: n.titles.specials, moved: n.titles.moved, example: n.titles.example } } : {}),
      alt: altNums.length ? { count: altNums.length, first: Math.min(...altNums), last: Math.max(...altNums) } : null,
      ...(isSwAdapterId(src.id) ? { extSourceId: src.id.slice(SW_PREFIX.length) } : {}),
    };
    // Who scanlates it and how many numbers come in more than one version, from the list already in hand
    // -- no second source call. The dialog shows the top groups with their rhythm so a person can see,
    // before adding, whether the title is still being worked on and by whom; `onDisk` is 0 by construction
    // (nothing is on disk before the add) and `chapters` is present for the contract's sake.
    const perNumber = new Map<number, number>();
    for (const c of chapters) if (Number.isFinite(c.number)) perNumber.set(c.number, (perNumber.get(c.number) ?? 0) + 1);
    let versions = 0;
    for (const n of perNumber.values()) if (n > 1) versions++;
    return {
      source, sourceId, visibility:detailScope.visibility, libraryId:detailScope.libraryId,
      // Plain text: MangaDex describes in Markdown, and the dialog shows this as prose.
      title: series?.title || '', summary: cleanDescription(series?.summary), coverUrl: series?.coverUrl || null,
      genres: series?.genres || [], status: series?.status || '',
      author: series?.author || '',
      count: chosen.length, first: nums.length ? Math.min(...nums) : null, last: nums.length ? Math.max(...nums) : null,
      // Listed by the source, not taken by the add: a gallery with parts and no numbers on a non-adult source
      // (docs/USAGE.md, "Galleries"). Said out loud before the add instead of surfacing later as a Health count.
      unnumbered: unnumberedOf(raw),
      groups: groupStats(chapters.map((c) => ({ number: c.number, groups: groupsOf(c), scanlator: c.scanlator, publishedAt: c.publishedAt, lang: c.lang, source })), []),
      versions,
      numbering,
      // #531: the server-wide blocks, for the dialog's Prefer and Block. An
      // admin's only, as the admin settings that hold them are.
      ...(actsAsAdmin(req) ? { blockedOnServer: prefs.blocked } : {}),
    };
  });

  app.post('/api/sources/add', async (req, reply) => {
    // A plain cast let anything through: `chapterCount: "abc"` became NaN and quietly meant "all", and a
    // misspelt `chapterFrom` would have meant "oldest". A missing source or sourceId is still the same 400.
    // `alsoFollow` (#49): the other (source, id) pairs the dialog already found for this title, judged
    // server-side once the listing exists and followed when they qualify (lib/autoFollow.ts). Bounded at
    // the candidate cap so the body cannot name more sources than will ever be asked; the strings are
    // bounded as every source id and series id is elsewhere in this file. No search runs for them.
    const b = z.object({
      source: z.string(), sourceId: z.string(), force: z.boolean().optional(),
      visibility: z.enum(['shared','private']).optional(), libraryId: z.string().min(1).max(64).optional(),
      ownerUserId:z.never().optional(), owner_user_id:z.never().optional(),
      chapterCount: z.number().int().positive().optional(), chapterFrom: z.enum(['oldest', 'newest', 'none']).optional(),
      autoUpdate: z.boolean().optional(),
      alsoFollow: z.array(z.object({ source: z.string().min(1).max(200), sourceId: z.string().min(1).max(200) })).max(MAX_AUTO_CANDIDATES).optional(),
      // "Archive the rest slowly" (#117): what the selection leaves is queued for the slow archive.
      archive: z.boolean().optional(),
      // #116: the add dialog's numbering switch. Absent is `auto`, what every caller before v0.49.0 meant.
      numbering: z.enum(['auto', 'source', 'posting_order', 'titles']).optional(),
      // v0.52.0 (#72): add it as a language edition of the series `of` (lib/editions.ts). Codes are checked by the
      // add (canonLang); these bounds only keep the strings strings.
      edition: z.object({
        of: z.string().min(1).max(64), lang: z.string().min(1).max(35).optional(), ofLang: z.string().min(1).max(35).optional(),
      }).optional(),
      // #531: the series' own group prefs, the shape the series route stores.
      scanlatorPrefs: prefsSchema.optional(),
    }).safeParse(req.body ?? {});
    if (!b.success) return reply.code(400).send({ error: 'bad_request' });
    const { source, sourceId, force, chapterCount, chapterFrom, autoUpdate } = b.data;
    if (!source || !sourceId) return reply.code(400).send({ error: 'bad_request' });
    // An edition of a series this viewer may not open is an edition of nothing they can see: the same 404 as
    // asking for that series by id, which says nothing about whether it exists.
    if (b.data.edition && !(await seriesVisible(b.data.edition.of, vc(req)).catch(() => false))) {
      return reply.code(404).send({ error: 'not_found', message: 'That series is not in your library.' });
    }
    // Following stays an admin act. The manual follow route (POST /api/admin/series/:id/sources) and the
    // sheet's unfollow are admin-only, so a member whose add followed two sources could never undo it --
    // and a follower decides what the sweep downloads for everyone. A member's `alsoFollow` is therefore
    // dropped here, before the add, rather than refused: the add itself is theirs to make, and it goes
    // through exactly as if the switch had been off (no judgement, no carrier card). The dialog hides the
    // switch from members; this is the server's half of that.
    const alsoFollow = actsAsAdmin(req) ? b.data.alsoFollow : undefined;
    // ⚠️ Group prefs are admin-only on the series route too, so a member's are
    // dropped like alsoFollow: passing b.data.scanlatorPrefs through unchecked lets
    // a member set a shared series' groups. An empty choice keeps the row NULL (inherit).
    const sp = actsAsAdmin(req) ? b.data.scanlatorPrefs : undefined;
    const scanlatorPrefs = sp && (sp.priority.length || sp.blocked.length || sp.patienceDays !== null) ? sp : undefined;
    // canDownload is now checked for the whole plugin in the preHandler above, including this route.
    if (!sourceAllowedFor(getSource(source), vc(req).maxAgeRating)) return denySource(reply);
    // `wait: false` -- answer once the decision is made and download afterwards. Everything that decides
    // what to tell the caller (disabled, already present, duplicate, no chapters) still happens inline and
    // still gets its proper status code; only the fetching moves behind the reply. The auto-follow runs
    // behind it too, onto the job card: a candidate this viewer may not reach (the age cap, as for the
    // primary above) is reported `unavailable` there rather than refused here, so the rest still go. An
    // admin is exempt from the cap (lib/visibility.ts), so with `alsoFollow` admin-only this guard never
    // fires today; it stays wired because the lib honours it, so the day the switch is offered to a
    // capped account again nothing has to be remembered here.
    const maxAge = vc(req).maxAgeRating;
    const editionScope = b.data.edition ? await scopeForSeries(vc(req),b.data.edition.of,{write:true}) : null;
    if (b.data.edition && !editionScope) return reply.code(404).send({error:'not_found'});
    if (editionScope && ((b.data.visibility && b.data.visibility !== editionScope.visibility)
      || (b.data.libraryId && b.data.libraryId !== editionScope.libraryId))) return reply.code(409).send({error:'edition_scope_conflict'});
    const desiredVisibility = editionScope?.visibility ?? b.data.visibility ?? (await defaultPrivateFor(userIdOf(req)) ? 'private' : 'shared');
    const inferredLibrary = editionScope?.libraryId ?? libraryIdFor(`${getSource(source)?.name ?? ''}/_`, await libraryRows());
    const scope = await resolveAddScope(vc(req), { visibility: desiredVisibility,
      ...(b.data.libraryId ? {libraryId:b.data.libraryId} : desiredVisibility === 'shared' ? {libraryId:inferredLibrary} : {}) });
    const r = await addSeriesFromSource({
      scope, preserveSharedDestination:!b.data.libraryId, source, sourceId, force, chapterCount, chapterFrom, autoUpdate, wait: false,
      alsoFollow, userId: userIdOf(req), req, sourceAllowed: (s) => sourceAllowedFor(getSource(s), maxAge),
      refuseAdultTitle: cappedBelowAdult(req),
      numbering: b.data.numbering,
      ...(b.data.archive ? { archive: { by: userIdOf(req), ctx: vc(req) } } : {}),
      ...(b.data.edition ? { edition: b.data.edition } : {}),
      ...(scanlatorPrefs ? { scanlatorPrefs } : {}),
    });
    if (!r.ok) {
      // ⚠️ The duplicate answer names a series the caller may not be allowed to open: the check behind it
      // is deliberately server-wide (`visibleToAll`), because "is this a duplicate" is a question about
      // the library, not about the viewer. So the title and the source go back as they always have -- that
      // wording is the whole point of the prompt -- but the ID, which is what "Open it" would navigate by,
      // only when this viewer may see that series. `seriesVisible` is the same check every by-id route
      // makes, asked here because this is where the viewer is (#67).
      const seen = r.existing && await seriesVisible(r.existing.id, vc(req)).catch(() => false);
      // A removed edition is visible to nobody; its id goes to an admin, who can put it back (Admin → Library).
      const named = seen || (r.existing?.hidden && actsAsAdmin(req));
      const existing = r.existing && {
        title: r.existing.title, ...(r.existing.source ? { source: r.existing.source } : {}),
        ...(r.existing.lang ? { lang: r.existing.lang } : {}), ...(named ? { id: r.existing.id } : {}),
      };
      // The edition offer names `of` by id, so it goes only where the id would (v0.52.0).
      const edition = r.edition && 'of' in r.edition && seen ? r.edition : undefined;
      return reply.code(r.status).send({ error: r.error, message: r.message, existing, status: r.blockStatus, ...(edition ? { edition } : {}) });
    }
    // Discover's next answers read the library afresh (v0.56.0): the card just added leaves the wall at once.
    libraryChanged();
    // Audited here rather than after the download, so a slow or failing download does not delay the record
    // of who asked for it. What actually landed is the job's business.
    logAudit('download.add', { userId: (req as any).user?.sub, detail: { title: r.title, source, chapters: r.chapters, visibility:scope.visibility, ownerUserId:scope.ownerUserId }, req });
    // The id of the series this add landed on, for "Open in library" (#67) -- gated the same way as the
    // duplicate's above, and for the same reason: an add can answer with a row the caller cannot see (an
    // "already in library" for a series in a library they were not granted). Absent on a fresh download,
    // where no row exists yet; the dialog reads it off the job card instead.
    const seriesId = r.seriesId && await seriesVisible(r.seriesId, vc(req)).catch(() => false) ? r.seriesId : undefined;
    // `nothing` is how the dialog tells "added, chapters will come" from "already in your library": both
    // answer `chapters: 0, started: false`, and before this flag the second wording was the only one.
    // `alreadyHere` is the third of those (#65): nothing was fetched because the library holds it all.
    return {
      ok: true, title: r.title, folder: r.folder, chapters: r.chapters, started: !!r.started, nothing: !!r.nothing,
      ...(seriesId ? { seriesId } : {}), ...(r.alreadyHere === undefined ? {} : { alreadyHere: r.alreadyHere }),
      ...(r.archive ? { archive: r.archive } : {}),
      // The edition this add made (v0.52.0): its language, and its work once linked; on a download, the card says.
      ...(r.edition && !('of' in r.edition) ? { edition: r.edition } : {}),
    };
  });
}
