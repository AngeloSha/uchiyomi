/**
 * The nightly library repair: everything the Health page could only report, done.
 *
 * WHY IT EXISTS
 *   The owner, looking at Admin -> Health on their own server: "do we have any implementations that auto
 *   fix these issues?" The page said "Suspiciously short chapters 14", "Chapter gaps 40", "Chapters that
 *   would not download 183", "Cloudflare solver: 4 sources failed inside it" -- every one of them a finding
 *   with no button behind it, several of them months old. This job is the button, run once a night.
 *
 * WHAT IT WILL AND WILL NOT DO
 *   Five steps, in this order: the solver, page counts, capped download failures, short chapters, gaps.
 *   Each one is either REVERSIBLE (a stamp, a cooldown cleared, a chapter fetched) or PROVABLE (a short
 *   chapter is replaced only when another copy is measurably longer, and marked "this really is two pages"
 *   only when every copy answered and the search found nothing).
 *
 *   ⚠️ It never removes a file, never writes a tombstone, never merges two series and never renumbers a
 *   chapter. Duplicate series and impossible chapter numbers stay one-click actions an admin confirms, by
 *   decision: those four operations are the ones this project cannot undo, and a job that runs while
 *   nobody is watching must not be able to take them. A static test greps this file for the calls that
 *   would (test/repair.int.test.ts, "the nightly cannot delete, merge or renumber anything").
 *
 *   ⚠️ No container access, ever. "Restart the solver" is not available to this process and must not
 *   become available: the app can reset only what it itself remembers about the solver
 *   (resetSolverSessions) and what it wrote into source_health.
 *
 * LOAD
 *   Every step is bounded by a named constant or a documented environment knob, and several steps cost no
 *   network call at all. Per run, at most: REPAIR_COUNT_MAX archives opened on our own disk; one listing
 *   refresh plus at most REPAIR_SHORT_COPIES page lists (one per SOURCE), one search and one download for
 *   each of at most REPAIR_SHORT_MAX short chapters; one search and REPAIR_GAP_CHAPTERS downloads for each
 *   of at most REPAIR_GAPS_MAX series; REPAIR_HUNT_BUDGET searches for the whole run, shared between the
 *   steps but with at most REPAIR_SHORT_HUNT_MAX of them spendable by the short step, so the two hunting
 *   steps cannot starve each other. Every "checked" stamp is written BEFORE the network call it describes,
 *   so a crash mid-step never makes the same series the first thing tomorrow's run does again -- and a
 *   step with no searches left stops rather than stamp a series it cannot search.
 *
 * It is DETACHED from its route, like the sweep, the cleanup and the verify: the work is minutes, and a
 * request that long dies at the reverse proxy while the job keeps going. The route answers `started` with
 * the run's id, the Health page polls GET /api/admin/tasks/repair/status (fed by `repairState.live`, the one
 * object every step reports into), and every run -- nightly or pressed -- is kept in repair_runs
 * (lib/repairRuns.ts). ⚠️ Only a FULL run (no `only`) writes `repairState.lastResult` and
 * server_settings.repair_last_run / repair_last_result: those are the Tasks line and the nightly's schedule,
 * and a one-row Fix pressed at 23:00 used to replace the first and move the second (v0.49.0).
 */
import { join } from 'path';
import { randomUUID } from 'crypto';
import { q, one } from './db';
import { runtime } from './runtime';
import { logAudit } from './audit';
import { containedPath, statOrGone } from './fsGuard';
import { catalogRootUnavailable } from './catalogRootGuard';
import { countPages } from './pageCount';
import { haveNumbers } from './libraryNumbers';
import { atHiddenNumber } from './noticeChapters';
import { specialName } from './specialChapters';
import { numberHiddenNow } from './hiddenChapters';
import { archiveHoles, type ArchiveHoles } from './archiveBoundaries';
import { DL_ROOT, persistScan, setBookDates, setBookMeta } from './library';
import { restampBook } from './partial';
import { isOwnChapterFile, ZEROS } from './chapterFile';
import { downloadChapter, DownloadPreflightError, type DownloadInput, type DownloadPreflight } from './downloader';
import { getSource, withTimeout, type SourceChapter } from './sources';
import { budgetFor } from './sources/budget';
import { resetSolverSessions, solverPing } from './sources/flaresolverr';
import { blockedNow, clearBlock, isDisabled } from './sourceHealth';
import { automaticChapterAllowedFor, automaticCopiesFor, copyToChapter, seriesFollowsSource, type ListingCopy } from './seriesListing';
import { groupsOf, normGroup, type ReleasePrefs } from './releases';
import { effectivePrefsFor, readSeriesPrefs } from './scanlatorPrefs';
import { borrowNamesFor, NAMES_RETRY_MS } from './borrowNames';
import { fillDetailsFromAniList, fillDetailsFromComicVine, fillDetailsFromSources, fillDetailsOn, seriesLackingDetails } from './autoDetails';
import { comicVineLookups } from './comicvineDetails';
import { busyFolders } from './bulkNewest';
import { beginRun, dismissRun, endRun, stopRequested, type RunCard } from './downloadJobs';
import { say } from './said';
import { updateSeries, CHAPTER_RETRY_CAP, LIST_TIMEOUT, seriesIsMonitored, type Landed } from './updater';
import { finishDownloadsOn, REFUSAL_RETRY_CAP, wantQuiet } from './finishDownloads';
import { huntCandidates, huntSource, followHunted, seriesIsAdult, sweepAllowedFor, HUNT_WALL_MS, HUNT_MAX_SOURCES } from './sourceHunt';
import { SOLVER_BUDGET_MS } from './sources/budget';
import { canDownload, finishRunRecord, isFullRun, kindOf, startRunRecord, targetOf, type RunOrigin, type RunStatus, type RunTarget } from './repairRuns';
import { scheduleHealthSummaryRefresh } from './healthSummary';
import { assess, gapsOf, splitAtFloor } from './fill';
// The Health page's own query for "which sources blame the solver", shared rather than copied: the solver
// step clears state only when something is really failing inside the solver, and that must be the same
// question the page answers or the button and the page disagree about whether there is anything to do.
import { solverBlaming, gapsAnswered, plausibleNumbers, measured, shortIsTheNorm, MEASURE_PER_REPORT, type StoredGaps } from './health';
import { longStrip, type PageDim } from './longStrip';
import { visibleToAll } from './visibility';
import { detectDirections } from './readingDirection';
import { withOrigin } from './downloadActivity';
import { standingsOf } from './sourceStanding';
import { folderBusy } from './numbering';

/**
 * Which of the nine steps to run. `only` on the options picks a subset; the nightly runs them all. `groups`
 * and `names` (v0.47.0) do nothing unless an admin has switched them on -- see stepGroups and stepNames -- and
 * neither does `details` (v0.73.0, stepDetails). `directions` (v0.48.0) only reads: it asks MangaDex and AniList which
 * way series read (stepDirections).
 */
export type RepairStep = 'solver' | 'count' | 'failures' | 'short' | 'gaps' | 'groups' | 'names' | 'directions' | 'details';

/** In the order the run takes them, which is also the order a caller's `only` is reported in. */
export const REPAIR_STEPS: readonly RepairStep[] = ['solver', 'count', 'failures', 'short', 'gaps', 'groups', 'names', 'directions', 'details'];

/**
 * An integer knob from the environment, clamped. Out-of-range, unparseable and absent all fall back to the
 * default rather than to zero: a mistyped `REPAIR_COUNT_MAX=two thousand` must not silently switch a step
 * off, which is the failure mode a bare `Number(...) || 0` has.
 */
function envInt(name: string, def: number, lo: number, hi: number): number {
  const n = Number(process.env[name]);
  return Number.isFinite(n) && n > 0 ? Math.min(hi, Math.max(lo, Math.floor(n))) : def;
}

/** How often the nightly runs, counted from the END of the last completed run. server.ts owns the timer. */
export const REPAIR_HOURS = envInt('REPAIR_HOURS', 24, 1, 168);
/**
 * Chapter files whose pages one run counts. 2000 is about a minute of local disk on this install and drains
 * its 30,625 uncounted rows in a fortnight of nights; the point of a cap at all is that the count step runs
 * beside four other steps and must not be able to own the whole night.
 */
export const REPAIR_COUNT_MAX = envInt('REPAIR_COUNT_MAX', 2000, 1, 100_000);
/** Short chapters one run investigates. Each costs the sources up to three page lists and one download. */
export const REPAIR_SHORT_MAX = envInt('REPAIR_SHORT_MAX', 20, 1, 500);
/** Series one run searches other sources for, to fill a gap. Deliberately tiny: each one is a real search. */
export const REPAIR_GAPS_MAX = envInt('REPAIR_GAPS_MAX', 5, 1, 100);
/**
 * Chapters one run may replace with a preferred group's copy (stepGroups). Each is a page list and a whole
 * chapter download from a source, on top of the night's sweep, so the default is small: a library that
 * followed the wrong group for two hundred chapters catches up over a few weeks, not in one night.
 */
export const REPAIR_GROUPS_MAX = envInt('REPAIR_GROUPS_MAX', 10, 1, 200);
/**
 * Chapters one press of "Replace with preferred copies" may replace (#530, stepPreferredCopies): a series page's
 * one-off action, so larger than the nightly's REPAIR_GROUPS_MAX -- a person asked, and is watching -- but still a
 * cap, because each is a page list and a whole chapter download from one source. A series with 208 such chapters
 * takes a few presses, and the confirmation says so before the first.
 */
export const REPAIR_PREFERRED_MAX = envInt('REPAIR_PREFERRED_MAX', 50, 1, 500);
/** How long a chapter whose upgrade was tried, and failed, is left before it is tried again. */
const GROUP_RETRY_DAYS = 7;
/**
 * Series one run may look for a chapter-name donor for (stepNames). Each is up to HUNT_MAX_SOURCES searches
 * and two lookups per candidate judged, all for something cosmetic, so it is kept to a handful a night.
 */
export const REPAIR_NAMES_MAX = envInt('REPAIR_NAMES_MAX', 5, 1, 100);
/**
 * Series one run may ask about their reading direction, per signal (stepDirections). MangaDex answers 100 per
 * request and AniList 50, so the default is at most five and ten requests a night.
 */
export const REPAIR_DIRECTIONS_MAX = envInt('REPAIR_DIRECTIONS_MAX', 500, 1, 5000);
/**
 * Series one run may ask their sources about for a missing description, genres, author or cover (stepDetails,
 * lib/autoDetails.ts). Each is a detail lookup on its own source and on the ones it follows, for something cosmetic,
 * so a library catches up over a few weeks of nights rather than in one. AniList's part is batched and has its own cap.
 */
export const REPAIR_DETAILS_MAX = envInt('REPAIR_DETAILS_MAX', 15, 1, 200);
/**
 * The pause between two series the failures step retries, as the sweep paces itself. Tests set it to 0.
 *
 * envInt cannot serve this one: zero is a legitimate value here and envInt rejects it. ⚠️ A typo must not
 * be read as zero either. This is the one knob that paces requests at the very moment they are riskiest --
 * up to ten series re-checked against a source that has just been refusing us -- and `Number('1.5s') || 0`
 * would silently remove the pause entirely (updater.ts:414 records what one unpaced burst costs: five
 * failures in 74 s, and a 15-minute cooldown escalated to 75).
 */
const REPAIR_PACE_MS = ((): number => {
  const raw = process.env.REPAIR_PACE_MS;
  // An unset knob and one set to nothing (`REPAIR_PACE_MS=`, or a stray space) are the same wish: the
  // default. Only a real number, zero included, turns the pause down.
  if (raw === undefined || !raw.trim()) return 1500;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : 1500;
})();

/** Chapters a gap fetch may download for one series, so one series with a 200-chapter hole is not the night. */
const REPAIR_GAP_CHAPTERS = 20;
/** Searches the WHOLE run may start, shared by the short step, the gap step and the failures retry. */
const REPAIR_HUNT_BUDGET = 5;
/**
 * Of those, the most the SHORT step may spend, so the two hunting steps cannot starve each other.
 *
 * ⚠️ A shared pot alone is not fair when one step runs first. The short step runs before the gap step and
 * hunts once per short series, so a library with five short series spent the whole budget before the gap
 * step -- the headline step, and the one the owner was looking at -- had asked anything. The gap step now
 * keeps at least REPAIR_HUNT_BUDGET - REPAIR_SHORT_HUNT_MAX searches whatever the short step does, and
 * takes the rest when the short step leaves it. Reversing the two step orders would only move the
 * starvation onto the short step; a reserve is the fix that has no victim.
 */
const REPAIR_SHORT_HUNT_MAX = 2;
/** Ledger rows the nightly gives a second chance to. */
const REPAIR_FAILURES_MAX = 100;
/** Series the on-demand "retry this source" re-checks after resetting its ledger rows. */
const REPAIR_RETRY_SERIES = 10;
/** Copies of a short chapter that get asked for their page count, serving copy first. */
const REPAIR_SHORT_COPIES = 3;
/** How many archives the count step opens at once. Local disk, so this is I/O width and nothing else. */
const COUNT_CONCURRENCY = 8;
/** One copy's page list. Raised by budgetFor for a source behind the solver. */
const SHORT_PAGES_MS = 20_000;
/** The listing refresh before a series' short chapters are judged, as the refetch route bounds its own. */
const LISTING_REFRESH_MS = 10_000;
/** How long after a cooldown has lapsed the escalation memory is wiped as well. See the solver step. */
const EXPIRED_BLOCK_HOURS = 24;

/**
 * Every bound above, as the running process has it (env overrides applied), for the Health page: its action
 * rows say "up to 20 chapters, sharing at most 5 searches" and "at most about 12 min" from THESE, so a knob
 * an operator turned is what the page says -- lib/repairEstimate.ts builds the worst case from them.
 */
export const REPAIR_LIMITS = Object.freeze({
  shortMax: REPAIR_SHORT_MAX,
  gapsMax: REPAIR_GAPS_MAX,
  groupsMax: REPAIR_GROUPS_MAX,
  namesMax: REPAIR_NAMES_MAX,
  detailsMax: REPAIR_DETAILS_MAX,
  countMax: REPAIR_COUNT_MAX,
  directionsMax: REPAIR_DIRECTIONS_MAX,
  huntBudget: REPAIR_HUNT_BUDGET,
  shortHuntMax: REPAIR_SHORT_HUNT_MAX,
  gapChapters: REPAIR_GAP_CHAPTERS,
  retrySeries: REPAIR_RETRY_SERIES,
  shortCopies: REPAIR_SHORT_COPIES,
  failuresMax: REPAIR_FAILURES_MAX,
  retryCap: CHAPTER_RETRY_CAP,
  paceMs: REPAIR_PACE_MS,
  pageListMs: SHORT_PAGES_MS,
  listingRefreshMs: LISTING_REFRESH_MS,
  listTimeoutMs: LIST_TIMEOUT,
  huntWallMs: HUNT_WALL_MS,
  huntMaxSources: HUNT_MAX_SOURCES,
  solverBudgetMs: SOLVER_BUDGET_MS,
  expiredBlockHours: EXPIRED_BLOCK_HOURS,
  repairHours: REPAIR_HOURS,
});
/** Skip reasons one run keeps: enough to say why a press did nothing, bounded like the audit's lists. */
const MAX_SKIPS = 20;

/**
 * Fix everything's bounds on the steps it drives (v0.55.0, lib/autofix.ts, `RepairOpts.autofix`): the steps are
 * "uncapped but paced" there -- every short chapter, every series with a gap, every failed chapter of a source that
 * can be asked -- and what bounds them is that run's own time and search budget (AutofixDrive), REPAIR_PACE_MS
 * between series, and these per-target ceilings: files one count step opens, chapters one gap fetch or one re-check
 * downloads per series.
 */
const AUTOFIX_COUNT_MAX = 100_000;
const AUTOFIX_GAP_CHAPTERS = 100;
const AUTOFIX_RECHECK_CHAPTERS = 50;
/** No cap on targets in a driven step: the run's own budget ends it. */
const UNCAPPED = 1_000_000;

export interface RepairOpts {
  /** Run only these steps. Absent (or empty) means all five, in REPAIR_STEPS order. */
  only?: RepairStep[];
  /** Gaps step only: this series alone, and its once-a-day stamp is ignored. */
  seriesId?: string;
  /** Short step only: this chapter alone, and its hunt is forced past the once-a-day stamp. */
  bookId?: string;
  /** Failures step only: this source's ledger rows are reset whatever their age, then its series retried. */
  sourceId?: string;
  /**
   * The Health page's "Fix all issues" (v0.48.3): a person asked for everything, now. The failures step does
   * for EVERY source what one source's Retry now does -- every row back to zero attempts whatever its age, and
   * up to REPAIR_RETRY_SERIES of the series re-checked straight away -- except that it never re-checks on
   * behalf of a source that is cooling down or switched off, and never hunts: the run's search budget is the
   * gaps step's, and spending it here would leave the gaps with nothing. The short and gaps caps stay as they
   * are, because they protect the sources rather than pace the nightly.
   */
  now?: boolean;
  /**
   * Who asked. Absent means NOBODY asked -- the nightly tick -- which is the one case that honours the
   * `repair_enabled` switch. An admin pressing Run now passes their id and the run happens whatever the
   * switch says: the switch exists to stop the server doing this by itself, and nothing here destroys
   * anything, so refusing a deliberate press would be a puzzle with no upside.
   */
  userId?: string | null;
  /**
   * v0.55.0: Fix everything is driving this pass (lib/autofix.ts, through repairForAutofix -- never the route, whose body
   * schema has no such field). The short and gap steps take every target, paced, with the run's own search budget;
   * the gap step also fetches the gap chapters a followed source lists (as Fill now does), skips a series with an
   * impossible chapter number or a renumber waiting, and keeps no once-a-day stamp of its own (the hunt keeps its
   * 24-hour stamp); the failures step resets the rows of every source that can be asked now -- never one that is
   * failing, switched off or cooling down -- and re-checks their series; nothing is audited as a repair.
   */
  autofix?: true;
  /**
   * #530: the series page's "Replace with preferred copies" -- the groups step for `seriesId` alone, over the files
   * the nightly never looks at: those with NO group (stepPreferredCopies). Only POST
   * /api/admin/series/:id/preferred-copies sets it, never the Run now body (its schema has no such field), and it
   * needs `only: ['groups']` and `seriesId`; on its own the groups step ignores both.
   */
  preferredCopies?: true;
}

export interface RepairResult {
  ok: true;
  ms: number;
  /** Echoed when the caller asked for a subset, so the Tasks panel can say which run this was. */
  only?: RepairStep[];
  /** Chapter files whose page count was stamped this run (0 counts as counted: see lib/pageCount.ts). */
  counted: number;
  /** Chapter files still waiting for a count when the run ended. */
  uncounted: number;
  short: {
    /** Short chapters investigated. */
    looked: number;
    /** Replaced with a longer copy from a source that has one. */
    replaced: number;
    /** Proven to be what every source holds, so the Health page stops reporting them. */
    confirmed: number;
    /** Neither: a copy could not be reached, or a download failed. Tomorrow's run tries again. */
    left: number;
  };
  gaps: {
    /** Series looked at. */
    series: number;
    /** Of those, ones where a new source was followed because it brackets the hole. */
    followed: number;
    /** Chapters that landed inside a gap. */
    fetched: number;
    /** Gap chapters no reachable source lists: the honest "nobody has these". */
    unfillable: number;
    /** Gap chapters a followed source already lists, which the ordinary sweep will fetch. */
    sweep: number;
  };
  /**
   * Group upgrades (stepGroups): chapters looked at, replaced with the preferred group's copy, and left
   * (the copy was shorter, did not answer, or would not download). `off` when the switch is off, which is
   * the default, and then nothing was looked at.
   */
  groups: { off?: true; looked: number; replaced: number; left: number };
  /**
   * Chapter names borrowed from another source (stepNames): series looked at, and chapters named. `off` when
   * neither the server nor any series has it switched on, which is the default.
   */
  names: { off?: true; series: number; named: number };
  /**
   * Reading directions (stepDirections): series a service answered for, and ones whose stored direction
   * changed because of it.
   */
  directions: { asked: number; learned: number };
  /**
   * Details filled in (stepDetails, v0.73.0): series asked about -- of AniList, then of their sources -- and series given
   * a description, genres, an author or a cover. `off` when the switch is off, which is the default, and then nothing was
   * asked.
   */
  details: { off?: true; asked: number; filled: number };
  failures: {
    /** Ledger rows put back to zero attempts. */
    reset: number;
    /** Only for an on-demand run against one source. */
    retried?: { series: number; added: number; failed: number };
  };
  solver: {
    /** Whether the in-process solver state was cleared (it answered, and sources were blaming it). */
    reset: boolean;
    /** Sources whose cooldown was cleared because their failure named the solver. */
    unblocked: number;
    /** Cooldowns that lapsed more than a day ago and whose escalation memory was wiped with them. */
    expired: number;
  };
  /** The nightly switch is off and nobody asked for this run. */
  skipped?: 'disabled';
  /** The run ended early: the server is going down, the download disk is at its floor, or an admin pressed Cancel. */
  stopped?: 'shutdown' | 'disk' | 'cancelled';
  /** v0.49.0: how long each step took, in the order they ran. */
  stepMs?: Partial<Record<RepairStep, number>>;
  /**
   * v0.49.0: what a step passed over and why, capped at MAX_SKIPS -- so a press that did nothing says so
   * ("the folder is busy with another download", "the source is cooling down until 14:20") instead of
   * reading as a run that found nothing to do.
   */
  skips?: RepairSkip[];
  /** v0.49.0: this run's id in repair_runs, the same one the run route answered with. */
  run?: string;
}

/** Why a step passed a target over. */
export type RepairSkipWhy =
  | 'folder_busy' | 'not_eligible' | 'no_gaps' | 'source_cooling_down' | 'source_off' | 'solver_down' | 'no_searches_left';

export interface RepairSkip {
  step: RepairStep;
  target?: { seriesId?: string; bookId?: string; sourceId?: string; title?: string; number?: number };
  why: RepairSkipWhy;
  /** When a cooldown ends, for source_cooling_down. */
  until?: string;
  /** not_eligible: gone | confirmed | partial | not_owned | not_short; solver_down: the ping's error. */
  detail?: string;
}

/** What the step is doing with its current target, in the words the Health page translates. */
export type RepairPhase =
  | 'pinging' | 'clearing' | 'counting' | 'rechecking' | 'listing' | 'asking' | 'searching' | 'downloading'
  | 'following' | 'fetching';

/** The one thing the running step is on right now. */
export interface RepairCurrent {
  kind: 'series' | 'chapter' | 'source' | 'solver' | 'files';
  seriesId?: string;
  bookId?: string;
  title?: string;
  number?: number;
  sourceId?: string;
  phase: RepairPhase;
  /** Of the step's planned targets, how many are behind it (files counted, series re-checked). */
  done?: number;
  of?: number;
}

/**
 * The running repair, live (v0.49.0). ONE object, written only through here() / enterStep() / skip() below,
 * and read by both GET /api/admin/tasks/repair/status and the run's card on Library -> Downloads (which gets
 * its step and current series from the same assignments), so the two can never disagree about what the run
 * is doing. `budget`, `shortReserve` and `result` are the very objects repairLibrary works with, not copies:
 * the status route snapshots them.
 */
export interface RepairLive {
  id: string;
  startedAt: number;
  origin: RunOrigin;
  /** Who pressed it; null for the nightly. Never sent -- the route answers `mine`. */
  by: string | null;
  kind: string;
  only: RepairStep[] | null;
  target: RunTarget;
  /** The steps this run takes, in order. */
  steps: RepairStep[];
  step: RepairStep | null;
  stepIndex: number;
  stepStartedAt: number | null;
  stepMs: Partial<Record<RepairStep, number>>;
  /** Per step, how many targets it took on once it had sized itself (chapters, series, files). */
  planned: Partial<Record<RepairStep, number>>;
  current: RepairCurrent | null;
  budget: { left: number } | null;
  /** The short step's view of the budget while it runs (see repairLibrary), and what it started with. */
  shortReserve: { left: number; of: number } | null;
  result: RepairResult | null;
  /** What it touched, by name, for the history row (the audit row carries the same lists). */
  notes?: Notes;
}

/**
 * This process's view of the job, for the Tasks panel and the Health page between polls. The persisted row
 * is the source of truth across a restart; this is what makes "running" answerable at all.
 *
 * `finishedAt` / `lastResult` are the last FULL run's (the Tasks line); `last` is the last run of any kind,
 * which is how a client that pressed a one-row Fix learns that ITS run ended; `nextAt` is when server.ts
 * has the nightly armed for (null outside owned mode).
 */
export const repairState: {
  running: boolean;
  startedAt: number | null;
  finishedAt: number | null;
  lastResult: RepairResult | null;
  live: RepairLive | null;
  last: { id: string; finishedAt: number; status: RunStatus; kind: string } | null;
  nextAt: number | null;
} = { running: false, startedAt: null, finishedAt: null, lastResult: null, live: null, last: null, nextAt: null };

/**
 * A copy of the running repair for GET /api/admin/tasks/repair/status, or null. Copies, so the route can
 * drop a title without touching the run: the counts (the live result, less its timing), the searches the
 * whole run has left -- the pot, less what the short step has spent of its reserve and not yet been charged
 * for (see repairLibrary) -- and whether someone has asked it to stop.
 */
export function repairLiveSnapshot() {
  const live = repairState.live;
  if (!live) return null;
  const { result, budget, shortReserve, notes: _notes, current, target, stepMs, planned: plan, ...rest } = live;
  const spent = shortReserve ? shortReserve.of - shortReserve.left : 0;
  let counts: Omit<RepairResult, 'ms' | 'stepMs' | 'skips' | 'run'> | null = null;
  if (result) {
    const { ms: _ms, stepMs: _s, skips: _k, run: _r, ...c } = result;
    counts = JSON.parse(JSON.stringify(c));
  }
  return {
    ...rest,
    target: { ...target },
    stepMs: { ...stepMs },
    planned: { ...plan },
    current: current ? { ...current } : null,
    counts,
    budget: budget ? { left: Math.max(0, budget.left - spent), of: REPAIR_HUNT_BUDGET } : null,
    shortReserve: shortReserve ? { left: shortReserve.left, of: shortReserve.of } : null,
    skips: (result?.skips ?? []).map((k) => ({ ...k, ...(k.target ? { target: { ...k.target } } : {}) })),
    cancelRequested: stopRequested(activeCard),
  };
}

/** server.ts, whenever it arms the nightly: the Health page and the Tasks row say "next run in 21 h". */
export function setRepairNext(at: number | null): void {
  repairState.nextAt = at;
}

/**
 * The running repair's card in Library -> Downloads (lib/downloadJobs.ts, #82), set by runRepair. Its Cancel is
 * obeyed everywhere a shutdown is: between series, between chapters, between steps -- never mid-write.
 */
let activeCard: RunCard | null = null;

/**
 * Fix everything's hold on the steps it drives (v0.55.0, lib/autofix.ts): when to stop -- its Stop, or its time budget
 * -- the searches its whole run may start, and a listener for what the step is on, for the run's "Now: …". Set by
 * repairForAutofix for one pass, never beside a repair of its own (each refuses the other).
 */
export interface AutofixDrive {
  halt: () => boolean;
  budget: { left: number };
  onCurrent?: (cur: RepairCurrent | null, step: RepairStep | null) => void;
  /**
   * v0.55.1: the sources the pass leaves alone -- cooling down or rate-limited when it began (lib/autofix.ts). Their
   * failed chapters are not reset, and nothing is listed, fetched or hunted through them (UpdateOpts.resting).
   */
  resting?: (sourceId: string) => boolean;
}
let driven: AutofixDrive | null = null;
let drivenStep: RepairStep | null = null;
/** A source the driven pass leaves alone (AutofixDrive.resting); never one outside Fix everything. */
const resting = (sourceId: string): boolean => !!driven?.resting?.(sourceId);
/** updateSeries' share of it, in a driven pass. */
const restingOpt = (): { resting?: (sourceId: string) => boolean } => (driven?.resting ? { resting: driven.resting } : {});

/** Why the run must stop now, if it must: the server going down, someone pressing Cancel, or Fix everything's own stop. */
const halted = (): 'shutdown' | 'cancelled' | null =>
  runtime.stopping ? 'shutdown' : stopRequested(activeCard) || !!driven?.halt() ? 'cancelled' : null;
/** For updateSeries: the chapter loop's own between-chapters check. */
const cancelled = () => stopRequested(activeCard) || !!driven?.halt();

/**
 * THE writer of "what the run is on now": the live object, and the run's card beside it (its `current` is a
 * series, so a chapter or a series target sets it and anything else clears it). Answers the object it set,
 * so a step can move `done` along without a second call.
 */
function here(cur: RepairCurrent | null): RepairCurrent | null {
  const live = repairState.live;
  if (live) live.current = cur;
  if (activeCard) activeCard.current = cur?.seriesId && cur.title ? { id: cur.seriesId, title: cur.title } : undefined;
  driven?.onCurrent?.(cur, drivenStep);
  return cur;
}

/** A step begins: the live object and the card are told together, and the previous step's target goes. */
function enterStep(step: RepairStep, index: number): void {
  const live = repairState.live;
  if (live) {
    live.step = step;
    live.stepIndex = index;
    live.stepStartedAt = Date.now();
  }
  if (activeCard) activeCard.step = step;
  drivenStep = step;
  here(null);
}

/** How many targets a step took on, once it knows. */
function planned(step: RepairStep, n: number): void {
  const live = repairState.live;
  if (live) live.planned[step] = n;
}

/** Why a target was passed over, into the run's own result (the live object reads the same array). */
function skip(r: RepairResult, s: RepairSkip): void {
  const list = (r.skips ??= []);
  if (list.length < MAX_SKIPS) list.push(s);
}

type Log = { info: (m: string) => void; warn: (m: string) => void; error: (m: unknown) => void };

/** Work the post-run scan owes: what landed, so setBookDates/setBookMeta can stamp the rows it mints. */
type Dated = { folder: string; chapters: SourceChapter[]; landed: Landed[] };

/** The lists that go into the audit row, so "what did it actually touch" is answerable without the logs. */
type Notes = { replaced: string[]; confirmed: string[]; followed: string[]; upgraded: string[] };

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** verifyFiles.ts's pool, copied rather than shared because it is four lines and importing a task from a task is worse. */
async function mapLimit<T>(items: T[], limit: number, fn: (t: T) => Promise<void>): Promise<void> {
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) await fn(items[next++]);
  }));
}

/** "1, 3-7, 12" from [1,3,4,5,6,7,12]: how the Health page already writes a set of chapter numbers. */
function rangeText(nums: number[]): string[] {
  const sorted = [...new Set(nums)].sort((a, b) => a - b);
  const out: string[] = [];
  for (let i = 0; i < sorted.length;) {
    let j = i;
    while (j + 1 < sorted.length && sorted[j + 1] === sorted[j] + 1) j++;
    out.push(sorted[i] === sorted[j] ? String(sorted[i]) : `${sorted[i]}-${sorted[j]}`);
    i = j + 1;
  }
  return out;
}

// ── the five steps ──────────────────────────────────────────────────────────────────────────────────────

/**
 * (e) The solver. Costs zero requests to any site.
 *
 * Two different repairs, and only one of them needs the solver to be alive. If the solver answers its ping
 * but sources keep failing INSIDE it, what this process remembers about it is stale: a `cf_clearance`
 * cookie Cloudflare has since rotated is re-sent with every image request until a restart, and an origin
 * stamped unsolvable is not re-solved for hours however healthy it has become. Clearing both, plus the
 * cooldowns those failures earned, is what "restart the solver" used to achieve by accident.
 *
 * The expired-cooldown sweep is unconditional and is not about the solver at all: a block whose
 * `blocked_until` lapsed more than a day ago keeps `status` and `consecutive` set, and `consecutive` is
 * what escalates the NEXT cooldown from 15 minutes to 75. A day of quiet should reset that escalation.
 * ⚠️ A day, not "lapsed at all": a source that refuses us every single night must keep its memory, or the
 * nightly would hand it a clean slate a few hours before it earns the same block again.
 *
 * v0.55.3: with a backup solver, "the solver answers" is at least one of the two answering (solverPing's `ok`): the
 * backup solves what the main cannot, so the cooldowns are worth clearing; the reset clears both solvers' jars.
 */
async function stepSolver(r: RepairResult, log?: Log): Promise<void> {
  here({ kind: 'solver', phase: 'pinging' });
  const ping = await solverPing();
  const blaming = await solverBlaming();
  planned('solver', blaming.length);
  if (ping.ok && blaming.length) {
    here({ kind: 'solver', phase: 'clearing', done: 0, of: blaming.length });
    const cleared = resetSolverSessions();
    r.solver.reset = true;
    for (const id of blaming) {
      await clearBlock(id).catch(() => {});
      r.solver.unblocked++;
    }
    log?.info(`repair: solver answered, ${blaming.length} source(s) blaming it -- cleared ${cleared.sessions} session(s), `
      + `${cleared.unsolvable} unsolvable origin(s) and ${r.solver.unblocked} cooldown(s)`);
  } else if (!ping.ok && blaming.length) {
    // Nothing is cleared while the solver is down: the cookies would be re-earned by a solve that cannot
    // happen, and clearing the cooldowns would send every source straight back at a site it cannot reach.
    // Said in the result as well as the log: "Reset the solver" pressed while it is down did nothing, and
    // the page must be able to say why rather than report a run that found nothing to do.
    skip(r, { step: 'solver', why: 'solver_down', detail: String(ping.error || 'unreachable').slice(0, 200) });
    log?.warn(`repair: the solver is not answering (${ping.error || 'unreachable'}); `
      + `${blaming.length} source(s) blame it and nothing was reset -- this one is for the operator`);
  }
  const expired = await q<{ source_id: string }>(
    `UPDATE source_health SET status = 'ok', consecutive = 0, blocked_until = NULL, updated_at = now()
      WHERE blocked_until < now() - ($1 || ' hours')::interval AND status <> 'ok'
      RETURNING source_id`, [String(EXPIRED_BLOCK_HOURS)],
  ).catch(() => []);
  r.solver.expired = expired.length;
}

/**
 * (a) Page counts. Costs zero requests to any site: every read is of our own disk.
 *
 * `lib_books.pages` is stamped when somebody opens a chapter, so on this install 30,625 of 43,253 rows had
 * never been counted -- which is why the short-chapter check could only ever see the chapters people had
 * already read. This walks the queue newest file first (the partial index in lib/migrate.ts is that exact
 * order), opens each archive through cbzPages and stamps the answer.
 *
 * ⚠️ `AND pages = 0` on the UPDATE. Between the SELECT and the write, a reader can open the very chapter
 * being counted and stamp a count of their own from the same file -- and theirs is the fresher fact. The
 * guard is what makes this job a filler of blanks rather than a writer of counts.
 * ⚠️ `page_dims` is never touched here. It is a cache of every page's WIDTH AND HEIGHT, which this step
 * does not measure; writing it from a page count would tell the reader a 40-page chapter is 40 pages of
 * unknown size and take out every layout decision the reader makes.
 */
async function stepCount(r: RepairResult, opts: RepairOpts, log?: Log): Promise<void> {
  // ⚠️ NOT FROM A ROOT THAT IS NOT THERE. The stamp is for good (only a changed mtime clears it), and `pages = 0` with
  // a stamp is what Health's Chapter files card lists as a file nobody can open. A root that cannot be opened, holds
  // nothing, or holds only what a sweep wrote onto a bare mount point -- a network share or removable drive that isn't
  // mounted -- would have every chapter in the queue stamped 0 and listed as broken once it is back. Its rows are left
  // for a night the root is there (lib/catalogRootGuard.ts), and said. Reintroduce by counting every row: "the nightly
  // page count with the library root missing" in libraryRootGone.int.test.ts finds the library's chapters stamped.
  // The roots are asked BEFORE the batch is picked, and a root that is not there is left out of the batch itself, as
  // the fingerprint and page-hash passes leave it: picked from the newest rows first, a root that is down with that
  // many waiting would fill every night's batch and starve the root that is there. Reintroduce by choosing the batch
  // first: "a root that is not there does not starve the one that is" in catalogRootGuard.int.test.ts counts nothing.
  const down = new Map<string, string>();
  const waiting = await q<{ root: string }>(
    'SELECT DISTINCT root FROM lib_books WHERE pages = 0 AND pages_checked_at IS NULL AND pruned_at IS NULL');
  for (const { root } of waiting) {
    const why = await catalogRootUnavailable(root);
    if (why) down.set(root, why);
  }
  for (const [root, why] of down) log?.warn(`repair: ${root} cannot be read (${why}) -- is the volume mounted? Its chapter files were not counted`);
  const rows = await q<{ id: string; root: string; file: string }>(
    `SELECT id, root, file FROM lib_books
      WHERE pages = 0 AND pages_checked_at IS NULL AND pruned_at IS NULL AND root <> ALL($2::text[])
      ORDER BY mtime DESC LIMIT $1`, [opts.autofix ? AUTOFIX_COUNT_MAX : REPAIR_COUNT_MAX, [...down.keys()]],
  );
  planned('count', rows.length);
  const cur = here({ kind: 'files', phase: 'counting', done: 0, of: rows.length })!;
  await mapLimit(rows, COUNT_CONCURRENCY, async (b) => {
    if (halted()) return;
    // A path that escapes its root is not a chapter to count; it is something for the health page. Left
    // unstamped as well as uncounted, exactly as the verify task leaves it out of `checked`.
    const abs = containedPath(b.root, b.file);
    if (!abs || down.has(b.root)) { cur.done!++; return; }
    // A file that is not there is still stamped 0 (lib/pageCount.ts); one the server may not look at (EACCES, an I/O
    // error: statOrGone) says nothing about its pages, and is left for a night it can be read. Reintroduce by counting
    // it: "the nightly page count does not stamp a chapter in a folder it may not read" in libraryRootGone.int.test.ts.
    if (typeof (await statOrGone(abs)) === 'string') { cur.done!++; return; }
    const pages = await countPages(abs);
    const done = await q(
      'UPDATE lib_books SET pages = $1, pages_checked_at = now() WHERE id = $2 AND pages = 0 RETURNING id',
      [pages, b.id],
    ).catch(() => []);
    if (done.length) r.counted++;
    cur.done!++;
  });
  const left = await one<{ n: number }>(
    `SELECT count(*)::int AS n FROM lib_books WHERE pages = 0 AND pages_checked_at IS NULL AND pruned_at IS NULL`,
  ).catch(() => null);
  r.uncounted = left?.n ?? 0;
  if (r.counted) log?.info(`repair: ${r.counted} chapter file(s) counted, ${r.uncounted} still to count`);
}

/**
 * (d) Download failures that hit the retry cap. Costs zero requests by itself; the retry costs a sweep.
 *
 * A chapter that failed CHAPTER_RETRY_CAP times is never attempted again by the sweep, which is right on
 * the night it happens and wrong a week later: live, 169 of the 183 parked rows were "page 1: 404; page 2:
 * 429" against one site during one bad evening. So the nightly puts the oldest of them back to zero
 * attempts and lets the sweep's own budget decide when to try them -- a second chance after the site has
 * calmed down, not a retry storm.
 *
 * With `sourceId` (the Health page's "Retry now" on one source) the age rule is dropped -- a person is
 * asking about this source, now -- and the run goes further: it re-checks up to REPAIR_RETRY_SERIES of the
 * affected series straight away. Not while that source is in a cooldown or switched off, because then the
 * retry would be a guaranteed second refusal and a second strike with it.
 */
async function stepFailures(r: RepairResult, opts: RepairOpts, budget: { left: number }, pending: Dated[], log?: Log): Promise<RepairResult['stopped']> {
  if (opts.autofix) return failuresDriven(r, pending, log);
  // "Fix all issues": every source's rows, as each source's Retry now would (see RepairOpts.now).
  const wide = !!opts.now && !opts.sourceId;
  // ⚠️ `first_at = COALESCE(first_at, at)` in all three (v0.49.0). `at` is the LAST attempt -- the ledger
  // bumps it on every failure (lib/chapterFailures.ts) -- and this reset moves it to now, so the Health
  // page's "failing since" used to become "today" the moment anyone pressed Retry now. first_at keeps the
  // first failure; a row from before the column existed takes its `at` as the best answer there is.
  // Reintroduce by dropping it from the UPDATE: "Retry now keeps when the chapter first failed" in
  // repair.int.test.ts finds first_at null and "since" today.
  const reset = opts.sourceId
    ? await q<{ series_id: string; source_id: string }>(
        `UPDATE chapter_failures SET attempts = 0, first_at = COALESCE(first_at, at), at = now()
          WHERE source_id = $1 RETURNING series_id, source_id`, [opts.sourceId])
    : wide
    ? await q<{ series_id: string; source_id: string }>(
        `UPDATE chapter_failures f SET attempts = 0, first_at = COALESCE(f.first_at, f.at), at = now()
          WHERE (f.series_id, f.number) IN (SELECT series_id, number FROM chapter_failures ORDER BY at ASC)
          RETURNING f.series_id, f.source_id`)
    : await q<{ series_id: string; source_id: string }>(
        `UPDATE chapter_failures f SET attempts = 0, first_at = COALESCE(f.first_at, f.at), at = now()
          WHERE (f.series_id, f.number) IN (
            SELECT series_id, number FROM chapter_failures
             WHERE attempts >= $1 AND at < now() - interval '7 days'
             ORDER BY at ASC LIMIT $2)
          RETURNING f.series_id, f.source_id`, [CHAPTER_RETRY_CAP, REPAIR_FAILURES_MAX]);
  r.failures.reset = reset.length;
  if (r.failures.reset) log?.info(`repair: ${r.failures.reset} capped chapter failure(s) given another chance`);
  if (!reset.length || (!opts.sourceId && !wide)) return undefined;

  // Why a source cannot be asked now, if it cannot: in a cooldown (and until when), or switched off. The
  // answer goes into the run's skips, so "Retry now" on a source that is cooling down says so rather than
  // reading as a retry that found nothing.
  const refusal = async (src: string): Promise<RepairSkip | null> => {
    const blocked = await blockedNow(src).catch(() => null);
    if (blocked) {
      return {
        step: 'failures', target: { sourceId: src }, why: 'source_cooling_down',
        ...(blocked.blocked_until ? { until: new Date(blocked.blocked_until).toISOString() } : {}),
      };
    }
    if (await isDisabled(src).catch(() => false)) return { step: 'failures', target: { sourceId: src }, why: 'source_off' };
    return null;
  };

  if (opts.sourceId) {
    const no = await refusal(opts.sourceId);
    if (no) {
      skip(r, no);
      log?.info(no.why === 'source_off'
        ? `repair: ${opts.sourceId} is switched off; its ledger was reset but nothing was re-checked`
        : `repair: ${opts.sourceId} is in a cooldown; its ledger was reset but nothing was re-checked yet`);
      return undefined;
    }
  }

  // The same two refusals, per source, when the run is for every source: a series is re-checked only for a
  // failing source that can be asked now. Its rows are reset regardless, so the sweep tries them once the
  // source is back. Reintroduce by re-checking every series: "Fix all never asks a source that is switched off"
  // in repair.int.test.ts sees it asked.
  const askable = new Map<string, boolean>();
  const canAsk = async (src: string): Promise<boolean> => {
    if (!askable.has(src)) {
      const no = await refusal(src);
      // One skip per source that could not be asked, not one per row it would have re-checked.
      if (no) skip(r, no);
      askable.set(src, !no);
    }
    return askable.get(src)!;
  };
  const wanted: string[] = [];
  for (const row of reset) {
    if (wanted.length >= REPAIR_RETRY_SERIES) break;
    if (wanted.includes(row.series_id)) continue;
    if (!wide || await canAsk(row.source_id)) wanted.push(row.series_id);
  }
  const rows = await q<{ id: string; folder: string; title: string }>(
    // Not an unmonitored series (auto_update off): its rows are reset like any other, but nothing is fetched for it.
    `SELECT s.id, s.folder, s.title FROM lib_series s WHERE s.id = ANY($1) AND s.auto_update AND ${visibleToAll('s')}`, [wanted],
  ).catch(() => []);
  const folders = new Map(rows.map((s) => [s.id, s.folder]));
  const titles = new Map(rows.map((s) => [s.id, s.title]));
  planned('failures', wanted.length);
  let series = 0, added = 0, failed = 0;
  let stopped: RepairResult['stopped'];
  for (const [i, id] of wanted.entries()) {
    { const h = halted(); if (h) { stopped = h; break; } }
    const folder = folders.get(id);
    if (!folder) continue;
    if (folderBusy(folder)) {
      skip(r, { step: 'failures', target: { seriesId: id, title: titles.get(id) }, why: 'folder_busy' });
      continue;
    }
    here({ kind: 'series', seriesId: id, title: titles.get(id), phase: 'rechecking', done: i, of: wanted.length });
    series++;
    busyFolders.add(folder);
    try {
      // Never hunting for "Fix all": its search budget belongs to the gaps step, which runs after this one.
      const up = await updateSeries(id, 10, { hunt: wide ? false : budget, cancelled, unattended: true, folderHeld: true });
      added += up.added;
      failed += up.failed;
      if (up.added && up.folder && up.chapters?.length) pending.push({ folder: up.folder, chapters: up.chapters, landed: up.landed });
      if (up.diskFull) { stopped = 'disk'; break; }
    } catch (e: any) {
      if (e?.diskFull) { stopped = 'disk'; break; }
      log?.warn(`repair: re-checking ${id} after the reset threw: ${(e as Error)?.message || e}`);
    } finally {
      busyFolders.delete(folder);
    }
    if (REPAIR_PACE_MS) await sleep(REPAIR_PACE_MS);
  }
  r.failures.retried = { series, added, failed };
  return stopped;
}

/**
 * The failures step as Fix everything drives it (v0.55.0): the rows of every source that can be asked now -- usable:
 * loaded, switched on, not cooling down, and not failing at the chapter list, the pages or the images (a source
 * failing there was Replaced in that run's sources phase, and a reset would only send three more requests per
 * chapter to a site that is refusing) -- go back to zero attempts, and every series behind them is re-checked, paced,
 * downloading up to AUTOFIX_RECHECK_CHAPTERS, never hunting (the run's searches are the gap step's). The rest wait:
 * their rows clear when their chapter lands, by the sweep or by a source a later run finds.
 * Reintroduce by resetting every source's rows: "the failures step resets only the sources that can be asked" in
 * autofix.int.test.ts finds the failing source's row reset.
 * v0.55.1: nor a source the run leaves alone (AutofixDrive.resting: rate-limited now), and the re-checks list and
 * fetch through none of them. Reintroduce by dropping `resting` here: "a 429 failure is not retried by the run" in
 * autofix.int.test.ts finds its row reset.
 */
async function failuresDriven(r: RepairResult, pending: Dated[], log?: Log): Promise<RepairResult['stopped']> {
  const ledger = await q<{ source_id: string }>('SELECT DISTINCT source_id FROM chapter_failures').catch(() => []);
  const standing = await standingsOf(ledger.map((x) => x.source_id)).catch(() => new Map());
  const askable = ledger.map((x) => x.source_id).filter((id) => standing.get(id) === 'usable' && !resting(id));
  if (!askable.length) return undefined;
  const reset = await q<{ series_id: string }>(
    `UPDATE chapter_failures SET attempts = 0, first_at = COALESCE(first_at, at), at = now()
      WHERE source_id = ANY($1::text[]) RETURNING series_id`, [askable]);
  r.failures.reset = reset.length;
  const ids = [...new Set(reset.map((x) => x.series_id))];
  const rows = await q<{ id: string; folder: string; title: string }>(
    `SELECT s.id, s.folder, s.title FROM lib_series s WHERE s.id = ANY($1) AND s.auto_update AND ${visibleToAll('s')} ORDER BY s.title`, [ids],
  ).catch(() => []);
  planned('failures', rows.length);
  let series = 0, added = 0, failed = 0;
  let stopped: RepairResult['stopped'];
  for (const [i, s] of rows.entries()) {
    { const h = halted(); if (h) { stopped = h; break; } }
    if (folderBusy(s.folder)) continue;
    here({ kind: 'series', seriesId: s.id, title: s.title, phase: 'rechecking', done: i, of: rows.length });
    series++;
    busyFolders.add(s.folder);
    try {
      const up = await updateSeries(s.id, AUTOFIX_RECHECK_CHAPTERS, { hunt: false, cancelled, unattended: true, folderHeld: true, ...restingOpt() });
      added += up.added;
      failed += up.failed;
      if (up.added && up.folder && up.chapters?.length) pending.push({ folder: up.folder, chapters: up.chapters, landed: up.landed });
      if (up.diskFull) { stopped = 'disk'; break; }
    } catch (e: any) {
      if (e?.diskFull) { stopped = 'disk'; break; }
      log?.warn(`repair: re-checking ${s.id} after the reset threw: ${(e as Error)?.message || e}`);
    } finally {
      busyFolders.delete(s.folder);
    }
    if (REPAIR_PACE_MS) await sleep(REPAIR_PACE_MS);
  }
  r.failures.retried = { series, added, failed };
  return stopped;
}

/** One short chapter's row, joined to what the download needs. */
type ShortBook = {
  id: string; series_id: string; number: number; pages: number; root: string; file: string; source_id: string | null;
  title: string; folder: string; summary: string | null; author: string | null; genres: string[] | null;
  web: string | null; status: string | null;
  /** The reader's and Health's page-size cache (lib_books.page_dims), read by longStrip(): null until measured. */
  page_dims: PageDim[] | null;
  /** The chapter's titles, read by specialName(): its own name, the file's title, the listing's for its number. */
  chapter_name: string | null; book_title: string | null; listed_title: string | null;
};

/** The hunt verdicts that PROVE nothing else has this chapter. `cooldown` is silence, not an answer. */
const PROOF_WHY = new Set(['no_candidate', 'no_copy', 'off', 'cap']);

/**
 * Why a short chapter was left as it is, or what was done, and when -- `lib_books.short_result` (v0.49.0).
 * The Health row says "tried today 03:12: 3 sources asked, 2 answered -- no longer copy" from it, which is
 * the question every greyed-or-not row used to leave open. An UPDATE of one column, never a delete.
 */
type ShortWhy =
  | 'replaced' | 'confirmed' | 'no_longer_copy' | 'source_silent' | 'hunt_cooldown' | 'no_searches' | 'hunt_off' | 'download_failed';
const noteShort = (bookId: string, res: { why: ShortWhy; asked: number; answered: number; best: number; hunt: string }) =>
  q('UPDATE lib_books SET short_result = $2::jsonb WHERE id = $1',
    [bookId, JSON.stringify({ at: new Date().toISOString(), ...res })]).catch(() => {});

/**
 * Why the chapter a person pressed Fix on is not one the step will look at: one read, answered in the skip's
 * `detail` so the row can say it. The candidate query's own rules, in the order a person would check them.
 */
async function whyNotShort(bookId: string): Promise<string> {
  const b = await one<{ id: string; file: string; root: string | null; number: number; pages: number; gone: boolean; confirmed: boolean; partial: boolean; page_dims: PageDim[] | null; folder: string }>(
    `SELECT b.id, b.file, b.root, b.number::float8 AS number, b.pages, b.pruned_at IS NOT NULL AS gone,
            b.short_confirmed_at IS NOT NULL AS confirmed, b.missing_pages IS NOT NULL AS partial, b.page_dims, s.folder
       FROM lib_books b JOIN lib_series s ON s.id = b.series_id AND ${visibleToAll('s')}
      WHERE b.id = $1`, [bookId],
  ).catch(() => null);
  if (!b || b.gone) return 'gone';
  if (b.confirmed) return 'confirmed';
  // The chapter sweep re-fetches placeholder pages (up to 10 a night); a replacement here would race it.
  if (b.partial) return 'partial';
  const n = Number(b.number);
  if (b.pages < 1 || b.pages > 2 || n !== Math.floor(n)) return 'not_short';
  // A chapter stitched into long strips is the chapter, not a failed download (lib/longStrip.ts, v0.60.1).
  if (longStrip(await measured(b, { left: 1 }))) return 'not_short';
  return 'not_owned';
}

/**
 * (b) Suspiciously short chapters: a whole-numbered chapter that turned out to be one or two images.
 *
 * Live, these are two different things wearing one label. Childhood Friend of the Zenith 33, 39 and 42 are
 * the same 520 kB notice image from one CDN -- a failed download that looks like a chapter. Eleceed 215 is
 * a single 8 MB long strip, which is what that series IS. Nothing in the database can tell them apart, and
 * a job that guessed would either leave the broken ones or overwrite the real ones.
 *
 * So it asks. One copy per SOURCE the series still follows, serving source first, up to
 * REPAIR_SHORT_COPIES of them, is asked for its page list -- a page count, before anything is downloaded
 * and without a byte of the chapter being fetched. Then:
 *   - a copy with MORE pages than what is on disk wins, and only then is anything downloaded;
 *   - every copy answering "two or fewer", with none of them throwing or skipped, and a search that found
 *     no other source, is a PROOF that the chapter really is two pages: stamped, and the Health page stops
 *     reporting it;
 *   - anything else is left for tomorrow, because uncertainty is not a finding.
 *
 * ⚠️ Owned files only (`root = DL_ROOT` and the name the downloader would have written). A chapter in
 * somebody's read library is not ours to replace -- a re-fetch could not even land on the same row, since
 * rows are keyed on (root, file) -- so those get the "It's fine" chip and nothing else.
 * ⚠️ Replace iff `count > book.pages`, decided BEFORE the download. Reintroduce by dropping that test:
 * "a shorter copy never replaces a longer one" in repair.int.test.ts finds the file rewritten.
 * ⚠️ Reading progress and bookmarks are untouched. A reader who "finished" the two-page notice keeps their
 * completed mark on the twelve-page chapter; USAGE.md says so, because the alternative is this job
 * silently re-opening chapters people had closed.
 */
async function stepShort(r: RepairResult, opts: RepairOpts, budget: { left: number }, notes: Notes, log?: Log): Promise<RepairResult['stopped']> {
  // An unmonitored series (auto_update off) is left out of the unattended pass; a Fix pressed on one of its chapters
  // (`opts.bookId`) is a person asking, and still runs. So is a series whose chapters are mostly this short (#495,
  // health.ts shortIsTheNorm): Health does not report them, so the nightly does not hunt longer copies of them either.
  // ⚠️ The two file names are chapterFileNames (lib/chapterFile.ts: plain, and with leading zeros) in SQL, which is
  // safe only because `b.number = floor(b.number)` is in the same WHERE: the cast to int is exact for a
  // whole number and nothing else. A file under any other name is somebody's own copy, not ours.
  const cap = opts.bookId ? REPAIR_SHORT_MAX : opts.autofix ? UNCAPPED : REPAIR_SHORT_MAX;
  const rows0 = await q<ShortBook>(
    `SELECT b.id, b.series_id, b.number::float8 AS number, b.pages, b.root, b.file, b.source_id, b.page_dims,
            s.title, s.folder, s.summary, s.author, s.genres, s.web, s.status,
            b.chapter_name, b.title AS book_title, sl.title AS listed_title
       FROM lib_books b JOIN lib_series s ON s.id = b.series_id AND ${visibleToAll('s')}
       LEFT JOIN series_listing sl ON sl.series_id = b.series_id AND sl.number = b.number
      WHERE b.pages BETWEEN 1 AND 2 AND b.number = floor(b.number)
        AND b.pruned_at IS NULL AND b.short_confirmed_at IS NULL AND b.missing_pages IS NULL
        AND b.root = $1 AND b.file IN (s.folder || '/Chapter ' || (b.number::int)::text || '.cbz',
                       s.folder || '/Chapter ' || lpad((b.number::int)::text, greatest(${ZEROS}, length((b.number::int)::text)), '0') || '.cbz')
        AND NOT ${atHiddenNumber('b')}
        ${opts.bookId ? 'AND b.id = $3' : 'AND s.auto_update'}
        ${opts.bookId ? '' : `AND NOT ${shortIsTheNorm('b')}`}
      ORDER BY b.mtime DESC LIMIT $2`,
    // Ten times the cap: long strips are dropped below BEFORE the cap applies (see there).
    opts.bookId ? [DL_ROOT, REPAIR_SHORT_MAX, opts.bookId] : [DL_ROOT, Math.min(cap * 10, UNCAPPED)],
  );
  // And then asked again in TypeScript, of the real function. The SQL above is the bound (it is what makes
  // the LIMIT mean "twenty candidates"); this is the answer. If the two ever disagree -- a rename of the
  // downloader's layout, a locale that formats a number differently -- this one wins, and it fails in the
  // safe direction: a chapter skipped, never somebody's read-library file replaced.
  // ...and a chapter titled as a special (a Q&A, a giveaway, an author's note) is short on purpose: Health leaves it out
  // (lib/specialChapters.ts), so the unattended pass does too, rather than hunting other sources for a longer copy that
  // does not exist. A Fix pressed on one is a person asking, and still runs.
  const named = rows0.filter((b) => isOwnChapterFile(b.file, b.folder, Number(b.number))
    && (opts.bookId || !specialName(Number(b.number), b.chapter_name, b.book_title, b.listed_title)));
  // ...and a chapter stitched into one or two long strips is left alone (v0.60.1, found in Squeaks72's fork): that is
  // what the series IS, not a failed download -- the rule Health has reported by since v0.55.10 (lib/longStrip.ts), which
  // this step never asked. So the nightly hunted other sources for intact webtoon chapters Health no longer showed, and
  // replaced them with any copy that had more pages: a site that slices the strip, possibly another group's. Measured as
  // Health measures (the cache, else the file, at most MEASURE_PER_REPORT reads a run; an unmeasured chapter answers no
  // and stays a candidate), and dropped BEFORE the cap: filtered after it, long strips -- which stay candidates forever --
  // could hold every one of the nightly's REPAIR_SHORT_MAX slots. Reintroduce by dropping the `longStrip` test: "the
  // repair leaves a chapter stitched into long strips alone" in repair.int.test.ts finds it hunted.
  const measuring = { left: MEASURE_PER_REPORT };
  const books: ShortBook[] = [];
  for (const b of named) {
    if (books.length >= cap) break;
    if (!longStrip(await measured(b, measuring))) books.push(b);
  }
  planned('short', books.length);
  if (!books.length) {
    // A person pressed Fix on this one chapter and the step will not touch it: say why, or the press reads
    // as a run that found nothing wrong.
    if (opts.bookId) skip(r, { step: 'short', target: { bookId: opts.bookId }, why: 'not_eligible', detail: await whyNotShort(opts.bookId) });
    return undefined;
  }

  // Grouped by series, because the listing refresh and the busy hold are per series, not per chapter.
  const bySeries = new Map<string, ShortBook[]>();
  for (const b of books) {
    if (!bySeries.has(b.series_id)) bySeries.set(b.series_id, []);
    bySeries.get(b.series_id)!.push(b);
  }

  let stopped: RepairResult['stopped'];
  series: for (const [seriesId, rows] of bySeries) {
    { const h = halted(); if (h) { stopped = h; break; } }
    const unattended = !opts.bookId;
    if (unattended && !(await seriesIsMonitored(seriesId))) continue;
    const folder = rows[0].folder;
    // Somebody else is already downloading into this folder (a series-page fetch, a Fetch newest run).
    // Two writers on one path is a lost file and a rate-limit strike each; this one simply waits a night.
    // Reintroduce the silent `continue`: "a Fix on a chapter whose folder is busy says so" finds no skip.
    if (folderBusy(folder)) {
      skip(r, {
        step: 'short', why: 'folder_busy',
        target: { seriesId, title: rows[0].title, ...(opts.bookId ? { bookId: opts.bookId, number: Number(rows[0].number) } : {}) },
      });
      continue;
    }
    here({ kind: 'series', seriesId, title: rows[0].title, phase: 'listing' });
    const adultRule = await sweepAllowedFor(await seriesIsAdult(seriesId).catch(() => false));
    // Never a source Fix everything leaves alone (v0.55.1, AutofixDrive.resting): no page list asked, no hunt there.
    const allowed = (id: string) => adultRule(id) && !resting(id);
    // The sources this series is actually followed on -- the primary pair plus series_sources, exactly as
    // listingAlternates builds it (lib/updater.ts). A listing row's source is trusted only while the
    // series still follows it: a copy left behind by a source somebody unfollowed is not ours to ask.
    const primary = await one<{ source_id: string | null }>('SELECT source_id FROM lib_series WHERE id = $1', [seriesId]).catch(() => null);
    const followed = new Set<string>(
      (await q<{ source_id: string }>('SELECT source_id FROM series_sources WHERE series_id = $1', [seriesId]).catch(() => [])).map((x) => x.source_id),
    );
    if (primary?.source_id) followed.add(primary.source_id);

    // The source/permission reads above awaited. Recheck at the claim boundary so a user job that reserved the
    // folder meanwhile wins; folderHeld below is permission to cross only our own mark.
    if (folderBusy(folder)) {
      skip(r, {
        step: 'short', why: 'folder_busy',
        target: { seriesId, title: rows[0].title, ...(opts.bookId ? { bookId: opts.bookId, number: Number(rows[0].number) } : {}) },
      });
      continue;
    }
    busyFolders.add(folder);
    try {
      // The listing the copies come from is as old as the last sweep, and a source that has since fixed a
      // broken chapter would not be noticed. `maxNew: 0` downloads nothing: it is a listing refresh, the
      // same one the refetch route does, under the same kind of wall so a dead source costs ten seconds.
      await withTimeout(updateSeries(seriesId, 0, { ...restingOpt(), unattended, folderHeld: true }), LISTING_REFRESH_MS).catch(() => {});

      for (const book of rows) {
        { const h = halted(); if (h) { stopped = h; break series; } }
        if (unattended && !(await seriesIsMonitored(seriesId))) continue series;
        r.short.looked++;
        const at = (phase: RepairPhase, sourceId?: string) => here({
          kind: 'chapter', seriesId, bookId: book.id, title: book.title, number: Number(book.number), phase,
          ...(sourceId ? { sourceId } : {}), done: r.short.looked - 1, of: books.length,
        });
        const abs = join(book.root, book.file);
        const listing = await one<{ title: string | null; copies: ListingCopy[] }>(
          'SELECT title, copies FROM series_listing WHERE series_id = $1 AND number = $2::real', [seriesId, book.number],
        ).catch(() => null);
        const ranked = (await automaticCopiesFor(seriesId, listing?.copies ?? []))
          .filter((c) => followed.has(c.source))
          // The copy this file came from first: it is the one that can be compared against what is on disk
          // without any numbering question at all, and it is the one most likely to have been fixed.
          .sort((a, b) => Number(b.source === book.source_id) - Number(a.source === book.source_id));
        // ⚠️ One ask per SOURCE, not per listing entry. `series_listing.copies` is EVERY copy of the
        // number, including two scanlation groups on one site, so slicing the raw list could spend all
        // three asks on one source and leave a whole followed source unasked -- and then call the chapter
        // "confirmed short at the source" on the strength of a source that was never asked. Deduped
        // first, the cap means three SOURCES; the sort has already put the best copy of each one first.
        const bySource = new Map<string, ListingCopy>();
        for (const c of ranked) if (!bySource.has(c.source)) bySource.set(c.source, c);
        const copies = [...bySource.values()].slice(0, REPAIR_SHORT_COPIES);
        // A copy we chose not to ask has said nothing, and silence is never a proof. With the follower limit
        // this is rare (a series follows three sources unless an admin allows more), but "rare" is not "cannot", and the
        // chapter being left for tomorrow is the harmless end of that.
        const unasked = bySource.size - copies.length;

        let answered = 0;
        /**
         * Page lists really requested, for short_result's "3 sources asked, 2 answered". Counted past the guards:
         * a source switched off or in a cooldown was not asked, and read as asked-and-silent it sends an admin
         * to the wrong site. Reintroduce by counting before ask(): "a source in a cooldown is silence, not an
         * answer" in repair.int.test.ts finds two asked.
         */
        let asked = 0;
        /** A page count, or null when the source was not asked or did not answer -- which ends any proof. */
        const ask = async (chapter: SourceChapter): Promise<number | null> => {
          const sourceId = chapter.source ?? '';
          const src = getSource(sourceId);
          // The chapter's own source answers to the follow, not to the adult rule (v0.55.9, as #177's chosen copy):
          // a clean series on an extension marked NSFW had a short chapter nobody would ever ask about again.
          if (!src || !(sourceId === book.source_id ? !resting(sourceId) : allowed(sourceId))) return null;
          // An archive chapter's page count exists only inside the archive the source serves whole. Asking for a page
          // list would be a failure, and reading the empty answer as "this chapter really is short" would confirm
          // truncation that never happened: silence, like every other unanswered chapter.
          if (src.archive) return null;
          if (await isDisabled(sourceId).catch(() => false)) return null;
          if (await blockedNow(sourceId).catch(() => null)) return null;
          if (unattended && !(await seriesIsMonitored(seriesId))) return null;
          if (!(await automaticChapterAllowedFor(seriesId, chapter))) return null;
          // Everything above is a cheap filter. Re-read follow, blocklist, unattended state and health in one
          // last check immediately beside the outbound page-list call; a preference/unfollow race must not
          // become an "asked but silent" source either.
          if (await repairCopyPreflight(seriesId, chapter, unattended, false, book.source_id)()) return null;
          asked++;
          try {
            // Nothing is reported to source_health from here. A page list asked on our own initiative must
            // never be what puts a source into a cooldown: the sweep's own failures are that signal.
            const urls = await withTimeout(src.getPageUrls(chapter.sourceId), budgetFor(src, SHORT_PAGES_MS));
            // ⚠️ An EMPTY list is silence, not an answer of "zero pages". No site serves a zero-page
            // chapter, but every HTML engine returns [] rather than throwing when what it parsed was not
            // the reader page at all -- a Cloudflare interstitial, a moved domain's 404, a theme change
            // (mangathemesia.ts, madara.ts). Counted as an answer, a parse failure would be the whole
            // proof that a chapter "really is two pages", and the nightly would never look at it again.
            return urls.length || null;
          } catch {
            return null;
          }
        };

        let best = book.pages;
        let bestChapter: SourceChapter | null = null;
        let silent = unasked > 0;
        for (const c of copies) {
          const chapter = copyToChapter(c, { number: book.number, title: listing?.title ?? null });
          at('asking', c.source);
          const n = await ask(chapter);
          if (n === null) { silent = true; continue; }
          answered++;
          if (n > best) { best = n; bestChapter = chapter; }
        }

        // Nothing the series already follows has more than we do: ask whether any other site does. With
        // `bookId` the hunt is forced past its once-a-day stamp -- a person pressed Fix on this chapter.
        let huntWhy: string = 'skipped';
        // Whether the hunt below had a search to spend: a spent budget and a once-a-day stamp both come
        // back from it as `cooldown`, and the row should say which ("no searches left tonight" is not
        // "searched too recently").
        const couldSearch = budget.left > 0;
        if (!bestChapter) {
          if (unattended && !(await seriesIsMonitored(seriesId))) continue series;
          at('searching');
          const h = await huntSource(seriesId, book.number, {
            allowed, budget, reason: 'short_chapter', force: !!opts.bookId,
            ...(unattended ? { admit: () => seriesIsMonitored(seriesId) } : {}),
          });
          huntWhy = h.why;
          if (h.followed) notes.followed.push(`${book.title} -> ${h.followed.source}`);
          if (h.chapter?.source) {
            at('asking', h.chapter.source);
            const n = await ask(h.chapter);
            if (n === null) silent = true;
            else { answered++; if (n > best) { best = n; bestChapter = h.chapter; } }
          }
        }
        if (unattended && !(await seriesIsMonitored(seriesId))) continue series;
        const result = (why: ShortWhy) => noteShort(book.id, { why, asked, answered, best, hunt: huntWhy });

        if (bestChapter) {
          if (unattended && !(await seriesIsMonitored(seriesId))) continue series;
          at('downloading', bestChapter.source);
          const done = await replaceShort(book, bestChapter, abs, opts, notes, log, unattended);
          if (done === 'paused') continue series;
          await result(done === true ? 'replaced' : 'download_failed');
          if (done === 'disk') { stopped = 'disk'; break series; }
          if (done) { r.short.replaced++; continue; }
          r.short.left++;
          continue;
        }
        // ⚠️ PROVEN, or nothing. Every copy answered, none was skipped or threw, at least one really did
        // answer, and the search came back with no other source at all. A `cooldown` from the hunt means
        // it did not look, which is exactly the thing a proof cannot be built on.
        if (!silent && answered > 0 && PROOF_WHY.has(huntWhy)) {
          await q('UPDATE lib_books SET short_confirmed_at = now() WHERE id = $1', [book.id]).catch(() => {});
          await result('confirmed');
          r.short.confirmed++;
          notes.confirmed.push(`${book.title} ch ${book.number}`);
          log?.info(`repair: "${book.title}" ch ${book.number} really is ${book.pages} page(s) -- every copy agrees`);
        } else {
          // Left for tomorrow, and the row says which of the four reasons it was. Reintroduce by dropping
          // this write: "a short chapter left unfixed records when and why" finds the column null.
          await result(silent || !answered ? 'source_silent'
            : huntWhy === 'off' ? 'hunt_off'
            : huntWhy === 'cooldown' ? (couldSearch ? 'hunt_cooldown' : 'no_searches')
            : 'no_longer_copy');
          r.short.left++;
        }
      }
    } finally {
      busyFolders.delete(folder);
    }
    // Uncapped when Fix everything drives it, so paced between series as the failures step is.
    if (opts.autofix && REPAIR_PACE_MS) await sleep(REPAIR_PACE_MS);
  }
  return stopped;
}

/**
 * Write the longer copy over the short one and stamp the row. `true` when the file changed.
 *
 * `downloadChapter({ replace: true })` writes through writeAtomic and only ever lands a COMPLETE chapter
 * (lib/downloader.ts, pinned by partialChapter.test.ts), so there is no window in which the short file is
 * gone and the long one has not arrived -- which is why this needs none of the refetch route's set-aside
 * dance and nothing is ever tombstoned here. A copy that arrives nearly whole is offered as a hold, and it
 * is taken only when it still beats what is on disk and the source did not refuse us.
 */
async function replaceShort(
  book: ShortBook, chapter: SourceChapter, abs: string, opts: RepairOpts, notes: Notes, log: Log | undefined,
  unattended: boolean,
): Promise<boolean | 'disk' | 'paused'> {
  const via = chapter.source!;
  const meta: DownloadInput['meta'] = {
    series: book.title, summary: book.summary ?? undefined, author: book.author ?? undefined,
    genres: book.genres ?? undefined, url: book.web ?? undefined, status: book.status ?? undefined,
  };
  const preflight = repairCopyPreflight(book.series_id, chapter, unattended, false, book.source_id);
  let missing: number[] = [];
  try {
    if (unattended && !(await seriesIsMonitored(book.series_id))) return 'paused';
    if (!(await automaticChapterAllowedFor(book.series_id, chapter))) return false;
    const landed = await downloadChapter(
      { sourceId: via, seriesFolder: book.folder, chapter, meta },
      { replace: true, preflight },
    );
    if (!landed) return false;
  } catch (e: any) {
    if (e instanceof DownloadPreflightError) return e.reason === 'paused' ? 'paused' : false;
    if (e?.diskFull) return 'disk';
    const hold = e?.partial;
    // A refusal (403/429) is the site saying no, and a chapter saved from a refusal would be a shorter
    // file dressed up as progress. `blockStatus` is set only when the SOURCE is at fault.
    if (!hold || e?.blockStatus || hold.pages <= book.pages) {
      // Not kept, so its entry in the downloads ends now rather than after HOLD_MS as a download still running,
      // as replaceWithGroup's below (v0.49.1). Reintroduce by dropping it: "a copy the short step does not keep"
      // in repair.int.test.ts finds it active.
      hold?.drop?.();
      return false;
    }
    if (!(await automaticChapterAllowedFor(book.series_id, chapter))) { hold.drop?.(); return false; }
    try {
      // A shortfall may itself put the source into cooldown. That must stop the next request, but it must
      // not discard the already-downloaded, useful partial; re-check every write-time authority except the
      // health consequence of this same request.
      await hold.write(repairCopyPreflight(book.series_id, chapter, unattended, true, book.source_id));
    } catch (writeError) {
      hold.drop?.();
      if (writeError instanceof DownloadPreflightError) return writeError.reason === 'paused' ? 'paused' : false;
      throw writeError;
    }
    missing = hold.missing;
  }
  // restampBook is the only writer of `pages` on the REPLACE path: the count that decided to download
  // came from the source's page list, and the count that gets stored has to come from the bytes that
  // landed. (The count step writes `pages` too, but only into a blank row -- `AND pages = 0` -- from a
  // file nobody had measured; the two never write the same row for the same reason.)
  await restampBook(book.id, abs, missing, { source: via, scanlator: chapter.scanlator, chapterId: chapter.sourceId });
  const now = await one<{ pages: number }>('SELECT pages FROM lib_books WHERE id = $1', [book.id]);
  const readers = await one<{ n: number }>('SELECT count(*)::int AS n FROM read_progress WHERE book_id = $1', [book.id]).catch(() => null);
  await logAudit('book.short_fixed', {
    userId: opts.userId ?? null,
    detail: {
      bookId: book.id, seriesId: book.series_id, title: book.title, number: book.number,
      from: book.source_id, to: via, pages: [book.pages, now?.pages ?? 0],
      ...(missing.length ? { missing_pages: missing.length } : {}),
      // How many people have a reading position in this chapter. Their progress is deliberately untouched,
      // and this is the number that says how many were affected by the page count changing under them.
      readers: readers?.n ?? 0,
    },
  });
  notes.replaced.push(`${book.title} ch ${book.number} (${book.pages} -> ${now?.pages ?? 0})`);
  log?.info(`repair: "${book.title}" ch ${book.number}: ${book.pages} -> ${now?.pages ?? 0} pages from ${via}`
    + (missing.length ? ` (${missing.length} page(s) still missing)` : ''));
  return true;
}

type GroupBook = ShortBook & { scanlator: string; copies: ListingCopy[]; own_prefs: boolean };

/**
 * (f) Group upgrades: swap a chapter for the copy your preferred scanlation group released, once it exists.
 *
 * #81 (Wolf92s): "pull from several sources so you get your favourite group". Most of that already worked --
 * a series follows up to three sources, the group ranking chooses across all of them, and a new chapter
 * waits up to its patience for a ranked group. What did not: once the wait was over the chapter was taken
 * from whoever had it, and when the preferred group's copy turned up a day later it was never looked at
 * again, because what is on disk is never replaced by the sweep. This step is that second look. @Squeaks72's
 * #93 tried it by SOURCE; it is done here by GROUP, which is what #81 asks for, and under the rules that
 * PR's review set:
 *
 *   - OFF unless an admin switches it on (`server_settings.group_upgrade`). It replaces files on disk.
 *   - Owned files only: the download root and the downloader's own filename, as the short step (and
 *     `lib_books.source_id` is NOT that test -- setBookMeta stamps it on files in both roots).
 *   - Never a shorter copy: the preferred copy's page list is counted BEFORE anything is downloaded, and
 *     fewer pages than the file on disk means no. A one-page "chapter removed" notice from the right group
 *     is exactly what this rule is for. And never a partial copy, whatever it would beat.
 *   - Only a file whose group is KNOWN and ranks below a group the preferences name. A file with no group
 *     could already be the preferred group's, and "unranked beats unranked" would re-fetch the library.
 *   - Never a chapter someone picked a copy for by hand (`picked_at`), a deleted one, one with pages missing
 *     (the sweep's completion pass owns those), or one in a series no longer updated.
 *   - The busy-folder hold, a listing refresh first, and a series is skipped when it did not answer.
 *   - REPAIR_GROUPS_MAX downloads a night; a chapter whose attempt failed waits GROUP_RETRY_DAYS.
 *   - restampBook afterwards, so pages, source and group describe the new file, and an audit row per swap.
 *
 * Reading progress and bookmarks stay, as with the short step: the file is written over the same row.
 */
async function stepGroups(r: RepairResult, opts: RepairOpts, notes: Notes, log?: Log): Promise<RepairResult['stopped']> {
  // #530's one-off press is a different question about different files, asked of one series, and it is not the
  // nightly's to switch off: somebody pressed it (see stepPreferredCopies). Reintroduce by dropping this branch:
  // "the happy path" in preferredCopies.int.test.ts finds the switch-off answer and nothing replaced.
  if (opts.preferredCopies) return opts.seriesId ? stepPreferredCopies(r, opts, opts.seriesId, notes, log) : undefined;
  const on = await one<{ on: boolean }>('SELECT group_upgrade AS "on" FROM server_settings WHERE id = 1').catch(() => null);
  if (!on?.on) { r.groups.off = true; return undefined; }

  const rows0 = await q<GroupBook>(
    `SELECT b.id, b.series_id, b.number::float8 AS number, b.pages, b.root, b.file, b.source_id, b.scanlator,
            s.title, s.folder, s.summary, s.author, s.genres, s.web, s.status,
            (s.scanlator_prefs IS NOT NULL) AS own_prefs, l.copies
       FROM lib_books b
       JOIN lib_series s ON s.id = b.series_id AND s.auto_update AND ${visibleToAll('s')}
       JOIN series_listing l ON l.series_id = b.series_id AND l.number = b.number
      WHERE b.root = $1 AND b.pruned_at IS NULL AND b.missing_pages IS NULL AND b.picked_at IS NULL
        AND b.pages > 0 AND btrim(COALESCE(b.scanlator, '')) <> '' AND NOT ${atHiddenNumber('b')}
        AND (b.upgrade_tried_at IS NULL OR b.upgrade_tried_at < now() - make_interval(days => $2))
      ORDER BY b.mtime DESC LIMIT 2000`,
    [DL_ROOT, GROUP_RETRY_DAYS],
  ).catch(() => [] as GroupBook[]);

  // The preferences per series, read once each: the series' own when it has any, the server's otherwise.
  const prefsOf = new Map<string, ReleasePrefs>();
  const prefsFor = async (b: GroupBook) => {
    let p = prefsOf.get(b.series_id);
    if (!p) { p = await effectivePrefsFor(b.own_prefs ? await readSeriesPrefs(b.series_id) : null); prefsOf.set(b.series_id, p); }
    return p;
  };
  /** A listing copy's groups, as the release rules read them (`scanlator` is nullable there). */
  const groupsOfCopy = (c: ListingCopy) => groupsOf({ groups: c.groups, scanlator: c.scanlator ?? undefined });
  /** The best copy on offer whose group outranks the file's, or null. Followed sources only, never blocked, never external. */
  const betterCopy = (b: GroupBook, copies: ListingCopy[], prefs: ReleasePrefs, followed: Set<string> | null): ListingCopy | null => {
    const blocked = new Set(prefs.blocked.map(normGroup));
    const priority = prefs.priority.map(normGroup).filter((k) => k && !blocked.has(k));
    const rankOf = (groups: string[]) => Math.min(Infinity, ...groups.map((g) => priority.indexOf(normGroup(g))).filter((i) => i >= 0));
    const held = rankOf(groupsOf({ scanlator: b.scanlator }));
    let best: ListingCopy | null = null;
    let bestRank = held;
    for (const c of copies ?? []) {
      if (followed && !followed.has(c.source)) continue;
      if (c.pages === 0) continue; // an external link cannot be downloaded
      const keys = groupsOfCopy(c).map(normGroup);
      if (!keys.length || keys.every((k) => blocked.has(k))) continue;
      const rank = rankOf(groupsOfCopy(c));
      if (rank < bestRank) { best = c; bestRank = rank; }
    }
    return best;
  };

  // The candidates, in TypeScript as well as in SQL: the downloader's own filename, and a better group on offer.
  const candidates: GroupBook[] = [];
  for (const b of rows0) {
    if (candidates.length >= REPAIR_GROUPS_MAX) break;
    if (!isOwnChapterFile(b.file, b.folder, Number(b.number))) continue;
    const open = await automaticCopiesFor(b.series_id, b.copies ?? []);
    if (betterCopy(b, open, await prefsFor(b), null)) candidates.push(b);
  }
  if (!candidates.length) return undefined;

  const bySeries = new Map<string, GroupBook[]>();
  for (const b of candidates) {
    if (!bySeries.has(b.series_id)) bySeries.set(b.series_id, []);
    bySeries.get(b.series_id)!.push(b);
  }

  let stopped: RepairResult['stopped'];
  series: for (const [seriesId, rows] of bySeries) {
    { const h = halted(); if (h) { stopped = h; break; } }
    if (!(await seriesIsMonitored(seriesId))) continue;
    const folder = rows[0].folder;
    if (folderBusy(folder)) continue;
    const allowed = await sweepAllowedFor(await seriesIsAdult(seriesId).catch(() => false));
    const primary = await one<{ source_id: string | null }>('SELECT source_id FROM lib_series WHERE id = $1', [seriesId]).catch(() => null);
    const followed = new Set<string>(
      (await q<{ source_id: string }>('SELECT source_id FROM series_sources WHERE series_id = $1', [seriesId]).catch(() => [])).map((x) => x.source_id),
    );
    if (primary?.source_id) followed.add(primary.source_id);

    if (folderBusy(folder)) continue;
    busyFolders.add(folder);
    try {
      // The listing is as old as the last sweep: refreshed first, so the copy judged is one the sources list
      // now. A series whose refresh did not come back is left for tomorrow -- a stale listing is how a copy
      // a site has since taken down would be "the preferred group's version".
      const refreshed = await withTimeout(updateSeries(seriesId, 0, { unattended: true, folderHeld: true }), LISTING_REFRESH_MS).catch(() => null);
      if (!refreshed || refreshed.outcome !== 'ok') {
        if (refreshed?.outcome !== 'paused') r.groups.left += rows.length;
        continue;
      }
      for (const book of rows) {
        { const h = halted(); if (h) { stopped = h; break series; } }
        if (!(await seriesIsMonitored(seriesId))) continue series;
        r.groups.looked++;
        await q('UPDATE lib_books SET upgrade_tried_at = now() WHERE id = $1', [book.id]).catch(() => {});
        const listing = await one<{ title: string | null; copies: ListingCopy[] }>(
          'SELECT title, copies FROM series_listing WHERE series_id = $1 AND number = $2::real', [seriesId, book.number],
        ).catch(() => null);
        prefsOf.delete(seriesId);
        const open = listing ? await automaticCopiesFor(seriesId, listing.copies) : [];
        const copy = listing && betterCopy(book, open, await prefsFor(book), followed);
        // The preferred group's copy is the copy the sweep would choose, on a source the series follows (betterCopy
        // takes `followed`): as #177's chosen copy it answers to the follow, not to the adult rule (v0.55.9).
        if (!copy) { r.groups.left++; continue; }
        const chapter = copyToChapter(copy, { number: book.number, title: listing!.title });
        const count = await pageCount(chapter, (s) => s === copy.source || allowed(s), seriesId, copy.source);
        // ⚠️ Decided BEFORE the download: never a shorter copy, and silence is not a yes.
        // Reintroduce by dropping the page test: "a shorter copy never replaces a longer one" in
        // groupUpgrade.int.test.ts finds the notice written over the chapter.
        if (count === null || count < book.pages) {
          r.groups.left++;
          if (count !== null) log?.info(`repair: "${book.title}" ch ${book.number}: ${copy.scanlator ?? copy.source} has ${count} page(s) to our ${book.pages}; kept`);
          continue;
        }
        const done = await replaceWithGroup(book, chapter, copy, opts, notes, log);
        if (done === 'paused') continue series;
        if (done === 'disk') { stopped = 'disk'; break series; }
        if (done) r.groups.replaced++;
        else r.groups.left++;
      }
    } finally {
      busyFolders.delete(folder);
    }
  }
  return stopped;
}

/**
 * The page count of one copy, or null when it was not asked or did not answer -- the short step's `ask`, for
 * the group step. Never reported to source_health: a page list asked on our own initiative must not be what
 * puts a source into a cooldown. An EMPTY list is silence, not zero pages (see stepShort).
 */
async function pageCount(
  chapter: SourceChapter, allowed: (s: string) => boolean, seriesId?: string, own: string | null = null,
): Promise<number | null> {
  const sourceId = chapter.source ?? '';
  const src = getSource(sourceId);
  if (!src || !allowed(sourceId)) return null;
  if (src.archive) return null; // no page list to ask for: see the same guard in stepShort
  if (await isDisabled(sourceId).catch(() => false)) return null;
  if (await blockedNow(sourceId).catch(() => null)) return null;
  if (seriesId && !(await seriesIsMonitored(seriesId))) return null;
  if (seriesId && !(await automaticChapterAllowedFor(seriesId, chapter))) return null;
  try {
    if (seriesId) {
      // The checks above are early filters. This one sits beside getPageUrls so an unfollow, block or
      // auto-update toggle during the earlier awaits wins before the source sees the request.
      const reason = await repairCopyPreflight(seriesId, chapter, true, false, own)();
      if (reason) return null;
    }
    const urls = await withTimeout(src.getPageUrls(chapter.sourceId), budgetFor(src, SHORT_PAGES_MS));
    return urls.length || null;
  } catch {
    return null;
  }
}

/** Write the preferred group's copy over the file, whole or not at all, and stamp and audit it. */
async function replaceWithGroup(
  book: GroupBook, chapter: SourceChapter, copy: ListingCopy, opts: RepairOpts, notes: Notes, log?: Log,
): Promise<boolean | 'disk' | 'paused'> {
  const via = copy.source;
  const meta: DownloadInput['meta'] = {
    series: book.title, summary: book.summary ?? undefined, author: book.author ?? undefined,
    genres: book.genres ?? undefined, url: book.web ?? undefined, status: book.status ?? undefined,
  };
  const preflight = repairCopyPreflight(book.series_id, chapter, true, false, via);
  try {
    if (!(await seriesIsMonitored(book.series_id))) return 'paused';
    if (!(await automaticChapterAllowedFor(book.series_id, chapter))) return false;
    // writeAtomic underneath: the file on disk is untouched until the new one is entirely there. A copy
    // that arrives short is offered as a hold (e.partial) and REFUSED here -- a partial is a downgrade.
    const landed = await downloadChapter(
      { sourceId: via, seriesFolder: book.folder, chapter, meta },
      { replace: true, preflight },
    );
    if (!landed) return false;
  } catch (e: any) {
    // Refused, so its entry in the downloads ends now, as not kept: left open it waited out downloadActivity's
    // HOLD_MS as a download still running (the v0.49.0 fix in downloadWithFallback, missed here). Reintroduce by
    // dropping it: "a short copy the upgrade refuses" in groupUpgrade.int.test.ts finds it active.
    e?.partial?.drop?.();
    if (e instanceof DownloadPreflightError) return e.reason === 'paused' ? 'paused' : false;
    if (e?.diskFull) return 'disk';
    return false;
  }
  const abs = join(book.root, book.file);
  const group = groupsOf({ groups: copy.groups, scanlator: copy.scanlator ?? undefined }).join(' & ') || copy.scanlator || undefined;
  // A restamp that throws must not take the rest of the night's repair with it: the new file is whole on
  // disk, and the count step re-measures a row whose numbers are stale.
  try {
    await restampBook(book.id, abs, [], { source: via, scanlator: group, chapterId: copy.sourceId });
  } catch (e) {
    log?.warn(`repair: "${book.title}" ch ${book.number} was replaced but could not be restamped: ${(e as Error)?.message || e}`);
  }
  const now = await one<{ pages: number }>('SELECT pages FROM lib_books WHERE id = $1', [book.id]);
  const readers = await one<{ n: number }>('SELECT count(*)::int AS n FROM read_progress WHERE book_id = $1', [book.id]).catch(() => null);
  await logAudit('book.group_upgraded', {
    userId: opts.userId ?? null,
    detail: {
      bookId: book.id, seriesId: book.series_id, title: book.title, number: book.number,
      from: { source: book.source_id, group: book.scanlator }, to: { source: via, group },
      pages: [book.pages, now?.pages ?? 0], readers: readers?.n ?? 0,
    },
  });
  // A file with no group is #530's (stepPreferredCopies), and "( -> Good Scans)" read as a bug in the audit row.
  const held = book.scanlator || 'no group';
  notes.upgraded.push(`${book.title} ch ${book.number} (${held} -> ${group})`);
  log?.info(`repair: "${book.title}" ch ${book.number}: ${held} -> ${group} from ${via}`);
  return true;
}

// ── #530: replace chapters that have no group with a preferred group's copy, one series, on request ──────────

type NoGroupBook = GroupBook & { source_chapter_id: string | null; waiting: boolean };

/**
 * The files of one series that #530's action may look at: the group step's rules (stepGroups' query, read it
 * first) with the group test turned round -- a file whose group is EMPTY, and whose source is known, because the
 * question asked of each is what that source lists for the number. `waiting` is a failed attempt younger than
 * GROUP_RETRY_DAYS, counted apart so the confirmation can say why it is not in the number.
 */
async function noGroupRows(seriesId: string): Promise<NoGroupBook[]> {
  return q<NoGroupBook>(
    `SELECT b.id, b.series_id, b.number::float8 AS number, b.pages, b.root, b.file, b.source_id, b.scanlator,
            b.source_chapter_id,
            (b.upgrade_tried_at IS NOT NULL AND b.upgrade_tried_at >= now() - make_interval(days => $3)) AS waiting,
            s.title, s.folder, s.summary, s.author, s.genres, s.web, s.status,
            (s.scanlator_prefs IS NOT NULL) AS own_prefs, l.copies
       FROM lib_books b
       JOIN lib_series s ON s.id = b.series_id AND ${visibleToAll('s')}
       JOIN series_listing l ON l.series_id = b.series_id AND l.number = b.number
      WHERE b.series_id = $2 AND b.root = $1 AND b.pruned_at IS NULL AND b.missing_pages IS NULL AND b.picked_at IS NULL
        AND b.pages > 0 AND btrim(COALESCE(b.scanlator, '')) = '' AND b.source_id IS NOT NULL AND NOT ${atHiddenNumber('b')}
      ORDER BY b.number`,
    [DL_ROOT, seriesId, GROUP_RETRY_DAYS],
  ).catch(() => [] as NoGroupBook[]);
}

/**
 * The preferred group's copy that may replace a file with no group, or null. All three of #530's conditions, each
 * of which is what keeps stepGroups' reason for skipping these files true:
 *
 *   1. The file's OWN source lists the number with no group either (the copy the file was written from when the
 *      stamp names it, otherwise every copy that source lists). A file whose source names a group, or whose source
 *      no longer lists the number at all, may well BE the preferred group's copy, stamped before groups were.
 *   2. The replacement comes from a DIFFERENT source. Its own source's copies are the evidence for condition 1,
 *      never the replacement: a second post of the number on the same site is not "a source that names groups".
 *   3. Its group is one the preferences RANK (not blocked). "Unranked beats unranked" is the re-download of the
 *      whole library the nightly's rule exists to prevent; a named but unranked group is no better than no name.
 *
 * `all` is the listing's copies as stored (condition 1 reads the file's own source even where the release rules
 * would now refuse it); `open` is what may be fetched automatically (automaticCopiesFor), which the replacement is
 * taken from. `followed`, when given, holds it to the sources the series follows, as stepGroups' betterCopy.
 */
export function preferredCopyFor(
  book: { source_id: string | null; source_chapter_id?: string | null },
  all: ListingCopy[], open: ListingCopy[], prefs: ReleasePrefs, followed: Set<string> | null,
): ListingCopy | null {
  if (!book.source_id) return null;
  const groupsOfCopy = (c: ListingCopy) => groupsOf({ groups: c.groups, scanlator: c.scanlator ?? undefined });
  const mine = (all ?? []).filter((c) => c.source === book.source_id);
  const exact = book.source_chapter_id ? mine.filter((c) => c.sourceId === book.source_chapter_id) : [];
  const judged = exact.length ? exact : mine;
  // ⚠️ Condition 1. Silence is not "no group": a source that does not list the number says nothing about the file.
  // Reintroduce by dropping `!judged.length ||` or the `some`: "a file whose source names a group, or no longer lists
  // it, is not touched" in preferredCopies.int.test.ts finds chapter 6 or chapter 2 replaced.
  if (!judged.length || judged.some((c) => groupsOfCopy(c).length > 0)) return null;
  const blocked = new Set(prefs.blocked.map(normGroup));
  const priority = prefs.priority.map(normGroup).filter((k) => k && !blocked.has(k));
  const rankOf = (groups: string[]) => Math.min(Infinity, ...groups.map((g) => priority.indexOf(normGroup(g))).filter((i) => i >= 0));
  let best: ListingCopy | null = null;
  let bestRank = Infinity;
  for (const c of open ?? []) {
    if (c.source === book.source_id) continue; // condition 2
    if (followed && !followed.has(c.source)) continue;
    if (c.pages === 0) continue; // an external link cannot be downloaded
    const keys = groupsOfCopy(c).map(normGroup);
    if (!keys.length || keys.every((k) => blocked.has(k))) continue;
    // Condition 3: an unranked group's rank is Infinity, which never beats the Infinity `bestRank` starts at.
    const rank = rankOf(groupsOfCopy(c));
    if (rank < bestRank) { best = c; bestRank = rank; }
  }
  return best;
}

/** The sources a series follows: its own, and every follower. */
async function followedBy(seriesId: string): Promise<Set<string>> {
  const primary = await one<{ source_id: string | null }>('SELECT source_id FROM lib_series WHERE id = $1', [seriesId]).catch(() => null);
  const followed = new Set<string>(
    (await q<{ source_id: string }>('SELECT source_id FROM series_sources WHERE series_id = $1', [seriesId]).catch(() => [])).map((x) => x.source_id),
  );
  if (primary?.source_id) followed.add(primary.source_id);
  return followed;
}

/** What a press would do, before it is pressed: GET /api/admin/series/:id/preferred-copies. */
export interface PreferredCopiesPlan {
  /** Chapters a press would try, at most `max` of them per press. */
  chapters: number;
  /** Their numbers, ascending. */
  numbers: number[];
  /** Chapters that qualify but whose last attempt failed less than GROUP_RETRY_DAYS ago. */
  waiting: number;
  /** REPAIR_PREFERRED_MAX: how many one press takes. */
  max: number;
  /** The series' updates are paused: nothing is replaced in a series no longer updated (stepGroups' rule). */
  paused: boolean;
  /** Whether the series' preferences rank any group at all; without one there is nothing to prefer. */
  ranked: boolean;
}

/**
 * The dry run: the stored listing, the stored preferences, nothing asked of any source. The press refreshes the
 * listing first and asks again of every chapter, so its count can only be this or smaller.
 */
export async function preferredCopiesPlan(seriesId: string): Promise<PreferredCopiesPlan> {
  const own = await one<{ own: boolean }>('SELECT (scanlator_prefs IS NOT NULL) AS own FROM lib_series WHERE id = $1', [seriesId]).catch(() => null);
  const prefs = await effectivePrefsFor(own?.own ? await readSeriesPrefs(seriesId) : null);
  const blocked = new Set(prefs.blocked.map(normGroup));
  const ranked = prefs.priority.some((g) => { const k = normGroup(g); return !!k && !blocked.has(k); });
  const paused = !(await seriesIsMonitored(seriesId));
  const plan: PreferredCopiesPlan = { chapters: 0, numbers: [], waiting: 0, max: REPAIR_PREFERRED_MAX, paused, ranked };
  if (!ranked) return plan;
  const followed = await followedBy(seriesId);
  for (const b of await noGroupRows(seriesId)) {
    if (!isOwnChapterFile(b.file, b.folder, Number(b.number))) continue;
    const open = await automaticCopiesFor(seriesId, b.copies ?? []);
    if (!preferredCopyFor(b, b.copies ?? [], open, prefs, followed)) continue;
    if (b.waiting) plan.waiting++;
    else plan.numbers.push(Number(b.number));
  }
  plan.chapters = plan.numbers.length;
  return plan;
}

/**
 * (f, on request) #530: "Replace with preferred copies" on a series page. Some sources never name a group, so every
 * chapter fetched from them has none, and stepGroups -- rightly, for the nightly -- never looks at a file with no
 * group. This is the same replacement, pressed by an admin for one series, for the files that are provably not a
 * preferred copy already (preferredCopyFor's three conditions). Everything else is stepGroups' own, in its order:
 *
 *   - Owned files only (the download root and the downloader's file name), never a picked, deleted, page-missing or
 *     hidden chapter, never in a series whose updates are paused.
 *   - REPAIR_PREFERRED_MAX a press; a chapter whose attempt failed waits GROUP_RETRY_DAYS, and every attempt is
 *     stamped (`upgrade_tried_at`) BEFORE it is made.
 *   - The busy-folder hold, a listing refresh first (a series that does not answer is left as it is), and every
 *     chapter judged again on the fresh listing and the preferences as they are now.
 *   - The page count before the download: never a shorter copy, and silence is not a yes.
 *   - replaceWithGroup to write, restamp and audit, which is the downloader's whole-or-nothing replace.
 *
 * It ignores the `group_upgrade` switch: that switch stops the SERVER from replacing files by itself, and this runs
 * only because somebody pressed it, exactly as a pressed repair ignores `repair_enabled`.
 */
async function stepPreferredCopies(
  r: RepairResult, opts: RepairOpts, seriesId: string, notes: Notes, log?: Log,
): Promise<RepairResult['stopped']> {
  if (!(await seriesIsMonitored(seriesId))) return undefined;
  const own = await one<{ own: boolean }>('SELECT (scanlator_prefs IS NOT NULL) AS own FROM lib_series WHERE id = $1', [seriesId]).catch(() => null);
  const prefsNow = async () => effectivePrefsFor(own?.own ? await readSeriesPrefs(seriesId) : null);
  let prefs = await prefsNow();
  const followed = await followedBy(seriesId);
  // The candidates on the stored listing, as the dry run counts them, less the ones waiting out a failure.
  const take: NoGroupBook[] = [];
  for (const b of await noGroupRows(seriesId)) {
    if (take.length >= REPAIR_PREFERRED_MAX) break;
    if (b.waiting || !isOwnChapterFile(b.file, b.folder, Number(b.number))) continue;
    const open = await automaticCopiesFor(seriesId, b.copies ?? []);
    if (preferredCopyFor(b, b.copies ?? [], open, prefs, followed)) take.push(b);
  }
  planned('groups', take.length);
  if (!take.length) return undefined;
  const { folder, title } = take[0];
  if (folderBusy(folder)) {
    skip(r, { step: 'groups', target: { seriesId, title }, why: 'folder_busy' });
    r.groups.left += take.length;
    return undefined;
  }
  const allowed = await sweepAllowedFor(await seriesIsAdult(seriesId).catch(() => false));
  let stopped: RepairResult['stopped'];
  busyFolders.add(folder);
  try {
    // ⚠️ A fresh listing, or nothing: a stale one is how a copy a site has since taken down would be "the preferred
    // group's version" (stepGroups). Reintroduce by dropping the outcome test: a series whose sources are down is
    // judged on yesterday's copies.
    here({ kind: 'series', seriesId, title, phase: 'listing', done: 0, of: take.length });
    const refreshed = await withTimeout(updateSeries(seriesId, 0, { unattended: true, folderHeld: true }), LISTING_REFRESH_MS).catch(() => null);
    if (!refreshed || refreshed.outcome !== 'ok') {
      if (refreshed?.outcome !== 'paused') r.groups.left += take.length;
      return undefined;
    }
    for (const [i, book] of take.entries()) {
      { const h = halted(); if (h) { stopped = h; break; } }
      if (!(await seriesIsMonitored(seriesId))) break;
      const at = (phase: RepairPhase) => here({ kind: 'chapter', seriesId, bookId: book.id, title, number: Number(book.number), phase, done: i, of: take.length });
      at('asking');
      r.groups.looked++;
      await q('UPDATE lib_books SET upgrade_tried_at = now() WHERE id = $1', [book.id]).catch(() => {});
      // The row as it is now, too: a pick or a group stamped since the plan takes the chapter out of it.
      const still = await one<{ ok: boolean; source_chapter_id: string | null }>(
        `SELECT (picked_at IS NULL AND pruned_at IS NULL AND missing_pages IS NULL AND btrim(COALESCE(scanlator, '')) = ''
                 AND source_id IS NOT DISTINCT FROM $2) AS ok, source_chapter_id
           FROM lib_books WHERE id = $1`, [book.id, book.source_id],
      ).catch(() => null);
      if (!still?.ok) { r.groups.left++; continue; }
      const listing = await one<{ title: string | null; copies: ListingCopy[] }>(
        'SELECT title, copies FROM series_listing WHERE series_id = $1 AND number = $2::real', [seriesId, book.number],
      ).catch(() => null);
      prefs = await prefsNow();
      const open = listing ? await automaticCopiesFor(seriesId, listing.copies) : [];
      const copy = listing && preferredCopyFor({ ...book, source_chapter_id: still.source_chapter_id }, listing.copies, open, prefs, followed);
      if (!copy) { r.groups.left++; continue; }
      const chapter = copyToChapter(copy, { number: book.number, title: listing!.title });
      const count = await pageCount(chapter, (s) => s === copy.source || allowed(s), seriesId, copy.source);
      // ⚠️ Decided BEFORE the download, as stepGroups decides it: never a shorter copy, and silence is not a yes.
      // Reintroduce by dropping the page test: "a shorter copy is never taken" in preferredCopies.int.test.ts finds
      // the one-page copy written over the chapter.
      if (count === null || count < book.pages) {
        r.groups.left++;
        if (count !== null) log?.info(`repair: "${book.title}" ch ${book.number}: ${copy.scanlator ?? copy.source} has ${count} page(s) to our ${book.pages}; kept`);
        continue;
      }
      at('downloading');
      const done = await replaceWithGroup(book, chapter, copy, opts, notes, log);
      if (done === 'paused') break;
      if (done === 'disk') { stopped = 'disk'; break; }
      if (done) r.groups.replaced++;
      else r.groups.left++;
      if (activeCard) activeCard.fetched = r.groups.replaced;
    }
  } finally {
    busyFolders.delete(folder);
  }
  return stopped;
}

/** Current unattended authority for one repair copy, evaluated inside the downloader's source gate. */
function repairCopyPreflight(
  seriesId: string,
  chapter: SourceChapter,
  requireMonitored: boolean,
  writing = false,
  own: string | null = null,
): DownloadPreflight {
  return async () => {
    if (requireMonitored && !(await seriesIsMonitored(seriesId))) return 'paused';
    const sourceId = chapter.source ?? '';
    if (!sourceId || !getSource(sourceId) || !(await seriesFollowsSource(seriesId, sourceId))) return 'source';
    // `own`: the source the chapter came from (the short step) or the group step's chosen copy -- a source the series
    // follows, held to that and not to the adult rule (v0.55.9, as #177's chosen copy). Every other copy is one
    // reached on the series' behalf, and keeps the rule. Reintroduce by checking it whatever `own` is: "a clean
    // series' short chapter is replaced from the adult source it follows" in repair.int.test.ts keeps the short file.
    if (sourceId !== own) {
      const allowed = await sweepAllowedFor(await seriesIsAdult(seriesId).catch(() => false));
      if (!allowed(sourceId)) return 'source';
    }
    if (!(await automaticChapterAllowedFor(seriesId, chapter))) return 'policy';
    // A number an admin hid from the series meanwhile (#240): its file is left exactly as it is.
    if (await numberHiddenNow(seriesId, chapter.number).catch(() => true)) return 'hidden';
    if (await isDisabled(sourceId).catch(() => true)) return 'disabled';
    if (!writing && await blockedNow(sourceId).then(Boolean, () => true)) return 'cooldown';
    return null;
  };
}

/**
 * (g) Chapter names from another source (lib/borrowNames.ts, #85): for up to REPAIR_NAMES_MAX series with a
 * chapter that has no name, one whose own source names nothing, find a source whose numbering matches and take
 * the names from it. Off unless the server or the series switches it on. Writes names only -- never a file,
 * never `title` -- so it needs no busy-folder hold; it stops between series for a Cancel or a shutdown.
 */
async function stepNames(r: RepairResult, log?: Log): Promise<RepairResult['stopped']> {
  const rows = await q<{ id: string; title: string }>(
    `SELECT s.id, s.title FROM lib_series s
      WHERE ${visibleToAll('s')}
        AND s.auto_update
        AND COALESCE(s.borrow_names, (SELECT borrow_names FROM server_settings WHERE id = 1)) IS TRUE
        AND EXISTS (SELECT 1 FROM lib_books b WHERE b.series_id = s.id AND b.pruned_at IS NULL AND b.chapter_name IS NULL)
        AND COALESCE((s.name_donor->>'none')::bigint, 0) <= $1
      ORDER BY s.latest_mtime DESC NULLS LAST
      LIMIT $2`,
    [Date.now() - NAMES_RETRY_MS, REPAIR_NAMES_MAX],
  ).catch(() => [] as Array<{ id: string; title: string }>);
  if (!rows.length) {
    const on = await one<{ on: boolean }>(
      'SELECT COALESCE((SELECT borrow_names FROM server_settings WHERE id = 1), false) OR EXISTS (SELECT 1 FROM lib_series WHERE borrow_names) AS "on"',
    ).catch(() => null);
    if (!on?.on) r.names.off = true;
    return undefined;
  }
  for (const s of rows) {
    { const h = halted(); if (h) return h; }
    if (!(await seriesIsMonitored(s.id))) continue;
    const res = await borrowNamesFor(s.id).catch(() => null);
    r.names.series++;
    r.names.named += res?.named ?? 0;
    if (res?.named) log?.info(`repair: "${s.title}": ${res.named} chapter name(s) from ${res.donor}`);
  }
  return undefined;
}

/**
 * (h) Reading directions (#102): which way series read, for the ones nothing has said about yet.
 *
 * The scanner learns it from ComicInfo and an add from its source and its AniList match, but a series added
 * before v0.48.0 had neither, and without this every one of them would read as a webtoon until somebody set
 * it by hand. Two batch requests' worth a night at most (lib/readingDirection.ts detectDirections); it only
 * ever writes the direction, and never over an admin's choice, which lives on series_overrides.
 */
async function stepDirections(r: RepairResult, log?: Log): Promise<void> {
  r.directions = await detectDirections({ max: REPAIR_DIRECTIONS_MAX, log }).catch((e) => {
    log?.warn(`repair: reading directions: ${(e as Error)?.message || e}`);
    return { asked: 0, learned: 0 };
  });
}

/**
 * (i) Details filled in (lib/autoDetails.ts; #257 and #245 from @Squeaks72, rebuilt): a description, genres, an author
 * or a cover for the series that have none, into a layer of their own below the scan, so nothing a scan or an admin
 * wrote is ever replaced. Off unless an admin switches it on. AniList first, in one batched request by id per fifty
 * linked series; then, for at most REPAIR_DETAILS_MAX series that are kept updated, their own source and the ones they
 * follow -- only usable ones, each lookup bounded. A series asked is stamped and left for a month. Writes no file; it
 * stops between series for a Cancel or a shutdown.
 */
async function stepDetails(r: RepairResult, log?: Log): Promise<RepairResult['stopped']> {
  // ComicVine's look (#508, lib/comicvineDetails.ts) runs whatever Fill in missing details says: choosing ComicVine for
  // a library is the opt-in, as AniList's art lookups need no switch beyond the library's. It links series to their
  // volumes (and fills an empty automatic cover); only the description waits for the switch, below. Without a key, or
  // with no library that chose ComicVine, it sends nothing and is not counted here.
  try {
    const c = await comicVineLookups({ log });
    if (c.asked) log?.info(`repair: ComicVine looked up ${c.asked} series, ${c.linked} linked${c.stopped ? ` (stopped: ${c.stopped})` : ''}`);
  } catch (e) {
    log?.warn(`repair: ComicVine: ${(e as Error)?.message || e}`);
  }
  if (!(await fillDetailsOn())) { r.details.off = true; return undefined; }
  try {
    const c = await fillDetailsFromComicVine();
    r.details.asked += c.asked;
    r.details.filled += c.filled;
    if (c.filled) log?.info(`repair: details from ComicVine for ${c.filled} of ${c.asked} series`);
  } catch (e) {
    log?.warn(`repair: details from ComicVine: ${(e as Error)?.message || e}`);
  }
  try {
    const a = await fillDetailsFromAniList();
    r.details.asked += a.asked;
    r.details.filled += a.filled;
    if (a.filled) log?.info(`repair: details from AniList for ${a.filled} of ${a.asked} series`);
  } catch (e) {
    // AniList down or refusing: the sources below are asked as usual, and AniList again tomorrow (nothing was stamped).
    log?.warn(`repair: details from AniList: ${(e as Error)?.message || e}`);
  }
  const rows = await seriesLackingDetails(REPAIR_DETAILS_MAX).catch(() => [] as Array<{ id: string; title: string }>);
  for (const s of rows) {
    { const h = halted(); if (h) return h; }
    if (!(await seriesIsMonitored(s.id))) continue;
    const res = await fillDetailsFromSources(s.id, log);
    r.details.asked++;
    if (res.filled.length) {
      r.details.filled++;
      log?.info(`repair: "${s.title}": ${res.filled.join(', ')} from ${res.from.join(', ')}`);
    }
  }
  return undefined;
}

/** What one series' gap hunt concluded, stored on lib_series.gaps_result for the Health page to read. */
interface GapsResult {
  at: string;
  /** How many chapters the series held when this ran: the Health page re-reports once this changes. */
  have_count: number;
  /** Gap numbers no followed source lists -- what the search went looking for. 0 means no search ran. */
  scanned: number;
  followed: string | null;
  coverage: number | null;
  fetched: number;
  /** Gap numbers a followed source already lists: the ordinary sweep's job, not a search's. */
  sweep: number;
  /** Gap numbers parked at the retry cap: the failures step's job. */
  capped: number;
  /** Ranges no reachable source can supply, as "12-15". */
  unfillable: string[];
  /** Chapters that landed during the gap fetch in total, of which `fetched` were inside the hole. */
  landed: number;
  /**
   * `listed` means no search was needed at all. The other five are huntCandidates' verdicts; the Health
   * page shows the finding greyed while it is `no_candidate`, `cap` or `off`, because those three mean
   * "asked, and the answer was no" rather than "not asked yet".
   * ⚠️ `cooldown` here can only ever mean THIS series was hunted within the last day (by the short step,
   * or by a sweep) -- never "the run ran out of searches", which stops the step before anything is
   * stamped (see below). The Health page's "searched too recently to search again" is true of it.
   * `posting_order`: the series is numbered by posting order (#116), and no other source is searched for it.
   */
  why: 'followed' | 'no_candidate' | 'cooldown' | 'cap' | 'off' | 'listed' | 'posting_order';
}

/**
 * (c) Chapter gaps: holes in a series' numbering that no followed source can fill.
 *
 * Two thirds of the live findings are not this job's business and are recognised without a single request:
 * a gap number the listing already holds is a chapter the ordinary sweep will fetch, and one parked at the
 * retry cap is the failures step's. Only a number NO followed source lists is worth searching for.
 *
 * The search is huntCandidates with a `wants` of its own, and the judgement is autoFollow's -- the title
 * must be ours and the numbering must line up both ways (the Tokyo Ghoul:re guard). The extra condition is
 * the fill dialog's own rule, quoted: `assess().fillable` marks a number fillable only when the candidate
 * holds BOTH chapters bracketing the hole, so a source that restarts its numbering per season collapses
 * before it can offer to fill 5-7 with the wrong instalments.
 * ⚠️ Reintroduce by following the first candidate that is this series (dropping `wants`): "a source that
 * does not bracket the hole is never followed" in repair.int.test.ts follows the 60 % one.
 * ⚠️ `gaps_checked_at` is stamped BEFORE any network call, like source_hunt_at, so a crash mid-search does
 * not make this the first series tomorrow's run picks up again -- but AFTER the database-only split, so a
 * series the run has no search left for keeps yesterday's stamp instead of being parked for a day on a
 * search that never happened.
 */
async function stepGaps(r: RepairResult, opts: RepairOpts, budget: { left: number }, pending: Dated[], notes: Notes, log?: Log): Promise<RepairResult['stopped']> {
  const finishOn = await finishDownloadsOn();
  // Series with something to look at. `gaps_checked_at` bounds the rescan; `seriesId` (a person pressing
  // "Fill now") ignores it, because they are asking about this series now -- and ignores `auto_update` as
  // well (v0.49.0): a series whose automatic updates are paused is exactly one whose holes nothing else
  // will ever fill, and the button said "Fill now" and did nothing. The nightly keeps both filters.
  // Reintroduce by putting `s.auto_update AND` back for a named series: "Fill now fetches a gap a followed
  // source already lists, even with updates paused" in repair.int.test.ts looks at no series at all.
  const candidates = await q<{ id: string; title: string; folder: string; checked: Date | null; result: StoredGaps | null; floor: number | null }>(
    `SELECT s.id, s.title, s.folder, s.gaps_checked_at AS checked, s.gaps_result AS result, s.chapter_floor::float8 AS floor FROM lib_series s
      WHERE ${opts.seriesId ? '' : 's.auto_update AND '}${visibleToAll('s')}
        ${opts.seriesId ? 'AND s.id = $1'
          // Fix everything (v0.55.0) keeps no once-a-day stamp of its own -- the hunt's 24-hour stamp still holds for
          // every series -- and leaves alone a series whose renumber waits: its downloads are held, and its numbers
          // are about to change.
          : opts.autofix ? 'AND s.numbering_pending IS NULL AND s.renumber_plan IS NULL'
          : "AND (s.gaps_checked_at IS NULL OR s.gaps_checked_at < now() - interval '24 hours')"}`,
    opts.seriesId ? [opts.seriesId] : [],
  );
  // A series whose every missing number its slow archive (#117) is going to fetch -- listed below its boundary,
  // available, under the retry cap (lib/archiveBoundaries.ts archiveHoles) -- is the archive's work in progress: it
  // is fetching exactly those, a few an hour, and Health says "being archived" of them. The nightly leaves it alone --
  // no search of other sites, no fetch at full speed, and no gaps_checked_at stamp, so it comes back the night the
  // archive is done -- unless a person named it (Fill now), which fetches them now. A paused archive's too: they are
  // listed already, so a search has nothing to find, and the sweep floors at a paused boundary as well, so the
  // 'listed' this step would conclude ("the next chapter sweep will fetch them") is a sweep that never comes; Health
  // lists them as the gaps they are. A number the source does not list is not the archive's (it never fetches one),
  // and is searched for as any gap is. Reintroduce by dropping the skip: "the nightly leaves an archived gap to the
  // archive" in repair.int.test.ts finds the series stamped; by counting every number below the boundary: "a number
  // below the boundary the source does not list" there finds nothing searched.
  const archiving = opts.seriesId ? new Map<string, ArchiveHoles>() : await archiveHoles(candidates.map((s) => s.id), CHAPTER_RETRY_CAP);
  // One small indexed read per candidate. It is the only way to apply the override and tombstone rules
  // (lib/libraryNumbers.ts) per series, and a few hundred of them once a night is not a load worth
  // flattening into a query nobody can read.
  const ranked: Array<{ id: string; title: string; folder: string; have: number[]; missing: number; gapNums: number[]; checkedAt: number }> = [];
  for (const s of candidates) {
    const have = await haveNumbers(s.id);
    // Only the holes at or above the series' "Latest N" start (v0.55.0, fill.ts splitAtFloor): below it nothing is
    // fetched -- the sweep, Fill now and a follow's fetch all stop at the floor -- and this step used to file such a
    // hole as "listed: the next sweep fetches it", a promise no sweep kept, or search other sites for chapters it then
    // could not fetch. Reintroduce by taking every hole: "a hole below a series' Latest N start" in repair.int.test.ts
    // finds it looked at and stored as the sweep's.
    // And only between plausible numbers (health.ts plausibleNumbers): one chapter numbered 9001 is not a 9000-chapter
    // gap -- a search for one would follow whatever lists the most chapters -- but the series' real holes below it are
    // still fetched; the 9001 is the outliers card's, and Fix everything's files phase deletes it. Reintroduce by
    // counting every number: "the gaps step fills a real hole beside an impossible number, and never searches the
    // impossible range" in autofix.int.test.ts finds thousands of numbers searched.
    const gaps = splitAtFloor(gapsOf(plausibleNumbers(have)), s.floor).above;
    if (!gaps.length) continue;
    const gapNums: number[] = [];
    for (const g of gaps) for (let n = g.lo; n <= g.hi; n++) gapNums.push(n);
    const archive = archiving.get(s.id);
    if (archive && gapNums.every((n) => archive.numbers.has(n))) continue;
    // v0.55.0: "asked, and nobody has them", under a week old with nothing landed since, is still the answer -- the
    // very rule that greys the Health row (health.ts gapsAnswered). The nightly asked again the moment its 24-hour
    // stamp ran out, so the same handful of holes nobody can fill took the night's searches night after night. A person
    // naming the series (Fill now) asks whatever the answer was. Reintroduce by dropping it: "the gaps rotate" in
    // repair.int.test.ts finds the fresh answer searched again.
    if (!opts.seriesId && gapsAnswered(s.result, s.checked, have.length)) continue;
    ranked.push({ id: s.id, title: s.title, folder: s.folder, have, missing: gapNums.length, gapNums, checkedAt: s.checked ? new Date(s.checked).getTime() : 0 });
  }
  // Least recently checked first (never checked before all), then the emptiest (v0.55.0). Biggest-first alone took the
  // five biggest holes every night: when those were unfillable they were searched again and again and a smaller hole
  // was never reached. Reintroduce by sorting by `missing` alone: "the gaps rotate" in repair.int.test.ts finds the
  // most recently checked series taken ahead of one never checked.
  ranked.sort((a, b) => a.checkedAt - b.checkedAt || b.missing - a.missing);
  const take = opts.autofix ? ranked : ranked.slice(0, REPAIR_GAPS_MAX);
  planned('gaps', take.length);
  if (opts.seriesId && !take.length) {
    // Fill now on a series with nothing to fill (the hole closed since the page loaded), or one that is no
    // longer there to look at: said, not silently nothing.
    skip(r, candidates.length
      ? { step: 'gaps', target: { seriesId: opts.seriesId, title: candidates[0].title }, why: 'no_gaps' }
      : { step: 'gaps', target: { seriesId: opts.seriesId }, why: 'not_eligible', detail: 'gone' });
  }

  let stopped: RepairResult['stopped'];
  for (const [i, s] of take.entries()) {
    { const h = halted(); if (h) { stopped = h; break; } }
    if (folderBusy(s.folder)) {
      skip(r, { step: 'gaps', target: { seriesId: s.id, title: s.title }, why: 'folder_busy' });
      continue;
    }
    const at = (phase: RepairPhase) => here({ kind: 'series', seriesId: s.id, title: s.title, phase, done: i, of: take.length });

    const gapSet = new Set(s.gapNums);
    const listed = await q<{ number: number; status: string }>(
      'SELECT number::float8 AS number, status FROM series_listing WHERE series_id = $1', [s.id]).catch(() => []);
    const listedNums = new Set(listed.map((x) => Math.floor(Number(x.number))));
    const availNums = new Set(listed.filter((x) => x.status === 'available').map((x) => Math.floor(Number(x.number))));
    // The sweep's own cap (lib/finishDownloads.ts retryCapFor): with "Finish downloads on their own" on, a refusal is
    // still being tried until REFUSAL_RETRY_CAP, so it is sweep work here, not a capped number.
    const cappedRows = await q<{ number: number }>(
      `SELECT number::float8 AS number FROM chapter_failures
        WHERE series_id = $1 AND attempts >= CASE WHEN $3 AND status IN ('rate_limited', 'blocked') THEN $4::int ELSE $2::int END`,
      [s.id, CHAPTER_RETRY_CAP, finishOn, Math.max(CHAPTER_RETRY_CAP, REFUSAL_RETRY_CAP)],
    ).catch(() => []);
    const cappedNums = new Set(cappedRows.map((x) => Math.floor(Number(x.number))));
    const capped = s.gapNums.filter((n) => cappedNums.has(n));
    const sweepable = s.gapNums.filter((n) => availNums.has(n) && !cappedNums.has(n));
    const unlisted = new Set(s.gapNums.filter((n) => !listedNums.has(n)));

    // ⚠️ The split above is all database, so it is done BEFORE the stamp -- because a series this run
    // cannot search must keep the stamp it had. `gaps_checked_at` means "looked at today" and the filter
    // at the top of this step believes it for 24 hours; writing it with no search left would park the
    // series until tomorrow AND store a verdict (huntCandidates answers `cooldown` for a spent budget)
    // that the Health page reads as "searched too recently to search again" -- a sentence about a series
    // nothing ever searched. Stopping here instead costs the run nothing: every series left is one this
    // run had no search for, and they are still the emptiest ones tomorrow.
    if (unlisted.size && budget.left <= 0) {
      skip(r, { step: 'gaps', target: { seriesId: s.id, title: s.title }, why: 'no_searches_left' });
      // Fix everything (v0.55.0) goes on: a series behind this one may need no search, and what a followed source lists
      // is fetched for this one all the same -- still with no stamp and no verdict, as above.
      if (opts.autofix) {
        if (sweepable.length) {
          at('fetching');
          const got = await fetchGaps(s, gapSet, null, log);
          r.gaps.fetched += got.fetched;
          if (got.pending) pending.push(got.pending);
          if (got.disk) { stopped = 'disk'; break; }
        }
        continue;
      }
      log?.info(`repair: no searches left this run -- "${s.title}" and any series behind it keep their place in the queue`);
      break;
    }
    if (!opts.seriesId && !(await seriesIsMonitored(s.id))) continue;
    r.gaps.series++;

    // Until a candidate is found, every unlisted gap number is one nobody has. The follow narrows it.
    let unfillable = [...unlisted];
    const out: GapsResult = {
      at: new Date().toISOString(), have_count: s.have.length, scanned: unlisted.size, followed: null,
      coverage: null, fetched: 0, landed: 0, sweep: sweepable.length, capped: capped.length,
      unfillable: rangeText(unfillable), why: 'listed',
    };

    if (unlisted.size) {
      if (!opts.seriesId && !(await seriesIsMonitored(s.id))) continue;
      at('searching');
      const adultRule = await sweepAllowedFor(await seriesIsAdult(s.id).catch(() => false));
      const allowed = (id: string) => adultRule(id) && !resting(id);
      const found = await huntCandidates(s.id, {
        allowed, budget, reason: 'gap', force: !!opts.seriesId,
        ...(!opts.seriesId ? { admit: () => seriesIsMonitored(s.id) } : {}),
        // The candidate must be able to fill a hole nobody else lists. `assess` over the RAW list it
        // already fetched: this asks what the source HAS, and the release preferences decide later which
        // copy of it the sweep takes.
        wants: (j) => assess(s.have, (j.chapters ?? []).map((c) => c.number)).fillable.some((n) => unlisted.has(n)),
      });
      // A hunt can span several sources. If Unmonitor landed while it was in flight, keep neither its
      // result nor a freshness stamp that would postpone the next run after monitoring is restored.
      if (!opts.seriesId && !(await seriesIsMonitored(s.id))) continue;
      // huntCandidates never answers no_copy -- that verdict belongs to huntSource, which reaches it only
      // AFTER following a source that turned out to lack the number. Narrowed here so the stored why says
      // what was actually asked.
      out.why = found.why === 'no_copy' ? 'no_candidate' : found.why;
      if (found.chosen) {
        if (!opts.seriesId && !(await seriesIsMonitored(s.id))) continue;
        at('following');
        const fillable = assess(s.have, (found.chosen.chapters ?? []).map((c) => c.number)).fillable.filter((n) => unlisted.has(n));
        try {
          const f = await followHunted(
            s.id, found.title, found.chosen, 'gap', { numbers: fillable },
            !opts.seriesId ? () => seriesIsMonitored(s.id) : undefined,
          );
          out.followed = f.source;
          out.coverage = found.chosen.coverage;
          unfillable = [...unlisted].filter((n) => !fillable.includes(n));
          out.unfillable = rangeText(unfillable);
          r.gaps.followed++;
          notes.followed.push(`${s.title} -> ${f.source}`);
        } catch (e: any) {
          // followHunted writes nothing when it throws, so there is no half-followed state to undo.
          out.why = e?.why === 'cap' ? 'cap' : 'no_candidate';
          log?.warn(`repair: "${s.title}": could not follow the source that brackets its gaps (${out.why})`);
        }
      }
    }
    // Fetched now: after a follow, the new source's copies; and when a person pressed Fill now on this
    // series, the gap chapters a followed source ALREADY lists (v0.49.0). The nightly leaves those to the
    // sweep, which is right for the nightly -- but "Fill now" that ends "listed" with nothing fetched is a
    // button that did nothing, and on a series whose updates are paused the promised sweep never comes.
    // Bounded by REPAIR_GAP_CHAPTERS either way.
    // Reintroduce by dropping `opts.seriesId && sweepable.length`: "Fill now fetches a gap a followed source
    // already lists" in repair.int.test.ts finds nothing fetched.
    let sweepLeft = sweepable.length;
    // Fix everything (v0.55.0) fetches what a followed source lists as Fill now does: it is there to turn the card
    // green, and "the next sweep fetches it" is a promise it can keep now.
    if (out.followed || ((opts.seriesId || opts.autofix) && sweepable.length)) {
      at('fetching');
      const got = await fetchGaps(s, gapSet, out, log);
      r.gaps.fetched += got.fetched;
      sweepLeft = sweepable.filter((n) => !got.numbers.has(n)).length;
      if (got.pending) pending.push(got.pending);
      if (got.disk) stopped = 'disk';
    }
    // What the sweep still has to fetch: the listed gap chapters, less any this run just fetched.
    out.sweep = sweepLeft;
    r.gaps.sweep += sweepLeft;
    // Counted in CHAPTERS, not series: "nobody lists these eleven chapters" is the finding an admin can
    // do something about (an alternative title, a manual add), and a count of series would hide whether
    // that is one stubborn hole or a series nothing else carries at all.
    r.gaps.unfillable += unfillable.length;
    await q('UPDATE lib_series SET gaps_checked_at = now(), gaps_result = $2::jsonb WHERE id = $1', [s.id, JSON.stringify(out)]).catch(() => {});
    if (stopped) break;
    if (opts.autofix && REPAIR_PACE_MS) await sleep(REPAIR_PACE_MS);
  }
  return stopped;

  /**
   * The gap fetch: the ordinary sweep of the series, oldest missing chapter first, up to REPAIR_GAP_CHAPTERS (or
   * AUTOFIX_GAP_CHAPTERS when Fix everything drives it). `out`, the verdict being written, learns what landed.
   */
  async function fetchGaps(
    s: { id: string; title: string; folder: string }, gapSet: Set<number>, out: GapsResult | null, log?: Log,
  ): Promise<{ fetched: number; numbers: Set<number>; pending: Dated | null; disk: boolean }> {
    if (folderBusy(s.folder)) {
      skip(r, { step: 'gaps', target: { seriesId: s.id, title: s.title }, why: 'folder_busy' });
      return { fetched: 0, numbers: new Set(), pending: null, disk: false };
    }
    busyFolders.add(s.folder);
    try {
      // Fill now fetches below an active slow archive's boundary too (#117): the person asked for these
      // chapters now, at normal pace, rather than at the archive's turn -- and without it the sweep's floor
      // rises to the boundary and this fetches nothing while the row reads "listed". The nightly keeps the
      // boundary: what lies below it is the archive's. Reintroduce by dropping the option: "Fill now fetches
      // below an active archive's boundary" in repair.int.test.ts fetches nothing.
      const up = await updateSeries(s.id, opts.autofix ? AUTOFIX_GAP_CHAPTERS : REPAIR_GAP_CHAPTERS, {
        // Fill now (`opts.seriesId`) is a person asking for this series; the nightly and Fix everything are not.
        hunt: false, cancelled, ignoreArchiveBoundary: !!opts.seriesId, unattended: !opts.seriesId, folderHeld: true, ...restingOpt(),
      });
      const fetched = up.landed.filter((l) => gapSet.has(Math.floor(l.number)));
      // ⚠️ Two different numbers, and both are reported. The fetch is the ordinary sweep of the
      // series, oldest missing chapter first up to REPAIR_GAP_CHAPTERS -- so following a source with a
      // longer catalogue can land twenty chapters of which three were the gap. `fetched` answers "was
      // the hole filled"; `landed` answers "what did the night cost", and a line that reported only the
      // first would understate the download by an order.
      if (out) { out.fetched = fetched.length; out.landed = up.landed.length; }
      if (up.landed.length) {
        log?.info(`repair: "${s.title}": ${up.landed.length} chapter(s) landed from ${out?.followed ?? 'the sources it follows'}, `
          + `${fetched.length} of them inside the gap`);
      }
      return {
        fetched: fetched.length, numbers: new Set(fetched.map((l) => Math.floor(l.number))),
        pending: up.added && up.folder && up.chapters?.length ? { folder: up.folder, chapters: up.chapters, landed: up.landed } : null,
        disk: !!up.diskFull,
      };
    } catch (e: any) {
      if (!e?.diskFull) log?.warn(`repair: fetching "${s.title}"'s gaps threw: ${(e as Error)?.message || e}`);
      return { fetched: 0, numbers: new Set(), pending: null, disk: !!e?.diskFull };
    } finally {
      busyFolders.delete(s.folder);
    }
  }
}

// ── the run ─────────────────────────────────────────────────────────────────────────────────────────────

function blank(): RepairResult {
  return {
    ok: true, ms: 0, counted: 0, uncounted: 0,
    short: { looked: 0, replaced: 0, confirmed: 0, left: 0 },
    gaps: { series: 0, followed: 0, fetched: 0, unfillable: 0, sweep: 0 },
    groups: { looked: 0, replaced: 0, left: 0 },
    names: { series: 0, named: 0 },
    directions: { asked: 0, learned: 0 },
    details: { asked: 0, filled: 0 },
    failures: { reset: 0 },
    solver: { reset: false, unblocked: 0, expired: 0 },
  };
}

/** The one-line summary the log and the audit row carry. The web writes its own, translated. */
function summaryOf(r: RepairResult): string {
  return `${r.counted} counted (${r.uncounted} left), short ${r.short.replaced} replaced / ${r.short.confirmed} confirmed `
    + `/ ${r.short.left} left of ${r.short.looked}, gaps ${r.gaps.series} series / ${r.gaps.followed} followed / `
    + `${r.gaps.fetched} fetched, ${r.failures.reset} failures reset, solver ${r.solver.reset ? 'reset' : 'untouched'} `
    + `(${r.solver.unblocked} unblocked, ${r.solver.expired} expired), groups `
    + (r.groups.off ? 'off' : `${r.groups.replaced} replaced / ${r.groups.left} left of ${r.groups.looked}`)
    + ', names ' + (r.names.off ? 'off' : `${r.names.named} named in ${r.names.series} series`)
    + `, directions ${r.directions.learned} learned of ${r.directions.asked} asked`
    + ', details ' + (r.details.off ? 'off' : `${r.details.filled} filled of ${r.details.asked} asked`);
}

/** One pass. Exported for the tests; everything else goes through runRepair, which owns the flags. */
export async function repairLibrary(log?: Log, opts: RepairOpts = {}): Promise<RepairResult> {
  const t0 = Date.now();
  const r = blank();
  if (opts.only?.length) r.only = REPAIR_STEPS.filter((s) => opts.only!.includes(s));

  // The switch is honoured only for a run nobody asked for (see RepairOpts.userId).
  if (opts.userId === undefined) {
    const on = await one<{ on: boolean }>('SELECT repair_enabled AS "on" FROM server_settings WHERE id = 1').catch(() => null);
    if (on?.on === false) return { ...r, ms: Date.now() - t0, skipped: 'disabled' };
  }

  const want = (s: RepairStep) => !opts.only?.length || opts.only.includes(s);
  // Fix everything's pass searches out of that run's own budget (AUTOFIX_SEARCHES), shared by every step it drives.
  const budget = opts.autofix && driven ? driven.budget : { left: REPAIR_HUNT_BUDGET };
  const pending: Dated[] = [];
  const notes: Notes = { replaced: [], confirmed: [], followed: [], upgraded: [] };
  let stopped: RepairResult['stopped'];
  r.stepMs = {};
  // The live object reads the very objects this run works with (see RepairLive): counts, searches left.
  const live = repairState.live;
  if (live) { live.result = r; live.budget = budget; }

  const steps = REPAIR_STEPS.filter(want);
  if (activeCard) activeCard.total = steps.length;
  for (const step of REPAIR_STEPS) {
    { const h = halted(); if (h) { stopped = h; break; } }
    if (stopped) break;
    if (!want(step)) continue;
    enterStep(step, steps.indexOf(step));
    const t = Date.now();
    if (step === 'solver') await stepSolver(r, log);
    else if (step === 'count') await stepCount(r, opts, log);
    else if (step === 'failures') stopped = await stepFailures(r, opts, budget, pending, log);
    else if (step === 'short') {
      // A RESERVE, not a second budget: the short step is handed a view of the shared pot capped at
      // REPAIR_SHORT_HUNT_MAX, and whatever it spent out of that view is charged to the pot when it
      // returns. The run's total is still REPAIR_HUNT_BUDGET searches; only the share one step can take
      // in a night is bounded, so the gap step below always has some left to spend.
      // Fix everything's pass gives the short step half of what is left, so the gap step after it keeps the rest.
      const reserve = { left: opts.autofix ? Math.ceil(budget.left / 2) : Math.min(budget.left, REPAIR_SHORT_HUNT_MAX) };
      const had = reserve.left;
      if (live) live.shortReserve = Object.assign(reserve, { of: had });
      stopped = await stepShort(r, opts, reserve, notes, log);
      budget.left -= had - reserve.left;
      if (live) live.shortReserve = null;
    } else if (step === 'gaps') stopped = await stepGaps(r, opts, budget, pending, notes, log);
    else if (step === 'groups') stopped = await stepGroups(r, opts, notes, log);
    else if (step === 'names') stopped = await stepNames(r, log);
    else if (step === 'directions') await stepDirections(r, log);
    else if (step === 'details') stopped = await stepDetails(r, log);
    r.stepMs[step] = Date.now() - t;
    if (live) live.stepMs[step] = r.stepMs[step];
    if (activeCard) {
      activeCard.done++;
      activeCard.fetched = r.short.replaced + r.gaps.fetched + r.groups.replaced + (r.failures.retried?.added ?? 0);
      activeCard.failed = r.short.left + (r.failures.retried?.failed ?? 0);
    }
  }

  // What landed needs rows, and the rows need their dates and provenance: persistScan is what mints them
  // (and what clears the ledger rows for chapters that are now on disk, lib/library.ts). Exactly the
  // sequence the sweep runs after its own download loop.
  if (pending.length) {
    await persistScan().catch((e) => log?.warn(`repair: the post-run scan threw: ${(e as Error)?.message || e}`));
    for (const d of pending) {
      await setBookDates(d.folder, d.chapters).catch(() => {});
      await setBookMeta(d.folder, d.landed).catch(() => {});
    }
  }

  here(null);
  const out: RepairResult = { ...r, ms: Date.now() - t0, ...(stopped ? { stopped } : {}) };
  if (live) live.notes = notes;
  // Fix everything audits its own run (`library.autofix`): its passes through these steps are parts of it.
  if (opts.autofix) return out;
  await logAudit('library.repair', {
    userId: opts.userId ?? null,
    detail: {
      ...(out.only ? { only: out.only } : {}),
      ...(opts.seriesId ? { seriesId: opts.seriesId } : {}),
      ...(opts.bookId ? { bookId: opts.bookId } : {}),
      ...(opts.sourceId ? { sourceId: opts.sourceId } : {}),
      ...(opts.now ? { now: true } : {}),
      ...(opts.preferredCopies ? { preferredCopies: true } : {}),
      summary: summaryOf(out),
      ...(stopped ? { stopped } : {}),
      // Capped lists, not counts: enough to answer "which chapters did it touch last night" from the audit
      // page alone, bounded so one run cannot write a megabyte of JSON into the log.
      replaced: notes.replaced.slice(0, REPAIR_SHORT_MAX),
      confirmed: notes.confirmed.slice(0, REPAIR_SHORT_MAX),
      followed: notes.followed.slice(0, REPAIR_GAPS_MAX),
      upgraded: notes.upgraded.slice(0, REPAIR_GROUPS_MAX),
    },
  });
  return out;
}

/**
 * One pass of the given steps for Fix everything (v0.55.0, lib/autofix.ts), driven by its `drive`: its stop and time
 * budget end the pass at the steps' own safe points (between series, between chapters, never mid-write), its search
 * budget is the hunts', and what the pass is on is told to `drive.onCurrent`. No history row, no run card and no audit
 * of its own -- the autofix run has those -- and no `repairState.live`, so Health's repair strip says nothing about it.
 * The caller holds the cross-job lock (`runtime.repairing`) around it, as runRepair does around a repair. Throws `busy`
 * beside a repair, which never starts beside Fix everything either (runRepair, `runtime.autofixing`).
 */
export async function repairForAutofix(log: Log | undefined, opts: Omit<RepairOpts, 'autofix'>, drive: AutofixDrive): Promise<RepairResult> {
  if (driven || repairState.running) throw new Error('busy');
  driven = drive;
  try {
    return await repairLibrary(log, { ...opts, autofix: true });
  } finally {
    driven = null;
    drivenStep = null;
  }
}

/**
 * Run it the way the Tasks panel runs it: one at a time, never beside a sweep, result kept and persisted.
 *
 * Same contract as runSweep, runChapterCleanup and runVerify -- `false`, synchronously, when it must not
 * start, otherwise the promise. Two reasons to refuse, and the route tells them apart: a repair is already
 * running, or a chapter sweep is. ⚠️ The two jobs must never overlap. Both download into the same series
 * folders and both write lib_books for what landed, so a chapter this job is replacing could be the very
 * file the sweep is scanning, and two persistScans racing over one folder mint rows twice. `runSweep`
 * refuses in the same way while `runtime.repairing` is set, and server.ts's ticks defer around each other.
 *
 * v0.49.0: the run's id exists synchronously (`repairState.live.id`, which the route answers with), so a
 * client can tell when ITS run ended -- even a 5 ms one it never saw running -- from the status route's
 * `last` and `recent`. Every run is recorded in repair_runs; only a full one moves the Tasks line.
 */
export function runRepair(log?: Log, opts: RepairOpts = {}): Promise<RepairResult> | false {
  // v0.55.0: never beside Fix everything either, which drives these very steps itself (repairForAutofix). Reintroduce by
  // dropping `runtime.autofixing`: "one Fix everything at a time, and never beside a repair" in autofix.int.test.ts
  // starts a repair under it.
  if (repairState.running || runtime.updating || runtime.autofixing || driven) {
    // v0.79.0: asked of the finishing sweep (lib/finishDownloads.ts), which gives way; a no-op for any other sweep.
    if (runtime.updating) wantQuiet();
    return false;
  }
  repairState.running = true;
  runtime.repairing = true;
  const full = isFullRun(opts);
  const startedAt = Date.now();
  repairState.startedAt = startedAt;
  if (full) repairState.finishedAt = null;
  const card = activeCard = beginRun('repair', opts.userId ?? null);
  if (!canDownload(opts)) card.downloads = false;
  const only = opts.only?.length ? REPAIR_STEPS.filter((s) => opts.only!.includes(s)) : null;
  const live: RepairLive = repairState.live = {
    id: randomUUID(), startedAt, origin: opts.userId === undefined ? 'nightly' : 'manual', by: opts.userId ?? null,
    kind: kindOf(opts), only, target: targetOf(opts), steps: only ?? [...REPAIR_STEPS],
    step: null, stepIndex: -1, stepStartedAt: null, stepMs: {}, planned: {}, current: null,
    budget: null, shortReserve: null, result: null,
  };
  return withOrigin('repair', opts.userId ?? null, async () => {
    let status: RunStatus = 'failed';
    let result: RepairResult | null = null;
    try {
      // Best effort: startRunRecord never throws, and a run with no history row still runs.
      live.target = await startRunRecord(live);
      card.repairKind = live.kind;
      if (live.target.label) card.label = live.target.label;
      if (live.target.number !== undefined) card.number = live.target.number;
      if (live.target.seriesId) card.seriesId = live.target.seriesId;
      const r = await repairLibrary(log, opts);
      r.run = live.id;
      result = r;
      status = r.skipped ? 'skipped' : r.stopped ? 'stopped' : 'done';
      // A nightly run the switch turned away did nothing, and a card saying "Library repair: done" would
      // claim otherwise; it goes, rather than ending.
      if (r.skipped) dismissRun('repair');
      else endRun(card, r.stopped === 'disk' ? 'error' : 'done', r.stopped === 'disk' ? say('run.diskFull') : undefined);
      // ⚠️ Only a FULL run is the Tasks line, in memory and in the row a restart reads (and the row server.ts
      // arms the first nightly from). A one-row Fix is in repair_runs and nowhere else. Persisted like the
      // cleanup's and the verify's: the Tasks panel promises to keep the last run, and a restart must not
      // turn it back into "not run yet". Reintroduce by dropping this UPDATE: "the last full result
      // survives a restart" in repair.int.test.ts finds the row empty; by dropping `full`: "a pressed Fix
      // no longer replaces the nightly's result" in repairRoutes.int.test.ts finds it replaced.
      if (full) {
        repairState.finishedAt = Date.now();
        repairState.lastResult = r;
        await q(
          'UPDATE server_settings SET repair_last_run = now(), repair_last_result = $1::jsonb WHERE id = 1',
          [JSON.stringify(r)],
        ).catch(() => {});
      }
      log?.info(`repair: ${summaryOf(r)}${r.skipped ? ' (switched off)' : ''}${r.stopped ? ` (stopped: ${r.stopped})` : ''} in ${r.ms} ms`);
      return r;
    } catch (e) {
      // Never leave an older healthy result standing after a full run that threw, in memory or in the row a
      // restart reads: "20 chapters replaced" about a run that died halfway is worse than no line at all.
      if (full) {
        repairState.finishedAt = Date.now();
        repairState.lastResult = null;
        await q('UPDATE server_settings SET repair_last_run = now(), repair_last_result = NULL WHERE id = 1').catch(() => {});
      }
      endRun(card, 'error', say('run.repairFailed'));
      log?.error(e);
      throw e;
    } finally {
      await finishRunRecord(live.id, {
        status, ms: result?.ms ?? Date.now() - startedAt, stepMs: result?.stepMs ?? live.stepMs, result, notes: live.notes ?? null,
      });
      // `last` before `running` goes false: a poll that sees the run gone must also see how it ended.
      repairState.last = { id: live.id, finishedAt: Date.now(), status, kind: live.kind };
      repairState.live = null;
      repairState.running = false;
      runtime.repairing = false;
      activeCard = null;
      // The header's warning follows what the run fixed, without waiting six hours or for someone to open
      // Health. Detached and coalesced (lib/healthSummary.ts), after the flag is down. A run the switch
      // turned away changed nothing. Reintroduce by deleting this: "a repair that ends refreshes the header
      // summary" in healthSummary.int.test.ts finds the stale summary still stored.
      if (status !== 'skipped') scheduleHealthSummaryRefresh();
    }
  });
}
