import { sharedActivitySql } from '../lib/contentScope';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { q, one } from '../lib/db';
import { cleanLibraryReader } from '../lib/libraryReader';
import { junkPagesFor, setPageOverride } from '../lib/junkPages';
import { spreadsFor } from '../lib/spreadMeasure';
import { marksFor, marksJson, setMark } from '../lib/spreadMarks';
import { komgaImage } from '../lib/komga';
import { otherTitlesFor } from '../lib/otherTitles';
import { content as komga, NATIVE_PROGRESS, OWNED } from '../lib/backend';
import { UnsupportedFilter, owned } from '../lib/ownedCatalog';
import { cleanDescription } from '../lib/htmlText';
import { viewCtxFor, SYSTEM_CTX, type ViewCtx, hideAdult, browsableIds, browsable, Params, adultFilterConfigured, adultSeriesRated, adultHidingOn, seriesVisible } from '../lib/visibility';

/** The viewer attached by the preHandler above. */
const vc = (req: FastifyRequest): ViewCtx => (req as any).viewCtx as ViewCtx;
import { dominantHex } from '../lib/color';
import { runtime } from '../lib/runtime';
import { scheduleHealthSummaryRefresh } from '../lib/healthSummary';
import { sourceLabel } from '../lib/health';
import { actsAsAdmin, authenticate, roleOf, userIdOf } from '../lib/auth';
import { warmHeroBackdrops } from './images';
import { writeProgress, reachedEnd } from '../lib/progress';
import { onDeckPicks, keepReadingHidden, type DeckPick } from '../lib/onDeck';
import { enrichSeries, newSinceSeen, seenCounts, seriesSeen } from '../lib/enrich';
import { queueTitleLogos } from '../lib/titleArt';
import { seriesSourcesFor } from '../lib/seriesSources';
import { readSeriesPrefs, effectivePrefsFor } from '../lib/scanlatorPrefs';
import { listingFor, type ListingCopy } from '../lib/seriesListing';
import { archiveSummaryFor } from '../lib/archive';
import { chapterName } from '../lib/naming';
import { numberingSummary } from '../lib/numbering';
import { markNumbers, unmarkNumbers, LISTING_MARK_MAX } from '../lib/listingProgress';
import { pushSeriesProgressAsync } from '../lib/trackers';
import { ghostsEnabled } from '../lib/komgaGhosts';
import { deletedAsGhostsOn } from '../lib/deletedGhosts';
import { groupStats, type StatCopy } from '../lib/groupStats';
import { groupsOf, normGroup } from '../lib/releases';
import { getSource } from '../lib/sources';
import { cleanSourceOrder } from '../lib/sourcePrefs';
import { editionInfo } from '../lib/editions';
import { effectiveLang, seriesLanguage } from '../lib/seriesLang';
import { copyLang, languageRulesFor, type LanguageRules } from '../lib/copyLanguage';
import { isOwnChapterFile } from '../lib/chapterFile';
import { DL_ROOT, LIBRARY_ROOT, lastScanFailure, lastScanReport, scanProgress, scanRunning } from '../lib/library';
import { noticeBook, noticeListed, noticesShortOnly } from '../lib/noticeChapters';
import { noticeTypes, hiddenCount } from '../lib/noticeSettings';
import { heldRecs, relatedFor } from '../lib/anilistRelated';
import { seriesGaps } from '../lib/seriesGaps';
import { favoriteOrder } from '../lib/favorites';
import { join } from 'node:path';



// Per-user tracking: the admin reads native Komga progress (so nothing resets and it stays in sync
// with other Komga clients); sub-accounts get fully independent progress from read_progress.
async function userProgress(userId: string, bookIds: string[]): Promise<Map<string, { page: number; completed: boolean }>> {
  if (!bookIds.length) return new Map();
  const rows = await q<{ book_id: string; page: number; completed: boolean }>(
    'SELECT book_id, page, completed FROM read_progress WHERE user_id = $1 AND book_id = ANY($2)',
    [userId, bookIds],
  );
  return new Map(rows.map((r) => [r.book_id, { page: r.page, completed: r.completed }]));
}

function overlay(books: any[], map: Map<string, { page: number; completed: boolean }>): any[] {
  return books.map((b) => {
    const p = map.get(b.id);
    return { ...b, readProgress: p ? { page: p.page, completed: p.completed } : null };
  });
}

/** Apply this user's reading state to a set of Komga books (no-op for admin = native Komga state). */
async function booksForUser(req: FastifyRequest, books: any[]): Promise<any[]> {
  if ((NATIVE_PROGRESS && actsAsAdmin(req)) || !books.length) return books;
  return overlay(books, await userProgress(userIdOf(req), books.map((b) => b.id)));
}



const searchBody = z.object({
  query: z.string().optional(),
  sort: z.string().optional(),
  page: z.coerce.number().int().min(0).default(0),
  size: z.coerce.number().int().min(1).max(100).default(40),
  condition: z.any().optional(),
  // v0.52.0 (#72): one card per work, the edition this viewer read last (lib/ownedCatalog.ts collapsedSearch).
  collapseEditions: z.boolean().optional(),
});

/**
 * Where a chapter's file is on the server, for an admin (#136): the root it was found under (or the read library,
 * as OPDS resolves a row with none) and its path below it, in the platform's own separators -- what Explorer or a
 * shell takes. One query for the page of chapters.
 */
async function bookPaths(ids: string[]): Promise<Map<string, string>> {
  if (!ids.length) return new Map();
  const rows = await q<{ id: string; root: string | null; file: string }>('SELECT id, root, file FROM lib_books WHERE id = ANY($1)', [ids]).catch(() => []);
  return new Map(rows.map((r) => [r.id, join(r.root || LIBRARY_ROOT, r.file)]));
}

const progressBody = z.object({
  page: z.coerce.number().int().min(0),
  completed: z.boolean().default(false),
  seriesId: z.string().optional(),
  deviceId: z.string().max(128).optional(),
  // manual mark-as-read: update read_progress but skip the reading_events append, so bulk-marking a
  // backlog doesn't inflate the weekly leaderboard / stats (events = chapters actually read in the app)
  silent: z.boolean().default(false),
  // When the event actually happened, in client ms. The offline outbox replays events minutes or days after
  // the fact, and without this the server cannot tell a queued page-12 from a live one and lets it overwrite
  // a position the reader has since moved well past. Absent means "now", which is every live ping.
  at: z.coerce.number().int().positive().optional(),
  // v0.61.0: read under Incognito reading. The account's switch is the server's own to read (lib/progress.ts); this is
  // for a chapter read while it was on and sent after it went off -- the offline outbox, a retried page turn.
  incognito: z.boolean().optional(),
});

const forYouCache = new Map<string, { ts: number; pool: any[] }>();

/** Raw recommendation pool from the genres of what the user favorites + finishes (cached 10m). */
async function tasteRecs(req: FastifyRequest): Promise<any[]> {
  const uid = userIdOf(req);
  // Keyed by the reveal state as well as the user: the pool is built from filtered queries, so a pool built
  // while 18+ was revealed would otherwise be handed straight back after it was hidden again.
  const key = `${uid}:${vc(req).hideAdultLibraries ? 'safe' : 'all'}`;
  const cached = forYouCache.get(key);
  if (cached && Date.now() - cached.ts < 10 * 60 * 1000) {
    // Re-judged for THIS request: the pool was built under the grants and age cap the member had then, and an admin
    // may have narrowed them since (or moved or re-rated a series). Without this For you and Featured kept listing a
    // series the member had just lost, name and summary included, for up to ten minutes. Reintroduce by returning
    // cached.pool: "For you drops a series the member just lost" in visibilityGaps.int.test.ts still lists it.
    const ok = new Set(await browsableIds(cached.pool.map((s: any) => s.id), vc(req)));
    return cached.pool.filter((s: any) => ok.has(s.id));
  }
  const favIds = (await q<{ series_id: string }>('SELECT series_id FROM favorites WHERE user_id = $1', [uid])).map((r) => r.series_id);
  const doneIds = (await q<{ series_id: string }>('SELECT DISTINCT series_id FROM read_progress WHERE user_id = $1 AND completed = true', [uid])).map((r) => r.series_id);
  const sourceIds = Array.from(new Set([...favIds, ...doneIds])).slice(0, 30);
  const sources = (await Promise.all(sourceIds.map((id) => komga.series(vc(req), id).catch(() => null)))).filter(Boolean) as any[];
  const counts = new Map<string, number>();
  for (const s of sources) for (const g of s.metadata?.genres ?? []) counts.set(g, (counts.get(g) ?? 0) + 1);
  const topGenres = [...counts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 4).map((e) => e[0]);
  let pool: any[];
  if (topGenres.length) {
    const res = await komga.searchSeries(vc(req), { condition: { anyOf: topGenres.map((g) => ({ genre: { operator: 'is', value: g } })) } }, 0, 60);
    pool = res.content;
  } else {
    pool = (((await komga.seriesUpdated(vc(req), 0, 40).catch(() => ({ content: [] }))) as any).content) ?? [];
  }
  const exclude = new Set([...favIds, ...doneIds]);
  pool = pool.filter((s) => !exclude.has(s.id));
  forYouCache.set(key, { ts: Date.now(), pool });
  return pool;
}

// How many series the Continue Reading rail carries. 20 hid 33 of the heaviest user's 53 in progress.
const ON_DECK_LIMIT = 60;
/** v0.61.0: how many series Pick back up offers; a rail of things you put down should not be a backlog. */
const PICK_UP_LIMIT = 20;

/**
 * How long POST /api/refresh waits for the library scan before it answers that the scan is still running (v0.55.6):
 * under every proxy's own limit (nginx 60 s, Cloudflare 100 s), over a small library's whole scan. Read when asked,
 * so a test can shorten it.
 */
const refreshFirstAnswerMs = (): number => Number(process.env.REFRESH_FIRST_ANSWER_MS) || 15_000;

export default async function catalogRoutes(app: FastifyInstance) {
  app.addHook('preHandler', authenticate);
  // Resolve the viewer once per request. Everything below reads it rather than deriving its own, so there
  // is one decision about what this person may see instead of a predicate each handler has to remember.
  app.addHook('preHandler', async (req) => {
    (req as any).viewCtx = await viewCtxFor(userIdOf(req), roleOf(req), { hideAdult: hideAdult(req) });
  });

  app.get('/api/libraries', async (req) => komga.libraries(vc(req)));

  // Whether "Show 18+" would reveal anything beyond 18+ libraries: an admin-named genre or source, or a series rated 18+
  // on its own. The
  // toggle renders only where there is something to reveal, and `/api/libraries` can only say that about
  // libraries -- so without this, an install whose only adult content is a genre on the 18+ filter hid it
  // with no off switch on the Library or Home page. A boolean, never the lists themselves.
  // `hiding` (#406): whether this server hides 18+ at all. Off, there is nothing to reveal, `configured` is false, and
  // the web app drops every Show 18+ button and the banner.
  app.get('/api/adult-filter', async (req) => {
    const ctx = await viewCtxFor(userIdOf(req), roleOf(req), { hideAdult: true });
    const hiding = adultHidingOn();
    return { configured: adultFilterConfigured(ctx) || (hiding && await adultSeriesRated(ctx)), hiding };
  });

  // No re-sort. SQL already ordered these by the database collation; sorting again in JS is byte order, so
  // every lowercase genre jumped to the end of the grid after every uppercase one.
  app.get('/api/genres', async (req) => ({ content: await komga.genres(vc(req)) }));

  // The same list, with the numbers and the cover ids the browse page needs to be worth looking at.
  //
  // Deliberately not cached. The obvious cache key is the user id, which is what the recommendation pool
  // above uses -- but this result depends on the whole ViewCtx (which libraries they hold, what age cap
  // they carry), so a key that omits those serves one member's genre list to another the moment either
  // changes. It is a single aggregate over lib_series that never touches lib_books, so the query is cheap
  // enough that the correct cache is no cache.
  app.get('/api/genres/overview', async (req) => {
    const n = Math.max(1, Math.min(8, Number((req.query as { covers?: string }).covers) || 4));
    return { content: await komga.genreOverview(vc(req), n) };
  });

  // The sources the viewer's library comes from, with how many series each is the main source of and how
  // many read from it at all: the library's "Main source" and "Any source" filters. Empty on a Komga
  // backend, which has no notion of a source -- the filters then do not render, and never send a condition
  // Komga would refuse. Each source is named as Health and Providers name it (#115): the registered adapter, then
  // the name the engine gave an extension source that is not loaded now, then the id. A source that is only ever
  // followed, never a main source, read as a raw `sw:4709…` while the engine was down or the source was off.
  // `none` (#149): the series with no main source at all, the Main source filter's "No source" -- counted over the same
  // series as the rest. Beside `content` rather than a row of it: a row is a source, and no id can mean "none" (a site
  // added by address takes its id from its name). Never counted on Komga, so the chip never offers a condition there.
  app.get('/api/library/sources', async (req) => {
    if (!OWNED) return { content: [], none: 0 };
    const [rows, none] = await Promise.all([owned.librarySources(vc(req)), owned.seriesWithoutSource(vc(req))]);
    return {
      content: rows.map((r) => ({ id: r.id, name: sourceLabel(r.id, r.engine_name), main: r.main, any: r.any, installed: !!getSource(r.id) })),
      none,
    };
  });

  // What everyone in the household is reading (cross-user, last 14 days).
  app.get('/api/trending', async (req) => {
    // Over-fetch, then filter, then take twelve. The LIMIT used to run BEFORE the per-id visibility check,
    // so the rail quietly came back short for anyone who could not see one of the twelve -- and now also for
    // anyone hiding 18+.
    const rows = await q<{ series_id: string }>(
      `SELECT e.series_id FROM reading_events e LEFT JOIN lib_series s ON s.id=e.series_id WHERE e.origin='web' AND ${sharedActivitySql('s','e')} AND e.created_at > now() - interval '14 days'
       GROUP BY series_id ORDER BY count(*) DESC LIMIT 60`,
    );
    const ok = await browsableIds(rows.map((r) => r.series_id), vc(req));
    const ids = rows.map((r) => r.series_id).filter((id) => ok.has(id)).slice(0, 12);
    const series = (await Promise.all(ids.map((id) => komga.series(vc(req), id).catch(() => null)))).filter(Boolean) as any[];
    return { content: await enrichSeries(req, series) };
  });

  // Weekly reading leaderboard across accounts.
  app.get('/api/leaderboard', async () => {
    const rows = await q(
      `SELECT u.id, u.display_name, u.username, u.avatar,
              count(DISTINCT e.book_id) FILTER (WHERE e.origin='web' AND ${sharedActivitySql('s','e')} AND e.completed AND e.created_at > now() - interval '7 days')::int AS week,
              count(DISTINCT e.book_id) FILTER (WHERE e.origin='web' AND ${sharedActivitySql('s','e')} AND e.completed)::int AS total
       FROM users u LEFT JOIN reading_events e ON e.user_id = u.id LEFT JOIN lib_series s ON s.id=e.series_id
       GROUP BY u.id ORDER BY week DESC, total DESC`,
    );
    return { content: rows };
  });

  // Random series (Surprise me).
  app.get('/api/random', async (req) => {
    const first = await komga.searchSeries(vc(req), {}, 0, 1);
    const total = first.totalElements ?? 0;
    if (!total) return { seriesId: null };
    const idx = Math.floor(Math.random() * total);
    const page = await komga.searchSeries(vc(req), {}, idx, 1);
    return { seriesId: page.content?.[0]?.id ?? null };
  });

  // Taste-based recommendations rail.
  app.get('/api/foryou', async (req) => {
    const pool = [...(await tasteRecs(req))];
    for (let i = pool.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [pool[i], pool[j]] = [pool[j], pool[i]]; }
    return { content: await enrichSeries(req, pool.slice(0, 20)) };
  });

  // Daily recommendation set for the home hero (taste + fresh, stable through the day).
  app.get('/api/featured', async (req) => {
    const today = new Date().toISOString().slice(0, 10);
    const [taste, updated] = await Promise.all([
      tasteRecs(req),
      komga.seriesUpdated(vc(req), 0, 20).catch(() => ({ content: [] as any[] })),
    ]);
    const seen = new Set<string>();
    const merged: any[] = [];
    for (const s of [...taste, ...((updated as any).content ?? [])]) if (s && !seen.has(s.id)) { seen.add(s.id); merged.push(s); }
    const h = (str: string) => { let x = 0; for (let i = 0; i < str.length; i++) x = (x * 131 + str.charCodeAt(i)) >>> 0; return x; };
    merged.sort((a, b) => h(a.id + today) - h(b.id + today));
    const picks = merged.slice(0, 7);
    // pre-generate both hero frames for today's picks so the carousel never waits on sharp/remote fetches
    void warmHeroBackdrops(picks.map((s) => s.id));
    // Queued, not awaited: it stats each pick's artwork on the library mount, and the rail is filled for the
    // next request either way. A failed lookup is retried by the title-art worker, so nothing is lost here.
    void queueTitleLogos(picks.map((s) => s.id)).catch(() => undefined);
    return { content: await enrichSeries(req, picks) };
  });

  app.post('/api/refresh', async (req) => {
    const now = Date.now();
    if (now - runtime.lastScan < 60_000) return { scanned: false, reason: 'rate_limited' };
    runtime.lastScan = now;
    // A rescan walks the disk on everyone's behalf, so it is deliberately not a per-viewer read.
    const libs = await komga.libraries(SYSTEM_CTX).catch(() => [] as any[]);
    // ⚠️ The owned library has ONE scan, of every root, whatever library id it is handed (lib/ownedCatalog.ts):
    // one call per library started that whole scan once per library, all at the same time. Komga scans each.
    const targets = NATIVE_PROGRESS ? libs : [libs[0] ?? { id: 'lib' }];
    const admin = actsAsAdmin(req);
    // Each library's answer, or why its scan failed: v0.49.0 swallowed a failure into "scanned" without counts.
    const run = Promise.all(targets.map((l: any) => komga.scanLibrary(SYSTEM_CTX, l.id)
      .then((a: any) => ({ a }), (e: unknown) => ({ a: null, failed: (e as Error)?.message || String(e) }))));
    void run.then(() => scheduleHealthSummaryRefresh());
    // v0.55.6 (#150, Kedryn): answered within refreshFirstAnswerMs, the scan going on when it takes longer. A big
    // library on a slow disk (Unraid's FUSE) scanned for longer than the proxy in front of the server would hold the
    // request: the proxy cut it off and the button said "Scan failed", every time, while the scan went on. GET
    // /api/refresh follows the rest (web lib/refresh.ts). Reintroduce by awaiting `run`: "a scan longer than the first
    // answer is answered running" in repairRoutes.int.test.ts waits the whole scan out.
    let timer: ReturnType<typeof setTimeout> | undefined;
    const answers = await Promise.race([run, new Promise<null>((r) => { timer = setTimeout(() => r(null), refreshFirstAnswerMs()); })]);
    clearTimeout(timer);
    if (!answers) return { scanned: true, running: true, since: new Date(now).toISOString(), libraries: libs.length };
    const failed = answers.find((x) => 'failed' in x) as { failed: string } | undefined;
    // The reason is the server's own words, for an admin: a member learns that it failed, not the server's insides.
    if (failed) return { scanned: false, reason: 'error', ...(admin ? { message: failed.failed } : {}) };
    // v0.49.0: the owned scan's counts, so "Scan library now" can say "212 series, 4,310 chapters, 1 folder
    // skipped" rather than nothing (Komga answers no body: no counts, as before). And the header's summary
    // catches up with what the scan found -- "folders the scan cannot index" is one of its checks.
    // Reintroduce by answering without them: "Scan library now answers what it found" in
    // repairRoutes.int.test.ts finds no `series`.
    // ⚠️ Admins only. Members press this too (home, library, the top bar, the command palette), and the counts
    // are the WHOLE library's, restricted and 18+ libraries included: a member limited to one library would
    // learn how big the ones they cannot open are. Reintroduce by dropping the role check: the member half of
    // that test finds a `series` key.
    const counts = !admin ? undefined : answers.map((x) => x.a).find((a: any) => a && typeof a.series === 'number') as
      { series: number; books: number; ms: number; skipped: number } | undefined;
    return {
      scanned: true, libraries: libs.length,
      ...(counts ? { series: counts.series, books: counts.books, ms: counts.ms, skipped: counts.skipped } : {}),
    };
  });

  // v0.55.6 (#150): the scan POST /api/refresh answered `running` for, followed. Whether one runs, for everyone; for an
  // admin, how far it has got (lib/library.ts scanProgress), how the last one ended -- its counts, or why it failed --
  // and the server's clock, so the web compares the server's times with each other and never with its own.
  app.get('/api/refresh', async (req) => {
    const running = scanRunning();
    if (!actsAsAdmin(req)) return { running };
    const p = scanProgress();
    const last = lastScanReport();
    const failed = lastScanFailure();
    return {
      running, now: new Date().toISOString(),
      ...(p ? { progress: p } : {}),
      ...(last ? { last: { at: last.at, series: last.series, books: last.books, ms: last.ms, skipped: last.skippedTotal } } : {}),
      ...(failed ? { failed } : {}),
    };
  });

  // "Remove from Keep reading": the series stays in the library and only leaves that row, until it is read again.
  app.put('/api/keep-reading/:seriesId', async (req, reply) => {
    const uid = userIdOf(req);
    const { seriesId } = req.params as { seriesId: string };
    const { hidden } = z.object({ hidden: z.boolean() }).parse(req.body);
    if (hidden) {
      // Only a series this person may see: an id from a library they were not granted is a 404, not a stored row.
      if (!(await browsableIds([seriesId], vc(req))).has(seriesId)) return reply.code(404).send({ error: 'not_found' });
      await q(`INSERT INTO keep_reading_hidden (user_id, series_id) VALUES ($1, $2)
               ON CONFLICT (user_id, series_id) DO UPDATE SET hidden_at = now()`, [uid, seriesId]);
    } else {
      await q('DELETE FROM keep_reading_hidden WHERE user_id = $1 AND series_id = $2', [uid, seriesId]);
    }
    return { ok: true, hidden };
  });

  const keepReadingHiddenCount = async (req: FastifyRequest, uid: string): Promise<number> => {
    const rows = await keepReadingHidden(uid).catch(() => []);
    if (!rows.length) return 0;
    return (await browsableIds(rows.map((r) => r.seriesId), vc(req))).size;
  };

  // What is out of Keep reading right now, for the list that puts it back.
  app.get('/api/keep-reading/hidden', async (req) => {
    const rows = await keepReadingHidden(userIdOf(req));
    const shown = await browsableIds(rows.map((r) => r.seriesId), vc(req));
    const content = (await Promise.all(rows.filter((r) => shown.has(r.seriesId)).map(async (r) => {
      const s: any = await komga.series(vc(req), r.seriesId).catch(() => null);
      return s ? { seriesId: r.seriesId, title: s.metadata?.title || s.name, hiddenAt: r.hiddenAt } : null;
    }))).filter(Boolean);
    return { content };
  });

  app.get('/api/home', async (req) => {
    const uid = userIdOf(req);
    const admin = NATIVE_PROGRESS && actsAsAdmin(req);
    // The part-way-through pick is a read_progress row, which survives a prune by design, so the resolved book is checked
    // as well: Continue Reading must never hand someone a chapter with no pages.
    const resolvePicks = async (picks: DeckPick[]): Promise<any[]> => {
      const books = (await Promise.all(picks.map((r) => komga.book(vc(req), r.bookId).catch(() => null))))
        .filter((b) => b && !b.pruned) as any[];
      return overlay(books, await userProgress(uid, books.map((b) => b.id)));
    };

    let onDeckP: Promise<any[]>;
    if (admin) {
      onDeckP = komga.booksOnDeck(vc(req), 0, 20).then((r: any) => r.content).catch(() => [])
        .then(async (books: any[]) => {
          if (!books.length) return books;
          const hide = new Set((await keepReadingHidden(uid).catch(() => [])).map((r) => r.seriesId));
          return hide.size ? books.filter((b) => !hide.has(b.seriesId)) : books;
        });
    } else {
      // The pick itself is lib/onDeck.ts (v0.61.0: shared with Pick back up and the OPDS Keep reading shelf).
      onDeckP = onDeckPicks(uid, vc(req), { window: 'recent', limit: ON_DECK_LIMIT }).then(resolvePicks);
    }

    // v0.61.0, Pick back up: the same pick over series put down three months to two years ago, each saying when
    // (`stoppedAt`). Kept apart from Keep reading by construction (lib/onDeck.ts): no series is on both.
    const pickUpP = onDeckPicks(uid, vc(req), { window: 'stale', limit: PICK_UP_LIMIT })
      .then(async (picks) => {
        const at = new Map(picks.map((r) => [r.bookId, r.lastRead]));
        return (await resolvePicks(picks)).map((b) => ({ ...b, stoppedAt: at.get(b.id) ?? null }));
      })
      .catch(() => []);

    const [onDeck, updated, fresh, popular, pickUp, gems] = await Promise.all([
      onDeckP,
      komga.seriesUpdated(vc(req), 0, 20).catch(() => ({ content: [] })),
      komga.seriesNew(vc(req), 0, 20).catch(() => ({ content: [] })),
      // v0.58.0: Most popular in your library (lib/anilistScores.ts).
      komga.seriesPopular(vc(req), 0, 20).catch(() => ({ content: [] })),
      pickUpP,
      // v0.61.0, Hidden gems (lib/ownedCatalog.ts seriesGems).
      komga.seriesGems(vc(req), 0, 20).catch(() => ({ content: [] })),
    ]);

    // Which device each in-progress book was last read on. Reading progress is already shared across devices;
    // this just says where you left it, so picking up on another screen doesn't feel like guesswork.
    // The client hides it when the device is the one you're already holding.
    if (onDeck.length) {
      const ids = onDeck.map((b: any) => b.id);
      const seen = await q<{ book_id: string; device_id: string | null; created_at: string; device_name: string | null }>(
        `SELECT DISTINCT ON (e.book_id) e.book_id, e.device_id, e.created_at,
                (SELECT rt.device_name FROM refresh_tokens rt
                  WHERE rt.user_id = e.user_id AND rt.device_id = e.device_id AND rt.device_name IS NOT NULL
                  ORDER BY rt.last_seen DESC LIMIT 1) AS device_name
           FROM reading_events e
          WHERE e.user_id = $1 AND e.book_id = ANY($2) AND e.device_id IS NOT NULL
          ORDER BY e.book_id, e.created_at DESC`,
        [uid, ids],
      ).catch(() => []);
      const byBook = new Map(seen.map((r) => [r.book_id, r]));
      for (const b of onDeck as any[]) {
        const r = byBook.get(b.id);
        if (r?.device_id) b.lastDevice = { id: r.device_id, name: r.device_name || null, at: new Date(r.created_at).toISOString() };
      }
    }

    // Home's own favourites rail. Ids from another table again, so it inherits nothing and needs the same
    // filter as every other id-gathering surface -- and the same over-fetch, because the LIMIT ran first.
    const favAll = (
      await q<{ series_id: string }>(`SELECT series_id FROM favorites WHERE user_id = $1 ORDER BY ${favoriteOrder()} LIMIT 60`, [uid])
    ).map((r) => r.series_id);
    const favShown = await browsableIds(favAll, vc(req));
    const favIds = favAll.filter((id) => favShown.has(id)).slice(0, 20);
    const favorites = ((await Promise.all(favIds.map((id) => komga.series(vc(req), id).catch(() => null)))).filter(Boolean)) as any[];

    // updates badge: favorites with new chapters since last seen (self-heal missing baselines). Counted in every
    // chapter row, hidden notices included (lib/enrich.ts seenCounts), on both sides.
    const seenMap = await seriesSeen(uid, favorites.map((s) => s.id));
    const counts = await seenCounts(favorites);
    const since = await newSinceSeen(seenMap, counts);
    let updatesCount = 0;
    for (const s of favorites) {
      if (seenMap.has(s.id)) {
        if ((since.get(s.id) ?? 0) > 0) updatesCount++;
      } else {
        await q(`INSERT INTO series_seen (user_id, series_id, seen_books_count) VALUES ($1, $2, $3) ON CONFLICT (user_id, series_id) DO NOTHING`, [uid, s.id, counts.get(s.id) ?? 0]);
      }
    }

    return {
      onDeck,
      updated: await enrichSeries(req, (updated as any).content ?? []),
      new: await enrichSeries(req, (fresh as any).content ?? []),
      favorites: await enrichSeries(req, favorites),
      popular: await enrichSeries(req, (popular as any).content ?? []),
      // v0.61.0: Home draws each only when it has something in it.
      pickUp,
      gems: await enrichSeries(req, (gems as any).content ?? []),
      // How many series are out of Keep reading by the reader's own choice: the rail's "Hidden" list shows when it is above 0.
      keepReadingHidden: await keepReadingHiddenCount(req, uid),
      updatesCount,
    };
  });

  app.post('/api/series/search', async (req, reply) => {
    const { query, sort, page, size, condition, collapseEditions } = searchBody.parse(req.body ?? {});
    const body: { condition?: unknown; fullTextSearch?: string; collapseEditions?: boolean } = {};
    if (condition) body.condition = condition;
    if (query) body.fullTextSearch = query;
    if (collapseEditions) body.collapseEditions = true;
    try {
      // The user context enables the read-status filter and the real unread sort. Both have to be answered
      // in SQL: enrichSeries runs after LIMIT/OFFSET, so filtering there would return short pages and a
      // totalElements that disagrees with them.
      const res = await komga.searchSeries(vc(req), body, page, size, sort);
      return { ...res, content: await enrichSeries(req, res.content) };
    } catch (e) {
      // A filter the query cannot express used to silently widen to the whole library. Say so instead.
      if (e instanceof UnsupportedFilter) return reply.code(400).send({ error: 'unsupported_filter', predicate: e.predicate });
      throw e;
    }
  });

  app.get('/api/series/:id', async (req) => {
    const { id } = req.params as { id: string };
    const series = await komga.series(vc(req), id);
    await queueTitleLogos([id]);
    // opening a series marks its new chapters as seen -- in every chapter row, hidden notices included (lib/enrich.ts
    // seenCounts)
    await q(
      `INSERT INTO series_seen (user_id, series_id, seen_books_count) VALUES ($1, $2, $3)
       ON CONFLICT (user_id, series_id) DO UPDATE SET seen_books_count = EXCLUDED.seen_books_count, seen_at = now()`,
      [userIdOf(req), id, (await seenCounts([series])).get(id) ?? 0],
    );
    const out: any = (await enrichSeries(req, [series]))[0];
    // apply admin metadata overrides (title/summary shown here; cover/banner are handled by the image server)
    const ov = await one<{ title: string | null; summary: string | null; cover: string | null; banner: string | null;
                          author: string | null; status: string | null; genres: string[] | null;
                          age_rating: number | null; adult_exempt: boolean | null; reading_direction: string | null;
                          series_type: string | null; v: string }>(
      `SELECT title, summary, cover, banner, author, status, genres, age_rating, adult_exempt, reading_direction, series_type,
              EXTRACT(EPOCH FROM updated_at) * 1000 AS v FROM series_overrides WHERE series_id = $1`,
      [id],
    );
    if (ov) {
      if (ov.title) { out.name = ov.title; if (out.metadata) out.metadata.title = ov.title; }
      // Through the same strip seriesDto applies to a stored summary: this assignment runs AFTER the DTO was
      // built, so an override pasted with Markdown (a MangaDex blurb copied into Edit details) reached the
      // page raw while the un-overridden summary next to it was clean. The editor still seeds from
      // `out.overrides` below, which keeps the text as typed. Reintroduce by assigning `ov.summary` here:
      // "an overridden summary is stripped like a stored one" reads the asterisks back.
      if (ov.summary != null) { const clean = cleanDescription(ov.summary); if (out.metadata) out.metadata.summary = clean; if (out.booksMetadata) out.booksMetadata.summary = clean; }
      out.artVersion = Math.floor(Number(ov.v)) || 0;
      // the edit modal seeds from these, so every overridable field has to come back or a save would
      // write back a blank and clear the very override the user opened the modal to keep
      out.overrides = { title: ov.title, summary: ov.summary, cover: ov.cover, banner: ov.banner,
                        author: ov.author, status: ov.status, genres: ov.genres, ageRating: ov.age_rating,
                        adultExempt: ov.adult_exempt === true, readingDirection: ov.reading_direction,
                        seriesType: ov.series_type };
      // The edit modal seeds from the override where one exists, so the effective rating has to reflect it
      // or reopening the modal would show the scanned value and saving would undo the correction.
      if (ov.age_rating != null && out.metadata) out.metadata.ageRating = ov.age_rating;
    }
    // Where the chapters come from: the primary source first, then any followed ones. Every viewer gets
    // this -- it is what the "Sources" line under the title shows, and nothing in it names the host.
    out.sources = await seriesSourcesFor(id).catch(() => []);
    // The reading defaults of the library it sits in (lib/libraryReader.ts); null when it has none. Every viewer gets
    // them: they are layered under the source's and the series' own in the reader.
    const lr = await one<{ p: unknown; lid: string | null; lname: string | null }>(
      `SELECT l.id AS lid, l.name AS lname, l.reader_prefs AS p
         FROM lib_series s LEFT JOIN libraries l ON l.id = s.library_id WHERE s.id = $1`, [id]);
    out.libraryReader = cleanLibraryReader(lr?.p);
    // Admins only: which library it is in, for the reader's "use these settings for the library" key.
    if (actsAsAdmin(req) && lr?.lid) out.library = { id: lr.lid, name: lr.lname };
    // v0.61.0: what kind of comic it is -- the admin's override, else what the evidence learned, else unknown -- for EVERY
    // viewer: the reader's "Pick the mode for each series" opens a manhwa as a webtoon and a manga page by page. The
    // evidence behind it (`detectedType`) stays an admin's, below. Additive: the admin block sets the same value.
    const typeRow = await one<{ series_type: string | null }>('SELECT series_type FROM lib_series WHERE id = $1', [id]).catch(() => null);
    out.seriesType = ov?.series_type ?? typeRow?.series_type ?? 'unknown';
    // v0.52.0 (#72): the other language editions of this work this viewer may open, for the series page's switcher
    // and the reader's; null for a series on its own. `lang` (the DTO's) is the language it is in.
    out.edition = await editionInfo(id, vc(req), userIdOf(req)).catch(() => null);
    // Admins get the on-disk folder, because the rename control needs something to seed from and to show
    // what is about to move. Members do not: it is the one field here that describes the host filesystem.
    // The series' own release preferences ride along for the same audience: the editor seeds from them, and
    // null (rather than absent) says "none of its own, the global ones apply".
    // So does its own source order (lib/sourcePrefs.ts), for the Sources sheet's preferred-source chips: null
    // means the server-wide order applies.
    if (actsAsAdmin(req)) {
      const f = await one<{ folder: string; source_prefs: { priority?: unknown } | null; borrow_names: boolean | null; server_borrow: boolean | null;
                            reading_direction: string | null; reading_direction_from: string | null; lang: string | null; source_id: string | null; roots: string[] | null;
                            series_type: string | null; series_type_from: string | null; type_override: string | null; hide_notices: boolean | null;
                            hidden_count: number }>(
        `SELECT folder, source_prefs, borrow_names, (SELECT borrow_names FROM server_settings WHERE id = 1) AS server_borrow,
                reading_direction, reading_direction_from, lang, source_id, series_type, series_type_from, hide_notices,
                COALESCE(cardinality(hidden_numbers), 0) AS hidden_count,
                (SELECT o.series_type FROM series_overrides o WHERE o.series_id = lib_series.id) AS type_override,
                ARRAY(SELECT DISTINCT b.root FROM lib_books b WHERE b.series_id = lib_series.id AND b.root IS NOT NULL ORDER BY b.root) AS roots
           FROM lib_series WHERE id = $1`, [id]);
      if (f) out.folder = f.folder;
      // The series' folder as full paths on the server (#136): one per root its chapters are under -- a series often
      // spans the read library and the downloads folder -- or, holding nothing yet, where its first chapter will land.
      if (f) out.paths = (f.roots?.length ? f.roots : [DL_ROOT]).map((root) => join(root, f.folder));
      // Whether the language is the series' own (v0.52.0), and what "Automatic" would make it -- its main source's
      // language, else the server's unstated one -- for Edit details' Language field.
      out.langStated = !!f?.lang;
      out.langAuto = effectiveLang(null, f?.source_id);
      out.scanlatorPrefs = await readSeriesPrefs(id).catch(() => null);
      const order = cleanSourceOrder(f?.source_prefs?.priority);
      out.sourcePrefs = order.length ? { priority: order } : null;
      // Chapter-name borrowing (lib/borrowNames.ts): the series' own switch, null when it follows the server's,
      // and what applies -- a control that showed only the former would read "off" while names were borrowed.
      out.borrowNames = f?.borrow_names ?? null;
      out.borrowNamesEffective = f?.borrow_names ?? !!f?.server_borrow;
      // What the evidence says about the reading direction, and which evidence (lib/readingDirection.ts), so
      // the edit modal's "Automatic" can name what it would fall back to. null when nothing has said.
      out.detectedDirection = f?.reading_direction ? { direction: f.reading_direction, from: f.reading_direction_from } : null;
      // Notice chapters (lib/noticeChapters.ts): the type the switches go by (the admin's, else the evidence's,
      // else unknown) and what the evidence said, for Edit details; the series' own switch -- null when its type's
      // applies -- and what applies, with how many chapters that hides right now, for the Sources sheet.
      const type = f?.type_override ?? f?.series_type ?? 'unknown';
      out.seriesType = type;
      out.detectedType = f?.series_type ? { type: f.series_type, from: f.series_type_from } : null;
      out.hideNotices = f?.hide_notices ?? null;
      out.hideNoticesEffective = f?.hide_notices ?? (await noticeTypes()).includes(type as any);
      out.hiddenNotices = out.hideNoticesEffective ? await hiddenCount(id) : 0;
      // v0.55.3 (#147): the rule the switches hide by -- short ones only, or every fraction -- so the sheet says which.
      out.hideNoticeShortOnly = noticesShortOnly();
      // #240: how many chapter numbers an admin hid from it (lib/hiddenChapters.ts), for More's Show hidden chapters.
      out.hiddenChapters = Number(f?.hidden_count ?? 0);
    }
    return out;
  });

  // Updates feed: favorited series that gained chapters since you last opened them.
  app.get('/api/updates', async (req) => {
    const uid = userIdOf(req);
    const favRows = (await q<{ series_id: string }>('SELECT series_id FROM favorites WHERE user_id = $1', [uid])).map((r) => r.series_id);
    // Favourites are ids from another table, so they inherit nothing: filter them before resolving.
    const shown = await browsableIds(favRows, vc(req));
    const favIds = favRows.filter((id) => shown.has(id));
    const favSeries = ((await Promise.all(favIds.map((id) => komga.series(vc(req), id).catch(() => null)))).filter(Boolean)) as any[];
    const seenMap = await seriesSeen(uid, favSeries.map((s) => s.id));
    // Counted in every chapter row, hidden notices included, on both sides (lib/enrich.ts seenCounts): a notice
    // switch must neither swallow a favourite's next chapters nor announce its old notices as new.
    const counts = await seenCounts(favSeries);
    const fresh = await newSinceSeen(seenMap, counts);
    const out: { series: any; newCount: number }[] = [];
    for (const s of favSeries) {
      if (!seenMap.has(s.id)) {
        await q(`INSERT INTO series_seen (user_id, series_id, seen_books_count) VALUES ($1, $2, $3) ON CONFLICT (user_id, series_id) DO NOTHING`, [uid, s.id, counts.get(s.id) ?? 0]);
        continue;
      }
      const newCount = fresh.get(s.id) ?? 0;
      if (newCount > 0) out.push({ series: (await enrichSeries(req, [s]))[0], newCount });
    }
    // newest chapter date per series: source release date when stamped, else the file's mtime
    if (out.length) {
      const latest = await q<{ series_id: string; latest: string }>(
        `SELECT series_id, max(COALESCE(published_at, to_timestamp(mtime / 1000.0))) AS latest
         FROM lib_books WHERE series_id = ANY($1) AND NOT ${noticeBook('lib_books.id')} GROUP BY series_id`,
        [out.map((o) => o.series.id)],
      );
      const byId = new Map(latest.map((r) => [r.series_id, r.latest]));
      for (const o of out as any[]) o.latestAt = byId.get(o.series.id) || null;
    }
    out.sort((a: any, b: any) => (Date.parse(b.latestAt || 0) || 0) - (Date.parse(a.latestAt || 0) || 0) || b.newCount - a.newCount);
    return { content: out };
  });

  app.post('/api/updates/seen', async (req) => {
    const uid = userIdOf(req);
    const favIds = (await q<{ series_id: string }>('SELECT series_id FROM favorites WHERE user_id = $1', [uid])).map((r) => r.series_id);
    const favSeries = ((await Promise.all(favIds.map((id) => komga.series(vc(req), id).catch(() => null)))).filter(Boolean)) as any[];
    const counts = await seenCounts(favSeries);
    for (const s of favSeries) {
      await q(
        `INSERT INTO series_seen (user_id, series_id, seen_books_count) VALUES ($1, $2, $3)
         ON CONFLICT (user_id, series_id) DO UPDATE SET seen_books_count = EXCLUDED.seen_books_count, seen_at = now()`,
        [uid, s.id, counts.get(s.id) ?? 0],
      );
    }
    return { ok: true };
  });

  /**
   * v0.61.0, Expected this week (the Updates page, under the new chapters): the series this reader follows -- a
   * favourite, or one they read in the last 90 days -- whose next chapter the release radar (lib/releaseRadar.ts) puts
   * within the next seven days, due or running late but not yet quiet; monitored series only, soonest first, at most
   * 30. Every series as a listing shows it to THIS viewer (browsable(): their libraries, age cap and 18+ switch), and
   * only their own favourites and reading choose it. `{content: Series[]}`, enriched, so each carries yomi.radar.
   * Reintroduce another member's reading (drop the user from the events test), or list without browsable(): "Expected
   * this week: this reader's series due within seven days, in the libraries they may see" in releaseRadar.int.test.ts
   * lists their series, or the 18+ favourite a listing leaves out while the 18+ switch is off (the by-id resolve below
   * keeps libraries and age caps, and knows no 18+ switch).
   */
  app.get('/api/updates/expected', async (req) => {
    const p = new Params();
    const uid = p.add(userIdOf(req));
    const rows = await q<{ id: string }>(
      `SELECT s.id FROM lib_series s JOIN series_radar r ON r.series_id = s.id
        WHERE (EXISTS (SELECT 1 FROM favorites f WHERE f.user_id = ${uid} AND f.series_id = s.id)
               OR EXISTS (SELECT 1 FROM reading_events e WHERE e.user_id = ${uid} AND e.series_id = s.id
                             AND e.created_at > now() - interval '90 days'))
          AND s.auto_update AND r.next_at IS NOT NULL AND r.next_at < now() + interval '7 days' AND r.quiet_after > now()
          AND ${browsable('s', vc(req), p)}
        ORDER BY r.next_at, s.id
        LIMIT 30`,
      p.values as any[],
    );
    const series = (await Promise.all(rows.map((r) => komga.series(vc(req), r.id).catch(() => null)))).filter(Boolean) as any[];
    return { content: await enrichSeries(req, series) };
  });

  // Ambient cover color (computed + cached on demand).
  app.get('/api/series/:id/color', async (req) => {
    const { id } = req.params as { id: string };
    // Only for a series this viewer may open, answered as for an unknown id so the route says nothing either way. Every
    // sibling by-id route was gated; this one answered the colour of hidden, deleted, merged and over-cap series. Komga
    // mode has no per-viewer model, so the gate is the owned backend's. Reintroduce by removing it:
    // visibilityGaps.int.test.ts reads the colour of a series in an ungranted library.
    if (OWNED && !(await seriesVisible(id, vc(req)))) return { color: null };
    const row = await one<{ color: string }>('SELECT color FROM series_colors WHERE series_id = $1', [id]);
    if (row?.color) return { color: row.color };
    if (NATIVE_PROGRESS) try {
      const res = await komgaImage(komga.seriesThumbPath!(id));
      if (res.statusCode < 400) {
        const buf = Buffer.from(await res.body.arrayBuffer());
        const hex = await dominantHex(buf);
        await q(
          `INSERT INTO series_colors (series_id, color) VALUES ($1, $2)
           ON CONFLICT (series_id) DO UPDATE SET color = EXCLUDED.color, updated_at = now()`,
          [id, hex],
        );
        return { color: hex };
      }
    } catch {}
    return { color: null };
  });

  // "More like this" — series sharing genres with this one. Since v0.61.0 led by the library series AniList's readers
  // recommend after this one (lib/anilistRelated.ts heldRecs, read from the table, never from AniList), then the genre
  // matches, each series once, eighteen in all. Home's "Because you read" and the reader's "Because you finished this"
  // read it too. Reintroduce the genre matches alone: "More like this leads with the held recommendations" in
  // anilistRelated.int.test.ts finds a genre match first.
  app.get('/api/series/:id/similar', async (req) => {
    const { id } = req.params as { id: string };
    const s = (await komga.series(vc(req), id).catch(() => null)) as any;
    if (!s) return { content: [] };
    // A read that fails leaves the genre matches: the rail they made before v0.61.0.
    const recIds = OWNED ? await heldRecs(id, vc(req)).catch(() => [] as string[]) : [];
    const recs = (await Promise.all(recIds.map((x) => komga.series(vc(req), x).catch(() => null)))).filter(Boolean) as any[];
    const genres = (s?.metadata?.genres ?? []).slice(0, 3);
    const res = genres.length
      ? await komga.searchSeries(vc(req), { condition: { anyOf: genres.map((g: string) => ({ genre: { operator: 'is', value: g } })) } }, 0, 24)
      : { content: [] as any[] };
    // Another edition of this work is not "more like this" (v0.52.0): it is this, in another language, and the
    // switcher under the title already offers it.
    const seen = new Set<string>([id]);
    const content: any[] = [];
    for (const x of [...recs, ...res.content]) {
      if (content.length >= 18) break;
      if (seen.has(x.id) || (s?.workId && x.workId === s.workId)) continue;
      seen.add(x.id);
      content.push(x);
    }
    return { content: await enrichSeries(req, content) };
  });

  /**
   * What AniList relates this series to (v0.61.0, lib/anilistRelated.ts relatedFor): its sequels, prequels, main story,
   * side stories, spin-offs and alternative versions. A held one is the library's series, enriched like every rail, when
   * this viewer may list it -- and left out, never named, when they may not; one the server does not hold is AniList's
   * cover and words (`outside`), unless it is 18+ for the viewer. `lookups: false` and nothing else for a series whose
   * library does not look things up on AniList, or with no checked link. Reads the table only: a page open never asks
   * AniList. Resolved through the series' own visibility first, so a series this viewer may not open is a 404.
   */
  app.get('/api/series/:id/related', async (req) => {
    const { id } = req.params as { id: string };
    await komga.series(vc(req), id);
    if (!OWNED) return { lookups: false, content: [] };
    const r = await relatedFor(id, vc(req));
    const heldIds = r.content.flatMap((e) => ('seriesId' in e ? [e.seriesId] : []));
    const found = (await Promise.all(heldIds.map((x) => komga.series(vc(req), x).catch(() => null)))).filter(Boolean) as any[];
    const byId = new Map((await enrichSeries(req, found)).map((x: any) => [x.id, x]));
    const content: Array<{ relation: string; series?: any; outside?: unknown }> = [];
    for (const e of r.content) {
      if (!('seriesId' in e)) content.push({ relation: e.relation, outside: e.outside });
      else if (byId.has(e.seriesId)) content.push({ relation: e.relation, series: byId.get(e.seriesId) });
    }
    return { lookups: r.lookups, content };
  });

  /**
   * The English, romanised and Japanese titles of the series' AniList entry, for the series page: `{titles}`, null when
   * the series has no checked AniList link, its library's lookups are off, or AniList has no names for it. Kept
   * (lib/otherTitles.ts), so most reads ask nothing. Resolved through the series' own visibility first: a 404 for a
   * series this viewer may not open.
   */
  app.get('/api/series/:id/other-titles', async (req) => {
    const { id } = req.params as { id: string };
    await komga.series(vc(req), id);
    if (!OWNED) return { titles: null };
    return { titles: await otherTitlesFor(id) };
  });

  app.get('/api/series/:id/books', async (req) => {
    const { id } = req.params as { id: string };
    const { page = '0', size = '200', sort } = req.query as Record<string, string>;
    const res = await komga.seriesBooks(vc(req), id, Number(page), Number(size), sort || undefined);
    const content = await booksForUser(req, res.content);
    // An admin's chapter menu copies the file's full path (#136). Nobody else is told where anything is on the host.
    if (!actsAsAdmin(req) || !OWNED) return { ...res, content };
    const paths = await bookPaths(content.map((b: any) => b.id));
    return { ...res, content: content.map((b: any) => (paths.has(b.id) ? { ...b, path: paths.get(b.id) } : b)) };
  });

  /**
   * The chapters the sources list that this server does not hold, with the reason each is absent -- the
   * ghost rows on the series page. Read from the listing the updater persisted at the last check, never
   * from the sources themselves: a page open is not a reason to hit a site, and "as of the last check" is
   * the truthful answer anyway (lib/seriesListing.ts).
   *
   * Resolved through the same visibility gate as the series itself: `komga.series` throws 404 for anything
   * this viewer cannot open, so a capped member cannot learn what a walled-off series is missing. The
   * downloader's error text names hosts and paths, so `reason` goes to admins only.
   */
  app.get('/api/series/:id/listing', async (req) => {
    const { id } = req.params as { id: string };
    await komga.series(vc(req), id);
    // The slow archive's boundary rides along (#117): a number it will fetch reads 'archive', and `archive` is
    // its line on the page, or null.
    const f = await one<{ chapter_floor: number | null; archive_boundary: number | null }>(
      `SELECT chapter_floor, (SELECT a.boundary FROM archive_queue a WHERE a.series_id = s.id AND a.state IN ('queued', 'paused')) AS archive_boundary
         FROM lib_series s WHERE id = $1`, [id]);
    const floor = f?.chapter_floor == null ? null : Number(f.chapter_floor);
    const archiveBoundary = f?.archive_boundary == null ? null : Number(f.archive_boundary);
    // How the series is numbered and why (#116): the series page's notice. Every viewer who can open the series
    // reads it -- it explains the numbers they see; the controls beside it are the admin's.
    // `deletedAsGhosts` (lib/deletedGhosts.ts): the admin's "Show deleted chapters as ghosts", for every viewer -- the
    // page draws a deliberately deleted chapter as a ghost row from it. Here rather than in the series' admin block,
    // which only an admin is sent.
    const [listing, numbering, archive, deletedAsGhosts] = await Promise.all([
      listingFor(id, { floor, archiveBoundary, admin: actsAsAdmin(req), userId: userIdOf(req) }),
      numberingSummary(id),
      archiveSummaryFor(id, userIdOf(req)).catch(() => null),
      deletedAsGhostsOn(),
    ]);
    return { ...listing, numbering, archive, deletedAsGhosts };
  });

  /**
   * The runs of chapter numbers the series is missing (#236), for the reader's "Chapters 44–99 are missing here" as it
   * moves on to the next chapter: the Health card's own rule, less the runs an admin ignored there (lib/seriesGaps.ts).
   * Behind the series' own gate, like the listing: `komga.series` answers 404 for a series this viewer cannot open.
   */
  app.get('/api/series/:id/gaps', async (req) => {
    const { id } = req.params as { id: string };
    await komga.series(vc(req), id);
    return { gaps: await seriesGaps(id) };
  });

  /**
   * Mark chapters this server does not hold read, or un-mark them (#69): the ghost rows' read tick. The body
   * names numbers; lib/listingProgress resolves each one -- a number the library holds (a chapter that landed
   * since the page loaded, or a tombstone) is marked on its row like any chapter, a listed number with no row
   * becomes a listing_progress mark, anything else is `not_listed`.
   *
   * ⚠️ THE LISTING IS THE AUTHORISATION, as it is for a manual fetch, and the series gate is the listing
   * route's own: `komga.series` throws 404 for anything this viewer cannot open, so a walled-off member can
   * neither mark nor probe which numbers a hidden series lists. NOT gated on canDownload: a mark touches only
   * the caller's own rows and costs no bytes, so a member who may not fetch may still keep track. NOT gated on
   * komga_ghost_chapters either: that switch is about what a paired phone sees, and the page has always drawn
   * these rows.
   *
   * ⚠️ Bounded: at most LISTING_MARK_MAX numbers, each finite in 0..1e6 -- the numbers are cast to real[], and a
   * value past float4 range made Postgres throw 22003 as a 500 on the fetch route (sources.ts). Reintroduce by
   * dropping `.max(1e6)`: "a mark request is bounded" in listingProgress.int.test.ts reads 500.
   *
   * ⚠️ ONE tracker push per request, and only when a POST moved something: the write is set-based precisely so
   * a 500-number tick is not 500 AniList calls (lib/progress writeProgress pushes on every completed write).
   * The push itself counts marks only as a contiguous run (lib/trackers seriesProgressFor). A DELETE pushes
   * nothing, which leaves the tracker ahead -- the safe direction. Neither writes reading_events.
   * ⚠️ New marks alone push only with komga_ghost_chapters on: with it off seriesProgressFor ignores them, so
   * the push could only repeat the number already sent -- outbound traffic v0.42.0 never made. A number marked
   * on its own chapter row (`viaBook`) is ordinary progress and pushes either way. Reintroduce by pushing on
   * `marked` regardless: "with the ghost switch off, a mark sends nothing to a tracker" in
   * listingProgress.int.test.ts sees a push.
   */
  const listingMarkBody = z.object({
    numbers: z.array(z.number().finite().min(0).max(1e6)).min(1).max(LISTING_MARK_MAX),
  });
  app.post('/api/series/:id/listing-progress', async (req) => {
    const { id } = req.params as { id: string };
    const { numbers } = listingMarkBody.parse(req.body ?? {});
    await komga.series(vc(req), id);
    const uid = userIdOf(req);
    const r = await markNumbers(uid, id, numbers, 'web');
    if (r.viaBook > 0 || (r.marked > 0 && (await ghostsEnabled()))) pushSeriesProgressAsync(uid, id);
    return { ok: true, marked: r.marked, viaBook: r.viaBook, skipped: r.skipped };
  });
  app.delete('/api/series/:id/listing-progress', async (req) => {
    const { id } = req.params as { id: string };
    const { numbers } = listingMarkBody.parse(req.body ?? {});
    await komga.series(vc(req), id);
    const r = await unmarkNumbers(userIdOf(req), id, numbers);
    return { ok: true, unmarked: r.unmarked, viaBook: r.viaBook };
  });

  /** When the series' sources were last listed, as the listing routes report it. */
  const checkedAtOf = async (id: string): Promise<string | null> => {
    const s = await one<{ source_checked_at: Date | null }>('SELECT source_checked_at FROM lib_series WHERE id = $1', [id]);
    const v = s?.source_checked_at ?? null;
    return v == null ? null : v instanceof Date ? v.toISOString() : new Date(v).toISOString();
  };

  /**
   * Who scanlates this series: one entry per group with how much it released, which chapters, when the
   * last was, its rhythm and whether it has gone quiet, and how many of its chapters are on this server.
   *
   * From the persisted listing's copies plus the group stamps on the files -- never from the sources on a
   * page open, for the reason the ghost list gives. Same visibility gate as the series: `komga.series`
   * throws 404 for anything this viewer cannot open, so a walled-off member cannot learn who releases a
   * series they cannot see. Any viewer who can open the series may read it; ranking and blocking the
   * groups is the admin route (GET /api/admin/series/:id/scanlators), which carries these same figures.
   */
  app.get('/api/series/:id/groups', async (req) => {
    const { id } = req.params as { id: string };
    await komga.series(vc(req), id);
    // A notice chapter the admin hides (lib/noticeChapters.ts) is nobody's release here either: a listed number by
    // what the listing says of it, a file by its own pages.
    const rows = await q<{ number: number; copies: ListingCopy[] }>(
      `SELECT l.number, l.copies FROM series_listing l WHERE l.series_id = $1 AND NOT ${noticeListed('l')}`, [id]);
    const copies: StatCopy[] = [];
    for (const r of rows) for (const c of r.copies ?? []) copies.push({ ...c, number: Number(r.number) });
    // Live rows only: a tombstone's group is a file that is no longer here, and "3 on this server" has to
    // count what a reader can open.
    const onDisk = await q<{ number: number; scanlator: string | null }>(
      `SELECT b.number, b.scanlator FROM lib_books b
        WHERE b.series_id = $1 AND b.pruned_at IS NULL AND b.scanlator IS NOT NULL AND NOT ${noticeBook('b.id')}`, [id]);
    return { checkedAt: await checkedAtOf(id), content: groupStats(copies, onDisk.map((b) => ({ number: Number(b.number), scanlator: b.scanlator }))) };
  });

  /**
   * Every version of every listed chapter: per number, each copy the sources list with its group, language,
   * page count and date, flagged `chosen` (the copy the release rules picked), `blocked` (every group on it
   * is blocked by the effective preferences -- shown so a person can pick it anyway) and `onDisk` (this
   * copy is the one on this server, as far as the file's stamps can tell).
   *
   * `onDisk` is best effort by construction. A file is stamped with the source it came from and the group
   * string it was released under, not with a chapter id, so a copy is "on disk" when a live row for the
   * number came from the same source and its group stamp splits to the same set of groups; a row with no
   * group stamp at all (a file the scanner found, or one from before v0.31.0) can only be matched to the
   * chosen copy, which is the one the sweep would have taken -- and such a row usually has no source stamp
   * either (setBookMeta writes both columns together, and nothing else writes them), so an unknown
   * provenance matches the chosen copy from any source rather than none. A number listed before v0.33.0
   * has an empty `copies` until its next check, and the client hides the versions pill for it.
   *
   * `chosen` is what the rules would take, so a `blocked` number -- every copy dropped, the first kept in
   * `chosen` only for display (lib/seriesListing.ts) -- has no chosen copy at all: the rules took nothing.
   *
   * v0.62.0, chapters in the series' language (lib/copyLanguage.ts): a copy's `otherLanguage` is its language when it
   * is known to be another than the series' -- a copy the rules never take, labelled so the sheet can say why -- and
   * the answer's `otherLanguage` lists the chapters HERE in another language that a copy in the series' language can
   * replace: the notice above the chapter list, whose Fetch them again (POST /api/admin/series/:id/chapters/refetch)
   * replaces each file in place. Only a file that route can replace (the downloader's own path in the download root),
   * only a number with such a copy, and nothing at all for a series whose language no source serves (languageRules).
   */
  app.get('/api/series/:id/versions', async (req) => {
    const { id } = req.params as { id: string };
    await komga.series(vc(req), id);
    // Not the versions of a notice the admin hides, by what the listing says of it (lib/noticeChapters.ts).
    const rows = await q<{ number: number; title: string | null; source_id: string; status: string; chosen: { sourceId?: string } | null; copies: ListingCopy[] }>(
      `SELECT l.number, l.title, l.source_id, l.status, l.chosen, l.copies FROM series_listing l
        WHERE l.series_id = $1 AND NOT ${noticeListed('l')} ORDER BY l.number`, [id]);
    const books = await q<{ id: string; number: number; source_id: string | null; scanlator: string | null; source_chapter_id: string | null;
                             chapter_name: string | null; lang: string | null; root: string | null; file: string; number_end: number | null }>(
      `SELECT id, number, source_id, scanlator, source_chapter_id, chapter_name, lang, root, file, number_end
         FROM lib_books WHERE series_id = $1 AND pruned_at IS NULL`, [id]);
    const booksOf = new Map<number, typeof books>();
    for (const b of books) {
      const n = Number(b.number);
      const list = booksOf.get(n);
      if (list) list.push(b); else booksOf.set(n, [b]);
    }
    const prefs = await effectivePrefsFor(await readSeriesPrefs(id));
    const blockedKeys = new Set(prefs.blocked.map(normGroup).filter(Boolean));
    const keysOf = (groups: string[]) => groups.map(normGroup).filter(Boolean).sort().join('\n');
    const names = new Map<string, string>();
    const sourceName = (sid: string) => {
      let n = names.get(sid);
      if (n === undefined) { n = getSource(sid)?.name ?? sid; names.set(sid, n); }
      return n;
    };
    const series = await one<{ folder: string; source_id: string | null }>('SELECT folder, source_id FROM lib_series WHERE id = $1', [id]);
    const followed = [
      ...(series?.source_id ? [series.source_id] : []),
      ...(await q<{ source_id: string }>('SELECT source_id FROM series_sources WHERE series_id = $1', [id])).map((f) => f.source_id),
    ];
    const { inLanguage } = await languageRulesFor(id, followed).catch((): LanguageRules => ({}));
    /** A copy's language when it is known to be another than the series'; null when it is the series' or unknown. */
    const otherLanguageOf = (c: { lang?: string | null; source?: string | null }) =>
      inLanguage && !inLanguage(c) ? copyLang(c) : null;
    let otherLanguage: { series: string; langs: string[]; bookIds: string[] } | null = null;
    if (inLanguage && series) {
      const replaceable = new Set(rows.filter((r) => r.copies?.some((c) => inLanguage(c))).map((r) => Number(r.number)));
      const tally = new Map<string, number>();
      const bookIds: string[] = [];
      for (const b of books) {
        const number = Number(b.number);
        if (b.number_end != null || b.root !== DL_ROOT || !isOwnChapterFile(b.file, series.folder, number) || !replaceable.has(number)) continue;
        const lang = otherLanguageOf({ lang: b.lang, source: b.source_id });
        if (!lang) continue;
        bookIds.push(b.id);
        tally.set(lang, (tally.get(lang) ?? 0) + 1);
      }
      if (bookIds.length) {
        otherLanguage = {
          series: (await seriesLanguage(id)).lang,
          langs: [...tally].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([l]) => l),
          bookIds,
        };
      }
    }
    return {
      checkedAt: await checkedAtOf(id),
      otherLanguage,
      content: rows.map((r) => {
        const number = Number(r.number);
        const here = booksOf.get(number) ?? [];
        // Copies from one source and one group under different titles are different posts that share a number
        // (#116), and the group stamp cannot tell them apart: the chapter name the file was saved under can.
        const titleOf = (c: ListingCopy) => (c.title ?? r.title ?? '').trim();
        const namesDiffer = (c: ListingCopy) => (r.copies ?? []).some((o) => o !== c && o.source === c.source
          && keysOf(o.groups ?? []) === keysOf(c.groups ?? []) && titleOf(o) !== titleOf(c));
        // A chapter-id stamp decides only when it names one of this number's copies. One that names none -- the
        // engine re-created its chapter ids (a reinstall), or the stamp outlived a replacement from another copy
        // -- says nothing about which copy the file is, and the group and name rule below still can (#116 review).
        // Reintroduce by trusting any stamp: "a stamp that names no listed copy falls back to the group" in
        // groupsAndVersions.int.test.ts shows no copy on disk.
        const stamped = (b: { source_chapter_id: string | null }) =>
          !!b.source_chapter_id && (r.copies ?? []).some((o) => o.sourceId === b.source_chapter_id);
        return {
          number,
          copies: (r.copies ?? []).map((c) => {
            // Reintroduce by dropping the status check: chapter 5 in groupsAndVersions.int.test.ts reads
            // chosen AND blocked on one copy, and the page shows both pills on a version nobody chose.
            const chosen = r.status !== 'blocked' && c.source === r.source_id && c.sourceId === r.chosen?.sourceId;
            const keys = keysOf(c.groups ?? []);
            return {
              key: `${c.source}:${c.sourceId}`,
              source: c.source,
              sourceName: sourceName(c.source),
              // The copy's own title (v0.49.0); a row stored before copies had titles lends its own.
              // Reintroduce by dropping it: "every version carries its own title" in groupsAndVersions.int.test.ts
              // reads undefined.
              title: c.title ?? r.title ?? null,
              groups: c.groups ?? [],
              scanlator: c.scanlator ?? null,
              lang: c.lang ?? null,
              otherLanguage: otherLanguageOf(c),
              pages: c.pages ?? null,
              publishedAt: c.publishedAt ?? null,
              chosen,
              // A copy with no groups is never blocked: the blocklist names groups, and there is none to name.
              blocked: (c.groups ?? []).length > 0 && (c.groups ?? []).every((g) => blockedKeys.has(normGroup(g))),
              // A stamped file must match on source AND groups; an unstamped one is the chosen copy whatever
              // its source column says, NULL included -- on an install older than v0.31.0 most files are
              // NULL there, and requiring the source first left every one of them "not on disk".
              // Reintroduce by requiring `b.source_id === c.source` ahead of the stamp check: chapter 7 in
              // groupsAndVersions.int.test.ts reads [false].
              // A file stamped with the post it came from (v0.49.0, lib_books.source_chapter_id) is that post and no
              // other; the stamps below are for files older than that.
              onDisk: here.some((b) => stamped(b)
                ? b.source_chapter_id === c.sourceId && (b.source_id == null || b.source_id === c.source)
                : b.scanlator
                ? b.source_id === c.source && keysOf(groupsOf({ scanlator: b.scanlator })) === keys
                  && (!namesDiffer(c) || !b.chapter_name || b.chapter_name === chapterName(titleOf(c), number))
                : (b.source_id == null || b.source_id === c.source) && chosen),
            };
          }),
        };
      }),
    };
  });

  app.get('/api/books/:id', async (req) => {
    const { id } = req.params as { id: string };
    const b = await komga.book(vc(req), id);
    return (await booksForUser(req, [b]))[0];
  });

  app.get('/api/books/:id/pages', async (req, reply) => {
    const { id } = req.params as { id: string };
    const pages = await komga.bookPages(vc(req), id);
    // `junk` rides along on the page list rather than being its own request, so the reader and the offline
    // download manifest -- which both read this route -- get it without either knowing the feature exists.
    // A chapter whose pages have not been hashed yet simply comes back with nothing flagged.
    const junk = await junkPagesFor(id).catch(() => new Set<number>());
    // v0.89.0 (#262): the caller's own marks ride along the same way, `mark` on the first page of a pair (lib/spreadMarks.ts):
    // this account's word on where its spreads are, which the reader applies over the detector's joins below.
    const marks = Array.isArray(pages) ? await marksFor(userIdOf(req), id, pages.length).catch(() => new Map()) : new Map();
    const listed = (junk.size || marks.size) && Array.isArray(pages)
      ? pages.map((p: any) => ({ ...p, ...(junk.has(p.number) ? { junk: true } : {}), ...(marks.has(p.number) ? { mark: marks.get(p.number) } : {}) }))
      : pages;
    // #229, opt-in: a reader who turned Join split double pages on asks with ?spreads=1, and the pages a source cut from
    // one spread come back with `join` (which side the next page is on). Only READ here: a chapter not measured yet is
    // queued for the background measure (lib/spreadMeasure.ts) and answered as it is, and `x-spreads: pending` tells the
    // reader to ask again shortly. Without the parameter the list is exactly what it was, and nothing is measured.
    if ((req.query as Record<string, string>).spreads !== '1' || !Array.isArray(listed)) return listed;
    const s = await spreadsFor(id, listed.length);
    reply.header('x-spreads', s.state);
    return s.joins.size ? listed.map((p: any) => (s.joins.has(p.number) ? { ...p, join: s.joins.get(p.number) } : p)) : listed;
  });

  // Mark or un-mark one page by hand. A person's call outranks the heuristic in both directions.
  app.put('/api/books/:id/pages/:n/junk', async (req, reply) => {
    const { id, n } = req.params as { id: string; n: string };
    const page = Number(n);
    const body = (req.body ?? {}) as { junk?: boolean | null };
    // ⚠️ Resolved through the SAME visibility gate as reading the page list, and for a stronger reason than
    // the read side has: this flag is not personal. It changes what every account sees. Writing straight
    // from the params would let a member hide pages in a library they cannot even open, in a chapter nobody
    // with access ever looked at. `bookPages` returns nothing for a book the caller cannot see, which makes
    // "did that resolve?" the whole check -- and it bounds the page number as a side effect.
    // Reintroduce by writing setPageOverride directly from :id and :n: a member with no grant on a library
    // can then flag pages in it, and the flag sticks for the admin too.
    const pages = await komga.bookPages(vc(req), id);
    if (!Array.isArray(pages) || !pages.length) return reply.code(404).send({ error: 'not_found' });
    if (!Number.isInteger(page) || page < 1 || page > pages.length) {
      return reply.code(400).send({ error: 'bad_page' });
    }
    const v = body.junk === null || body.junk === undefined ? null : !!body.junk;
    await setPageOverride(id, page, v);
    return { ok: true };
  });

  // v0.89.0 (#262): this account's word on the pair (n, n + 1) -- `join` shows it as one spread, `split` takes the
  // detector's join apart, null lets the detector's answer stand (lib/spreadMarks.ts). Unlike the flag above it changes
  // nothing for anyone else, and it is still resolved through the page list's visibility gate, which also bounds `n`: it
  // must start a pair. Answers the chapter's marks as they now are. Reintroduce by writing from :id unchecked: "a chapter
  // the account may not open" in spreadMarks.int.test.ts saves a mark on it.
  // `pages`, when sent, is the page count the reader is looking at: a downloaded copy can be an older file of the chapter,
  // whose page numbers are not this file's, so a mark made on it is refused (409) rather than put on other pages.
  app.put('/api/books/:id/pages/:n/spread', async (req, reply) => {
    const { id, n } = req.params as { id: string; n: string };
    const page = Number(n);
    const body = z.object({ mark: z.enum(['join', 'split']).nullable(), pages: z.number().int().min(1).optional() }).safeParse(req.body ?? {});
    if (!body.success) return reply.code(400).send({ error: 'bad_mark' });
    const pages = await komga.bookPages(vc(req), id);
    if (!Array.isArray(pages) || !pages.length) return reply.code(404).send({ error: 'not_found' });
    if (!Number.isInteger(page) || page < 1 || page >= pages.length) return reply.code(400).send({ error: 'bad_page' });
    if (body.data.pages !== undefined && body.data.pages !== pages.length) return reply.code(409).send({ error: 'pages_changed' });
    try {
      return { marks: marksJson(await setMark(userIdOf(req), id, page, body.data.mark, pages.length)) };
    } catch (e) {
      // A chapter with no library row of its own (a Komga-backed server): nothing to keep a mark against.
      if ((e as { code?: string })?.code === '23503') return reply.code(404).send({ error: 'not_found' });
      throw e;
    }
  });

  // Smart-offline plan: the next N unread chapters of each favorite the user should keep offline.
  app.get('/api/offline/plan', async (req) => {
    const uid = userIdOf(req);
    const n = Math.min(10, Math.max(1, Number((req.query as Record<string, string>).perSeries) || 3));
    const favAll = (await q<{ series_id: string }>('SELECT series_id FROM favorites WHERE user_id = $1', [uid])).map((r) => r.series_id);
    // Filtered too: while 18+ is hidden, the smart-offline planner should not be quietly pulling adult
    // chapters onto the device and parking them in Downloads.
    const planShown = await browsableIds(favAll, vc(req));
    const favIds = favAll.filter((id) => planShown.has(id));
    const out: { bookId: string; seriesId: string }[] = [];
    // Every chapter, not the first 1000: past chapter 1000 of One Piece the unread ones were all beyond
    // the page and the plan came back empty.
    for (const sid of favIds) {
      const raw = await komga.seriesBooks(vc(req), sid, 0, 100000, 'metadata.numberSort,asc').catch(() => null);
      if (!raw) continue;
      const books = await booksForUser(req, raw.content);
      // A pruned chapter has no pages to download; planning it would queue a manifest that answers 410.
      const unread = books.filter((b: any) => !b.readProgress?.completed && !b.pruned).slice(0, n);
      for (const b of unread) out.push({ bookId: b.id, seriesId: sid });
    }
    return { content: out };
  });

  app.get('/api/books/:id/next', async (req, reply) => {
    const { id } = req.params as { id: string };
    try {
      return await komga.bookNext(vc(req), id);
    } catch {
      return reply.code(404).send({ error: 'no_next' });
    }
  });

  // Write progress: always to this user's read_progress + history; admin also mirrors to Komga.
  app.put('/api/books/:id/progress', async (req, reply) => {
    const uid = userIdOf(req);
    const { id } = req.params as { id: string };
    const { page, completed, seriesId, deviceId, silent, at, incognito } = progressBody.parse(req.body ?? {});

    let sid: string | undefined;
    let done = completed;
    let unavailable = false;
    // Always resolve the book, and take the series from IT. Which series a chapter belongs to is the server's
    // fact, not the client's, and this lookup used to be skipped exactly when the body carried both a
    // seriesId and completed:true -- the completion ping, and every replay the offline outbox sends. A phone
    // that was offline while an admin merged duplicates then filed finished chapters under the merged-away
    // id: `seriesProgress` (lib/enrich.ts) groups by series_id so they never counted toward the survivor, and the Continue
    // Reading query excludes it via `merged_into IS NULL`, so the series simply vanished from the rail and
    // read as permanently unread. Nothing repaired it afterwards, because the merge's fix-up had already run.
    try {
      const b = await komga.book(vc(req), id);
      sid = b?.seriesId;
      // Safety net for any client: reaching the last page IS completion, even if the client never sends the
      // explicit completed ping (fast scroll-past starved streaks/leaderboard).
      if (!done && reachedEnd(page, b?.media?.pagesCount ?? 0)) done = true;
    } catch (e: any) {
      // A 404 means the chapter is genuinely gone, hidden, or was never this account's to see, and the outbox
      // should drop it. Anything else is the database having a moment -- and since the outbox treats 4xx as
      // permanent, answering that with 404 would make the client throw away a chapter somebody really read.
      if (e?.statusCode !== 404) unavailable = true;
    }
    if (unavailable) return reply.code(503).send({ error: 'unavailable' });

    // No series means the chapter is gone, hidden, or was never visible to this account. That used to fall
    // back to seriesId 'unknown', which migration 0004 made impossible to store: read_progress now has a
    // foreign key to lib_series, and no row has that id, so every such write became a 500. The client that
    // actually hits this is the offline outbox replaying a queued page for a series deleted or merged since
    // -- and a 500 is a retry forever, where a 404 lets it drop the entry.
    if (!sid) return reply.code(404).send({ error: 'not_found' });

    await writeProgress({ userId: uid, bookId: id, seriesId: sid, page, completed: done, silent, deviceId, at, incognito });

    if (NATIVE_PROGRESS && actsAsAdmin(req)) komga.setReadProgress(vc(req), id, page, done).catch(() => {});
    return reply.send({ ok: true });
  });
}
