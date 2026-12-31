// A title added from Discover is not offered again: what the server says of an add before the library has its row.
//
// An add answers at once and downloads afterwards, and its lib_series row is only written when chapter one is scanned in.
// Until then Discover said "not in the library" -- and went on saying it for up to a minute after, since that answer had
// been read into the library index. Going back to Discover and searching the title showed it as never added; adding it
// again during the first chapter fetched every chapter twice.
//
// Skipped automatically unless TEST_DATABASE_URL is set (CI provides a throwaway Postgres service).
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const DSN = process.env.TEST_DATABASE_URL;
let ROOT = '';
if (DSN) {
  ROOT = mkdtempSync(join(tmpdir(), 'yomi-added-'));
  process.env.DL_ROOT = ROOT;
  process.env.DOWNLOAD_MIN_GAP_MS = '0';
  process.env.DOWNLOAD_PAGE_GAP_MS = '0';
  process.env.MIN_FREE_GB = '0';
  process.env.DATABASE_URL = DSN;
  process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret-at-least-16-chars';
  process.env.CONFIG_DIR = process.env.CONFIG_DIR || join(ROOT, 'config');
  process.env.LIBRARY_BACKEND = 'owned';
}
const skip = DSN ? false : 'set TEST_DATABASE_URL to run';
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const SRC = 'dadd-src';
const USERS = ['dadd-admin', 'dadd-other'];
const PIXEL = Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), Buffer.alloc(400, 7)]);
/** The titles, by their id on the source. Each one's first chapter waits on its gate. */
const TITLES: Record<string, string> = { lands: 'Dadd Moon Harbor', fails: 'Dadd Broken Lantern', links: 'Dadd Elsewhere', mixed: 'Dadd Half Elsewhere' };
/** Chapters listed with no pages, as MangaDex lists a link to another site; every other one says nothing of its pages. */
const LINKS: Record<string, number[]> = { links: [1, 2], mixed: [1] };
const gates: Record<string, { wait: Promise<void>; open: () => void }> = {};
for (const id of Object.keys(TITLES)) {
  let open: () => void = () => {};
  gates[id] = { wait: new Promise<void>((r) => { open = r; }), open: () => open() };
}

/** How often the pages of a link were asked for. */
let linkAsks = 0;
let q: any, app: any;
const realFetch = globalThis.fetch;
const H: Record<'admin' | 'other', Record<string, string>> = { admin: {}, other: {} };

before(async () => {
  if (!DSN) return;
  const { migrate } = await import('../src/lib/migrate');
  ({ q } = (await import('../src/lib/db')) as any);
  const { registerAdapter } = await import('../src/lib/sources');
  await migrate();
  const items = () => Object.entries(TITLES).map(([sourceId, title]) => ({ sourceId, source: SRC, title }));
  registerAdapter({
    id: SRC, name: 'Zzz dadd', lang: 'en',
    async search() { return items(); },
    async latest() { return items(); },
    async getSeries(sid: string) { return { sourceId: sid, source: SRC, title: TITLES[sid] }; },
    async listChapters(sid: string) {
      return [1, 2].map((n) => ({ number: n, title: `Chapter ${n}`, sourceId: `${sid}/${n}`, ...(LINKS[sid]?.includes(n) ? { pages: 0 } : {}) }));
    },
    async getPageUrls(chapter: string) {
      const sid = chapter.split('/')[0];
      if (sid === 'links') linkAsks++;
      await gates[sid].wait;
      if (sid === 'fails' || LINKS[sid]?.includes(Number(chapter.split('/')[1]))) throw new Error('no such chapter');
      return [`https://example.invalid/${chapter}/0.png`];
    },
  } as any);
  // No online lookups: these names are nobody's work.
  await q('UPDATE server_settings SET discover_lookups = false WHERE id = 1');
  (await import('../src/lib/discoverIdentity')).lookupsChanged();
  await q('DELETE FROM lib_series WHERE source_id = $1', [SRC]);
  await q('DELETE FROM source_health WHERE source_id = $1', [SRC]);
  await q('DELETE FROM users WHERE username = ANY($1)', [USERS]);
  const mk = async (name: string) => (await q(`INSERT INTO users (username, display_name, password_hash, role, auth_kind)
    VALUES ($1,$1,'x','admin','password') RETURNING id`, [name]))[0].id as string;
  const ids = { admin: await mk(USERS[0]), other: await mk(USERS[1]) };
  globalThis.fetch = (async () => new Response(PIXEL, { status: 200, headers: { 'content-type': 'image/png' } })) as typeof fetch;
  app = (await import('fastify')).default();
  await app.register((await import('@fastify/jwt')).default, { secret: process.env.JWT_SECRET! });
  for (const mod of ['sources', 'catalog']) await app.register((await import(`../src/routes/${mod}`)).default);
  await app.ready();
  for (const who of ['admin', 'other'] as const) H[who] = { authorization: `Bearer ${app.jwt.sign({ sub: ids[who], role: 'admin' })}` };
});

after(async () => {
  for (const g of Object.values(gates)) g.open();
  if (!DSN) return;
  // The jobs' own last scans, so none of them puts a row back after the cleanup.
  const { scanCount } = await import('../src/lib/library');
  for (let n = -1; n !== scanCount();) { n = scanCount(); await sleep(300); }
  await app?.close();
  globalThis.fetch = realFetch;
  await q('DELETE FROM lib_series WHERE source_id = $1', [SRC]).catch(() => {});
  await q('DELETE FROM source_health WHERE source_id = $1', [SRC]).catch(() => {});
  await q('UPDATE server_settings SET discover_lookups = true WHERE id = 1').catch(() => {});
  await q('DELETE FROM users WHERE username = ANY($1)', [USERS]).catch(() => {});
  rmSync(ROOT, { recursive: true, force: true });
});

const get = async (url: string, who: 'admin' | 'other' = 'admin') => {
  const r = await app.inject({ method: 'GET', url, headers: H[who] });
  assert.equal(r.statusCode, 200, r.body);
  return r.json();
};
/** The title's search card, as Discover's search draws it. */
const card = async (sid: string, who: 'admin' | 'other' = 'admin') =>
  (await get('/api/sources/search-all?q=dadd&wait=3000', who)).content.find((g: any) => g.title === TITLES[sid]);
const add = async (sid: string) => {
  const r = await app.inject({ method: 'POST', url: '/api/sources/add', headers: H.admin, payload: { source: SRC, sourceId: sid } });
  assert.equal(r.statusCode, 200, r.body);
  return r.json();
};
const rows = async (sid: string) => q('SELECT id FROM lib_series WHERE source_id = $1 AND source_series_id = $2', [SRC, sid]);
/** Well inside the minute the index is kept for, so an index nobody refreshed fails it. */
async function until(what: string, f: () => Promise<boolean>, ms = 10_000): Promise<void> {
  for (const t0 = Date.now(); !(await f()); await sleep(25)) if (Date.now() - t0 > ms) assert.fail(`timed out waiting for ${what}`);
}

test('an add still fetching its first chapter is held, for whoever added it', { skip }, async () => {
  assert.equal((await card('lands')).inLibrary, false, 'PREMISE: not in the library yet');
  assert.equal((await add('lands')).started, true, 'PREMISE: it downloads after answering');
  assert.equal((await rows('lands')).length, 0, 'PREMISE: the library has no row for it yet');

  const mine = await card('lands');
  assert.equal(mine.inLibrary, true, 'the search offers it again');
  assert.equal(mine.owned, true);
  // It is no series yet, so nothing names one: a card's link and the dialog's edition block go by this id.
  assert.equal(mine.librarySeriesId, undefined, 'a card names a series that does not exist');
  const listed = (await get(`/api/sources/latest?source=${SRC}`)).content.find((r: any) => r.sourceId === 'lands');
  assert.deepEqual([listed.inLibrary, listed.owned, listed.librarySeriesId], [true, true, undefined], 'the wall offers it again');
  // The page asks again about names nobody has placed, and lays the answer over the rows.
  assert.deepEqual((await get(`/api/discover/works?keys=${encodeURIComponent(mine.work)}`)).works, { [mine.work]: { work: mine.work, owned: true } });
  // Reintroduce by dropping the `by` filter in routes/sources.ts discoverIndex: the other account reads it as held.
  assert.equal((await card('lands', 'other')).inLibrary, false, 'someone else is told of an add that may be private');
  assert.equal((await card('fails')).inLibrary, false, 'another title on the same source reads as held');
});

test('an add that landed is held at once, for everyone, and is one series', { skip }, async () => {
  // The searches above read the library while it had no row: that answer must not outlive the row.
  gates.lands.open();
  await until('the search to name the series', async () => !!(await card('lands')).librarySeriesId);
  const [row, ...more] = await rows('lands');
  assert.equal(more.length, 0, 'one add made more than one series');
  const mine = await card('lands');
  assert.deepEqual([mine.inLibrary, mine.librarySeriesId], [true, row.id]);
  assert.equal((await card('lands', 'other')).inLibrary, true);
});

test('an add whose first chapter failed can be added again', { skip }, async () => {
  await add('fails');
  assert.equal((await card('fails')).inLibrary, true, 'PREMISE: held while it is tried');
  gates.fails.open();
  // Reintroduce by never clearing pendingAdds: the title reads as held for good, with nothing in the library.
  await until('the failed add to be offered again', async () => !(await card('fails')).inLibrary);
  assert.equal((await rows('fails')).length, 0, 'PREMISE: nothing landed');
});

test('an add of links to another site is kept, and Health offers to find it elsewhere', { skip }, async () => {
  const answer = await add('links');
  assert.deepEqual([answer.nothing, answer.links, answer.started, answer.chapters], [true, true, false, 0], 'an add that can fetch nothing says it started');
  const [row, ...more] = await q('SELECT id, chapter_floor FROM lib_series WHERE source_id = $1 AND source_series_id = $2', [SRC, 'links']);
  assert.equal(more.length, 0);
  assert.equal(answer.seriesId, row.id);
  // Not a nothing-yet add's floor, above all it lists: the source found next is asked for these very chapters.
  assert.equal(row.chapter_floor, null, 'a source found later would only bring new chapters');
  const mine = await card('links');
  assert.deepEqual([mine.inLibrary, mine.librarySeriesId], [true, row.id], 'the search offers it again');
  assert.deepEqual((await q('SELECT numbers FROM series_scout WHERE series_id = $1', [row.id]))[0]?.numbers, [1, 2], 'nobody looks for it on another source');

  // Where a person looks for it. Downloads: a failed card saying why, that opens the series and has nothing to try again.
  const waiting = async () => (await get('/api/sources/jobs')).content.find((j: any) => j.title === TITLES.links);
  const shown = await waiting();
  assert.deepEqual([shown?.status, shown?.seriesId, shown?.reasonSaid?.[0]?.code, shown?.left, shown?.mine],
    ['error', row.id, 'job.undownloadable', undefined, true], 'Downloads does not say it needs a source');
  // The Library, in its first order (the newest chapter): "a series with no chapters is found where it was added".
  const found1 = await app.inject({ method: 'POST', url: '/api/series/search', headers: H.admin, payload: { sort: 'lastModified,desc', size: 100 } });
  assert.equal(found1.statusCode, 200, found1.body);
  assert.equal(found1.json().content[0].id, row.id, 'a series just added is at the end of the Library');

  // The scheduled check tries none of them: a link fails every time, and three tries each filled Health with failures.
  // Reintroduce by dropping the `pages === 0` line in lib/updater.ts: both chapters are asked for.
  const { updateSeries } = await import('../src/lib/updater');
  gates.links.open();
  linkAsks = 0;
  await updateSeries(row.id);
  assert.equal(linkAsks, 0, 'the check asks for the pages of a link');
  assert.equal((await q('SELECT 1 FROM chapter_failures WHERE series_id = $1', [row.id])).length, 0);

  // Reintroduce by dropping `linked` in lib/health.ts frozenSeries: no row, since the source itself works.
  const { frozenSeries } = await import('../src/lib/health');
  const health = async () => (await frozenSeries()).items.find((i) => i.seriesId === row.id);
  const found = await health();
  assert.deepEqual([found?.detailSaid?.[0]?.code, found?.actions, found?.sourceId], ['job.undownloadable', ['find_sources', 'ignore'], undefined], 'Health does not offer another source for this series alone');
  // A source that hosts a chapter ends it.
  await q(`UPDATE series_listing SET chosen = jsonb_set(chosen, '{pages}', '12') WHERE series_id = $1 AND number = 2`, [row.id]);
  assert.equal(await health(), undefined, 'a series with a chapter to download is still listed');
  // And the card goes by itself once a chapter is here. Reintroduce by dropping sweepLinkCards: it stays until dismissed.
  await q('UPDATE lib_series SET books_count = 1 WHERE id = $1', [row.id]);
  assert.equal(await waiting(), undefined, 'the card stays although the series has a chapter');
});

test('a first chapter that is a link does not drop an add with chapters to download', { skip }, async () => {
  gates.mixed.open();
  // Reintroduce by leaving links in toFetch: chapter 1 fails, and the title is never in the library.
  assert.equal((await add('mixed')).chapters, 1, 'the link is counted among the chapters to fetch');
  await until('the search to name the series', async () => !!(await card('mixed')).librarySeriesId);
  assert.equal((await rows('mixed')).length, 1);
  const held = await q('SELECT b.number FROM lib_books b JOIN lib_series s ON s.id = b.series_id WHERE s.source_id = $1 AND s.source_series_id = $2', [SRC, 'mixed']);
  assert.deepEqual(held.map((b: any) => Number(b.number)), [2]);
});
