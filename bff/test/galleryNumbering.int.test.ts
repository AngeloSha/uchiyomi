// Galleries (#294) against a real library: the real Suwayomi adapter over an in-process engine, the add route and the
// sweep. galleryNumbering.test.ts holds the pure half.
//
// A listing marked GALLERY -- two or more rows of an adult extension, every one unnumbered or every one posted as 0 --
// is added as a posting-ordered series, 1..n kept in series_post_numbers. The mark changes nothing for a series
// already in a library: its parts stay where its files are (chapter 0), so the first sweep after an upgrade fetches
// nothing again under a new number. And one row is never a gallery: a prologue at 0, or with no number, is added by
// the source's numbers, so the real chapter 1 is stored as 1 when it comes, not as 2.
//
// Skipped automatically unless TEST_DATABASE_URL is set.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const DSN = process.env.TEST_DATABASE_URL;
let ROOT = '';
let DL = '';
if (DSN) {
  ROOT = mkdtempSync(join(tmpdir(), 'uchiyomi-gal-'));
  DL = join(ROOT, 'dl');
  mkdirSync(DL, { recursive: true });
  process.env.DL_ROOT = DL;
  process.env.LIBRARY_ROOT = join(ROOT, 'lib');
  process.env.CACHE_DIR = join(ROOT, 'cache');
  process.env.DATABASE_URL = DSN;
  process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret-at-least-16-chars';
  process.env.CONFIG_DIR = process.env.CONFIG_DIR || '/tmp/uchiyomi-test-config';
  process.env.LIBRARY_BACKEND = 'owned';
  process.env.MIN_FREE_GB = '0';
  process.env.DOWNLOAD_MIN_GAP_MS = '0';
  process.env.DOWNLOAD_PAGE_GAP_MS = '0';
  process.env.UPDATER_LIST_TIMEOUT_MS = '5000';
  process.env.UCHIYOMI_PING_URL = '';
}
const skip = DSN ? false : 'set TEST_DATABASE_URL to run';

const LIB = 'lib_gal';
/** Two extensions on one in-process engine: a safe one and an adult one (the engine's isNsfw). */
const SAFE = '470001', ADULT = '470002';
const SAFE_NAME = 'Gallery Safe (test)', ADULT_NAME = 'Gallery Adult (test)';
const PIXEL = Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), Buffer.alloc(400, 7)]);
const realFetch = globalThis.fetch;

let q: any, app: any, updater: any, token = '', adminId = '';

/** What the engine holds: manga id -> its title and its chapter rows as Suwayomi answers them. */
const mangas = new Map<number, { title: string; rows: any[] }>();
/** How many page lists the engine was asked for: one per chapter a download started. */
let pagesAsked = 0;
/** A row as the engine lists it: `n` is chapterNumber (-1 is the engine's "no number"), `k` its place, oldest first. */
const row = (id: number, n: number, k: number, name?: string) => ({
  id, chapterNumber: n, name: name ?? '', sourceOrder: k, uploadDate: String(Date.UTC(2026, 0, k)), pageCount: 1, url: `/g/${id}`,
});

const gqlFor = (remote: string) => (async (query: string, variables: Record<string, unknown> = {}) => {
  const m = mangas.get(Number(variables.id));
  if (/fetchChapterPages/.test(query)) {
    pagesAsked++;
    return { fetchChapterPages: { pages: [`https://example.invalid/${variables.chapterId}/p1.png`] } };
  }
  if (/fetchChapters:true/.test(query)) return { fetchMangaAndChapters: { manga: { sourceId: remote }, chapters: m?.rows ?? [] } };
  if (/fetchManga:true/.test(query)) {
    return { fetchMangaAndChapters: { manga: m ? { id: Number(variables.id), title: m.title, sourceId: remote, url: `/m/${variables.id}` } : null } };
  }
  throw new Error(`the test engine does not answer: ${query.slice(0, 80)}`);
}) as any;

before(async () => {
  if (!DSN) return;
  // Pages from the test engine; nothing else leaves the machine (the add's AniList art call gets a 404 at once).
  globalThis.fetch = (async (u: any) =>
    String(u).includes('example.invalid') ? new Response(PIXEL, { status: 200, headers: { 'content-type': 'image/png' } }) : new Response('', { status: 404 })) as typeof fetch;
  const { migrate } = await import('../src/lib/migrate');
  await migrate();
  ({ q } = (await import('../src/lib/db')) as any);
  updater = await import('../src/lib/updater');
  const { registerAdapter } = await import('../src/lib/sources');
  const { makeSuwayomiAdapter } = await import('../src/lib/sources/suwayomi/sources');
  registerAdapter(makeSuwayomiAdapter({ id: SAFE, name: SAFE_NAME, lang: 'en', supportsLatest: false, isNsfw: false }, gqlFor(SAFE)));
  registerAdapter(makeSuwayomiAdapter({ id: ADULT, name: ADULT_NAME, lang: 'en', supportsLatest: false, isNsfw: true }, gqlFor(ADULT)));
  await q('DELETE FROM source_health WHERE source_id = ANY($1)', [[`sw:${SAFE}`, `sw:${ADULT}`]]);
  await q(`INSERT INTO libraries (id, name, path) VALUES ($1,'Galleries',$1) ON CONFLICT (id) DO NOTHING`, [LIB]);
  await q('DELETE FROM lib_series WHERE folder LIKE $1 OR folder LIKE $2', [`${SAFE_NAME}/%`, `${ADULT_NAME}/%`]);

  const Fastify = (await import('fastify')).default;
  const jwt = (await import('@fastify/jwt')).default;
  app = Fastify();
  await app.register(jwt, { secret: process.env.JWT_SECRET! });
  await app.register((await import('../src/routes/sources')).default);
  await app.ready();
  await q(`DELETE FROM users WHERE username = 'gal-admin'`);
  adminId = (await q(`INSERT INTO users (username, display_name, password_hash, role, auth_kind)
                      VALUES ('gal-admin','gal-admin','x','admin','password') RETURNING id`))[0].id;
  token = `Bearer ${app.jwt.sign({ sub: adminId, role: 'admin' })}`;
});

after(async () => {
  globalThis.fetch = realFetch;
  if (!DSN) return;
  await app?.close();
  await q('DELETE FROM lib_series WHERE folder LIKE $1 OR folder LIKE $2', [`${SAFE_NAME}/%`, `${ADULT_NAME}/%`]).catch(() => {});
  await q('DELETE FROM source_health WHERE source_id = ANY($1)', [[`sw:${SAFE}`, `sw:${ADULT}`]]).catch(() => {});
  await q('DELETE FROM libraries WHERE id = $1', [LIB]).catch(() => {});
  await q(`DELETE FROM users WHERE username = 'gal-admin'`).catch(() => {});
  rmSync(ROOT, { recursive: true, force: true });
});

/**
 * A series a library already holds from before the gallery mark: numbering left to the detector, chapter 0 on disk
 * (`Chapter 0.cbz`, as the add of an all-zero listing wrote it), and its listing at 0. `removed` is a series taken out
 * of the library with its files left, which an add of the same folder brings back.
 */
async function seedHeld(id: string, remote: string, name: string, manga: number, opts: { removed?: boolean } = {}) {
  const folder = `${name}/${mangas.get(manga)!.title}`;
  await q(`INSERT INTO lib_series (id, source, title, folder, books_count, library_id, source_id, source_series_id, auto_update, deleted_at)
           VALUES ($1,$2,$3,$4,1,$5,$6,$7,true,$8)`,
    [id, name, mangas.get(manga)!.title, folder, LIB, `sw:${remote}`, String(manga), opts.removed ? new Date() : null]);
  mkdirSync(join(DL, folder), { recursive: true });
  writeFileSync(join(DL, folder, 'Chapter 0.cbz'), 'x'.repeat(100));
  await q(`INSERT INTO lib_books (id, series_id, source, file, number, title, root, source_id)
           VALUES ($1,$2,$3,$4,0,'Chapter 0',$5,$6)`, [`${id}_b0`, id, name, `${folder}/Chapter 0.cbz`, DL, `sw:${remote}`]);
  await q(`INSERT INTO series_listing (series_id, number, title, source_id, chosen, status, copies) VALUES ($1, 0, 'Chapter 0', $2, '{}'::jsonb, 'available', '[]'::jsonb)`,
    [id, `sw:${remote}`]);
  return folder;
}
const listed = async (id: string) =>
  (await q('SELECT number::float8 AS n FROM series_listing WHERE series_id = $1 ORDER BY number', [id])).map((x: any) => Number(x.n));
const numberingOf = async (id: string) =>
  (await q('SELECT numbering, numbering_pending FROM lib_series WHERE id = $1', [id]))[0];
const storedPosts = async (id: string) =>
  (await q('SELECT post_id, number::float8 AS n, gone_at IS NOT NULL AS gone FROM series_post_numbers WHERE series_id = $1 ORDER BY number', [id]))
    .map((x: any) => [x.post_id, Number(x.n), x.gone]);
const add = (remote: string, manga: number) => app.inject({
  method: 'POST', url: '/api/sources/add', headers: { authorization: token },
  payload: { source: `sw:${remote}`, sourceId: String(manga), chapterFrom: 'none' },
});

test('a series already in a library whose one chapter is numbered 0 keeps it there, and the sweep fetches nothing', { skip }, async () => {
  // Reintroduce by numbering a lone 0 as a one-part gallery (galleryChapters for one row whose number is 0, as #470 first
  // did): the prologue is listed as chapter 1, which the library does not hold, and the sweep downloads it again.
  mangas.set(101, { title: 'One Prologue', rows: [row(1011, 0, 1, 'Prologue')] });
  const id = 's_gal_one';
  const folder = await seedHeld(id, SAFE, SAFE_NAME, 101);
  pagesAsked = 0;
  const r = await updater.updateSeries(id, 5);
  assert.equal(r.outcome, 'ok', JSON.stringify(r));
  assert.equal(r.added, 0, 'nothing new');
  assert.equal(pagesAsked, 0, 'the post on disk as chapter 0 was not fetched again under another number');
  assert.deepEqual(await listed(id), [0], 'listed at the number its file has');
  assert.equal(existsSync(join(DL, folder, 'Chapter 1.cbz')), false);
  assert.deepEqual(await numberingOf(id), { numbering: null, numbering_pending: null });
});

test('an adult gallery already in a library at chapter 0 is not fetched again as chapters 1 to n', { skip }, async () => {
  // Reintroduce by numbering the parts 1..n in the adapter (galleryChapters for an all-zero listing, as #470 first did):
  // the sweep lists 1, 2, 3 beside the 0 on disk and downloads every part again.
  mangas.set(102, { title: 'Old Gallery', rows: [row(1023, 0, 3), row(1022, 0, 2), row(1021, 0, 1)] });
  const id = 's_gal_old';
  const folder = await seedHeld(id, ADULT, ADULT_NAME, 102);
  pagesAsked = 0;
  const r = await updater.updateSeries(id, 5);
  assert.equal(r.outcome, 'ok', JSON.stringify(r));
  assert.equal(r.added, 0);
  assert.equal(pagesAsked, 0, 'no part was downloaded under a new number');
  assert.deepEqual(await listed(id), [0], 'no rows at 1..n beside chapter 0');
  for (const n of [1, 2, 3]) assert.equal(existsSync(join(DL, folder, `Chapter ${n}.cbz`)), false, `Chapter ${n}.cbz`);
  assert.deepEqual(await storedPosts(id), [], 'and no posting numbers stored for it');
  assert.deepEqual(await numberingOf(id), { numbering: null, numbering_pending: null }, 'its numbering is left as it was');
});

test('an adult gallery added back over its chapter 0 keeps it, and is not sent for review', { skip }, async () => {
  // Reintroduce by honouring the mark over a folder that holds books (drop `!books` from addNumbering's gallery): the
  // series comes back waiting for a renumber review it never asked for, listing nothing it can fetch.
  mangas.set(103, { title: 'Removed Gallery', rows: [row(1032, 0, 2), row(1031, 0, 1)] });
  const id = 's_gal_back';
  await seedHeld(id, ADULT, ADULT_NAME, 103, { removed: true });
  const r = await add(ADULT, 103);
  assert.equal(r.statusCode, 200, r.body);
  assert.equal(r.json().seriesId, id, 'PREMISE: the removed row is the one brought back');
  assert.deepEqual(await numberingOf(id), { numbering: null, numbering_pending: null });
  assert.deepEqual(await listed(id), [0], 'listed as its file is numbered');
  assert.deepEqual(await storedPosts(id), []);
});

test('a new series whose only row is a prologue is added by the source\'s numbers, so its chapter 1 is stored as 1', { skip }, async () => {
  // Reintroduce by marking a one-row listing GALLERY (`rows.length >= 1` in the adapter's gate): the adult prologue is
  // added in posting order for good, it becomes 1 and the real chapter 1 is stored as 2.
  const cases: Array<[string, string, number, any, number]> = [
    // [remote, name, manga, the prologue row, the number it is listed under]
    [SAFE, SAFE_NAME, 104, row(1041, 0, 1, 'Prologue'), 0],
    [ADULT, ADULT_NAME, 105, row(1051, 0, 1, 'Prologue'), 0],
    // No number at all: one row is still numbered 1 by the adapter, as it always was, but not marked a gallery.
    [SAFE, SAFE_NAME, 106, row(1061, -1, 1, 'Prologue'), 1],
  ];
  for (const [remote, name, manga, prologue, at] of cases) {
    mangas.set(manga, { title: `Prologue Only ${manga}`, rows: [prologue] });
    const r = await add(remote, manga);
    assert.equal(r.statusCode, 200, r.body);
    const id = r.json().seriesId;
    const n = await numberingOf(id);
    assert.notEqual(n.numbering, 'posting_order', `${name} ${manga}: one row is not a gallery`);
    assert.equal(n.numbering_pending, null);
    assert.deepEqual(await storedPosts(id), [], `${manga}: no posting numbers stored`);
    assert.deepEqual(await listed(id), [at], `${manga}: listed under the source's number`);
    if (at !== 0) continue;
    // The first real chapter arrives.
    mangas.get(manga)!.rows = [prologue, row(manga * 10 + 2, 1, 2, 'The Start')];
    const u = await updater.updateSeries(id, 5);
    assert.equal(u.outcome, 'ok', JSON.stringify(u));
    assert.deepEqual(await listed(id), [0, 1], `${name} ${manga}: chapter 1 is chapter 1`);
  }
});

test('a new adult gallery posted all at 0 is numbered 1 to n by posting order, and keeps those numbers', { skip }, async () => {
  // The intent of #470. Reintroduce by dropping the mark (no GALLERY in the adapter): the add lists one chapter 0 and the
  // other parts are versions of it that never download.
  // Listed newest first, as an engine that counts from the top answers; unnamed, as the engine sends a bare gallery.
  mangas.set(107, { title: 'New Gallery', rows: [row(1073, 0, 3), row(1072, 0, 2), row(1071, 0, 1)] });
  const d = await app.inject({ method: 'GET', url: `/api/sources/detail?source=sw:${ADULT}&sourceId=107`, headers: { authorization: token } });
  assert.equal(d.statusCode, 200, d.body);
  const detail = d.json();
  assert.deepEqual({ count: detail.count, first: detail.first, last: detail.last }, { count: 3, first: 1, last: 3 }, 'the dialog counts the parts');
  assert.equal(detail.numbering.applied, 'posting_order');
  assert.deepEqual(detail.numbering.biggest, { number: 0, posts: 3 }, 'and says why: three posts all numbered 0');
  assert.deepEqual(detail.numbering.alt, { count: 1, first: 0, last: 0 }, 'the source\'s own reading, for the switch');

  const r = await add(ADULT, 107);
  assert.equal(r.statusCode, 200, r.body);
  const id = r.json().seriesId;
  assert.deepEqual(await numberingOf(id), { numbering: 'posting_order', numbering_pending: null });
  assert.deepEqual(await storedPosts(id), [['1071', 1, false], ['1072', 2, false], ['1073', 3, false]], 'oldest first, kept');
  const rows = await q('SELECT number::float8 AS n, copies FROM series_listing WHERE series_id = $1 ORDER BY number', [id]);
  assert.deepEqual(rows.map((x: any) => [Number(x.n), x.copies.length, x.copies[0]?.title]),
    [[1, 1, 'Chapter 1'], [2, 1, 'Chapter 2'], [3, 1, 'Chapter 3']], 'one post per number, each named for its own number');

  // The source deletes the second part and posts a fourth: the others keep their numbers and the second leaves a hole.
  mangas.get(107)!.rows = [row(1074, 0, 3), row(1073, 0, 2), row(1071, 0, 1)];
  const u = await updater.updateSeries(id, 5);
  assert.equal(u.outcome, 'ok', JSON.stringify(u));
  assert.deepEqual(await listed(id), [1, 3, 4]);
  assert.deepEqual(await storedPosts(id), [['1071', 1, false], ['1072', 2, true], ['1073', 3, false], ['1074', 4, false]]);
  const named = await q('SELECT number::float8 AS n, copies FROM series_listing WHERE series_id = $1 AND number = 4', [id]);
  assert.equal(named[0]?.copies?.[0]?.title, 'Chapter 4', 'a part numbered by the sweep is named for its number too');
});
