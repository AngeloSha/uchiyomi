// Online matches carry the series' name (v0.55.7, #168), where they are stored: the backdrop's lazy AniList lookup (the
// cover, the banner and the tracker link), an add's AniList art, the art backfill's hunt, Edit details → Cover → Use the
// first page, and Health's Duplicate series, which groups only links known to be the series'.
//
// Kedryn's case: a comic with no online source took a manga's cover and banner, and the manga's AniList link, because
// AniList's answer to a title search was stored with no look at its name. The rule itself is onlineMatch.test.ts; the
// recheck of what was stored before is matchCheck.int.test.ts.
//
// Driven through the real routes over real CBZ chapters, with AniList, Kitsu and the art hosts faked at globalThis.fetch:
// nothing here reaches the network. Skipped automatically unless TEST_DATABASE_URL is set.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'fs';
import { mkdir, rm, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';

const DSN = process.env.TEST_DATABASE_URL;
const ROOT = join(tmpdir(), `uchiyomi-onlinematch-${process.pid}`);
if (DSN) {
  process.env.DATABASE_URL = DSN;
  process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret-at-least-16-chars';
  process.env.CONFIG_DIR = process.env.CONFIG_DIR || '/tmp/uchiyomi-test-config';
  process.env.LIBRARY_BACKEND = 'owned';
  process.env.LIBRARY_ROOT = join(ROOT, 'library');
  process.env.DL_ROOT = join(ROOT, 'downloads');
  process.env.CACHE_DIR = join(ROOT, 'cache');
  process.env.DOWNLOAD_PAGE_GAP_MS = '0';
  process.env.DOWNLOAD_MIN_GAP_MS = '0';
  process.env.MIN_FREE_GB = '0';
}
const skip = DSN ? false : 'set TEST_DATABASE_URL to run';

// eslint-disable-next-line @typescript-eslint/no-var-requires
const AdmZip = require('adm-zip');

const FOLDERS = { morgan: 'Zzz Om Morgan Lost', sasaki: 'Zzz Om Sasaki to Miyano', first: 'Zzz Om First Page', hunt: 'Zzz Om Hunt', privacy: 'Zzz Om Private', dupA: 'Zzz Om Dup A', dupB: 'Zzz Om Dup B',
  pick: 'Zzz Om Pick Me Up', pickNew: 'Zzz Om Pick Me Up Again' };
const ID: Record<keyof typeof FOLDERS | 'addMiss' | 'addHit' | 'addPrivate' | 'addMoving', string> = {} as any;
const ADMIN = 'om-admin';
// The art hosts: a literal public address, so the cover proxy's SSRF guard needs no DNS to let the fake answer.
const RED = 'https://1.1.1.1/om/red.png';
const BLUE = 'https://1.1.1.1/om/blue.png';
const MANGA_COVER = 'https://s4.anilist.co/file/anilistcdn/media/manga/cover/large/bx9001-om.jpg';
const MANGA_BANNER = 'https://s4.anilist.co/file/anilistcdn/media/manga/banner/9001-om.jpg';
// v0.103.1: an anthology whose synonyms carry both Pick Me Up folders' names -- on AniList's servers, so its pictures are
// known to be its own -- and the manhwa whose own titles they are, its pictures blue.
const ANTHOLOGY_COVER = 'https://s4.anilist.co/file/anilistcdn/media/manga/cover/large/bx9101-om.jpg';
const ANTHOLOGY_BANNER = 'https://s4.anilist.co/file/anilistcdn/media/manga/banner/9101-om.jpg';
const ANTHOLOGY = {
  id: 9101, type: 'MANGA', title: { romaji: 'Zzz Om Gekka Bijin', english: null, native: null }, synonyms: ['Zzz Om Yaei', 'Zzz Om Pick Me Up', 'Zzz Om Pick Me Up Again'],
  countryOfOrigin: 'JP', coverImage: { extraLarge: ANTHOLOGY_COVER }, bannerImage: ANTHOLOGY_BANNER, relations: { edges: [] },
};
const MANHWA = {
  id: 9102, type: 'MANGA', title: { romaji: 'Zzz Om Pick Me Up Again', english: 'Zzz Om Pick Me Up', native: null }, synonyms: [],
  countryOfOrigin: 'KR', coverImage: { extraLarge: BLUE }, bannerImage: BLUE, relations: { edges: [] },
};

let app: any, q: any, sharp: any;
let adminAuth: Record<string, string> = {}, adminCookie = '';
const png: Record<'red' | 'blue' | 'green', Buffer> = {} as any;
/** Every AniList search, by what it asked. */
const asked: string[] = [];
/** Runs after a fake AniList request has started but before its answer returns. */
let duringAniList: ((title: string) => Promise<void>) | null = null;

/** What AniList answers a title search with: the manga "Sasaki to Miyano" for the comic, the entry itself for the rest. */
function aniListAnswer(s: string): unknown {
  const sasaki = {
    id: 9001, title: { romaji: 'Sasaki to Miyano', english: 'Zzz Om Sasaki to Miyano', native: '佐々木と宮野' }, synonyms: [],
    countryOfOrigin: 'JP', coverImage: { extraLarge: MANGA_COVER }, bannerImage: MANGA_BANNER, relations: { edges: [] },
  };
  if (s === 'Zzz Om Sasaki to Miyano' || s === 'Zzz Om Add Hit' || s === 'Zzz Om Add Private' || s === 'Zzz Om Add Moving') {
    return { ...sasaki, title: { ...sasaki.title, english: s } };
  }
  // The search's first answer for Pick Me Up is the anthology, as it is on AniList.
  if (s === FOLDERS.pick || s === FOLDERS.pickNew) return ANTHOLOGY;
  // SEARCH_MATCH's best guess for a title AniList does not have: somebody else's manga.
  if (s.startsWith('Zzz Om')) return { ...sasaki, id: 9002, title: { romaji: 'Sasaki to Miyano', english: 'Sasaki and Miyano', native: null } };
  return null;
}

function fakeNetwork() {
  globalThis.fetch = (async (input: any, init?: RequestInit) => {
    const url = new URL(String(input?.url ?? input));
    if (url.host === 'graphql.anilist.co') {
      const body = JSON.parse(String(init?.body ?? '{}'));
      const s = String(body?.variables?.s ?? '');
      asked.push(s);
      await duringAniList?.(s);
      if (/type:ANIME/.test(body.query)) {
        return Response.json({ data: { Media: s.startsWith('Zzz Om') ? { title: { romaji: 'Sasaki and Miyano: Graduation' }, synonyms: [], bannerImage: 'https://s4.anilist.co/file/anilistcdn/media/anime/banner/77-x.jpg' } : null } });
      }
      // v0.103.1: the online-match check's entries by id, and the search's next answers -- for Pick Me Up, the anthology
      // and then the manhwa. Nothing else is known by id, as before.
      if (/\bid_in\b/.test(body.query)) {
        const known = [ANTHOLOGY, MANHWA].filter((m) => (body.variables?.ids ?? []).includes(m.id));
        return Response.json({ data: { Page: { media: known } } });
      }
      if (/Page\(/.test(body.query)) return Response.json({ data: { Page: { media: s === FOLDERS.pick || s === FOLDERS.pickNew ? [ANTHOLOGY, MANHWA] : [] } } });
      return Response.json({ data: { Media: aniListAnswer(s) } });
    }
    if (url.hostname === 'kitsu.io') {
      return Response.json({ data: [{ attributes: { canonicalTitle: 'Zzz Om Hunt: Dark Novels', titles: {}, abbreviatedTitles: [], coverImage: { original: 'https://media.kitsu.app/spin.jpg' } } }] });
    }
    if (url.href === RED) return new Response(png.red, { status: 200, headers: { 'content-type': 'image/png' } });
    if (url.href === BLUE) return new Response(png.blue, { status: 200, headers: { 'content-type': 'image/png' } });
    if (url.hostname === 'example.invalid') return new Response(png.green, { status: 200, headers: { 'content-type': 'image/png' } });
    return new Response('not here', { status: 404 });
  }) as typeof fetch;
}

/** A folder of two chapters of green pages. */
async function folder(name: string) {
  await mkdir(join(ROOT, 'library', name), { recursive: true });
  for (const ch of [1, 2]) {
    const zip = new AdmZip();
    for (const n of [1, 2]) zip.addFile(`${n}.png`, png.green);
    await writeFile(join(ROOT, 'library', name, `Chapter ${ch}.cbz`), zip.toBuffer());
  }
}

/** Which colour a served picture mostly is. */
async function colourOf(bytes: Buffer): Promise<'red' | 'green' | 'blue'> {
  const { channels } = await sharp(bytes).stats();
  const [r, g, b] = channels.map((c: any) => c.mean);
  return r >= g && r >= b ? 'red' : g >= b ? 'green' : 'blue';
}

const ids = () => Object.values(ID).filter(Boolean);

before(async () => {
  if (!DSN) return;
  sharp = (await import('sharp')).default;
  png.red = await sharp({ create: { width: 60, height: 90, channels: 3, background: '#d01010' } }).png().toBuffer();
  png.blue = await sharp({ create: { width: 300, height: 80, channels: 3, background: '#1020d0' } }).png().toBuffer();
  png.green = await sharp({ create: { width: 60, height: 90, channels: 3, background: '#10c020' } }).png().toBuffer();
  ({ q } = await import('../src/lib/db'));
  await (await import('../src/lib/migrate')).migrate();
  await rm(ROOT, { recursive: true, force: true });
  await mkdir(join(ROOT, 'downloads'), { recursive: true });
  await q(`DELETE FROM lib_series WHERE folder LIKE 'Zzz Om%'`);
  for (const f of Object.values(FOLDERS)) await folder(f);
  await (await import('../src/lib/library')).persistScan();
  for (const [k, f] of Object.entries(FOLDERS)) ID[k as keyof typeof FOLDERS] = (await q(`SELECT id FROM lib_series WHERE folder = $1`, [f]))[0].id;
  await q(`DELETE FROM users WHERE username = $1`, [ADMIN]);
  const adminId = (await q(`INSERT INTO users (username, display_name, password_hash, role, auth_kind) VALUES ($1,$1,'x','admin','password') RETURNING id`, [ADMIN]))[0].id;
  const { IMG_COOKIE } = await import('../src/lib/auth');
  const Fastify = (await import('fastify')).default;
  app = Fastify();
  await app.register((await import('@fastify/cookie')).default);
  await app.register((await import('@fastify/jwt')).default, { secret: process.env.JWT_SECRET! });
  await app.register((await import('../src/routes/images')).default);
  await app.register((await import('../src/routes/catalog')).default);
  await app.register((await import('../src/routes/admin')).default);
  await app.ready();
  adminCookie = `${IMG_COOKIE}=${app.jwt.sign({ sub: adminId, typ: 'img' })}`;
  adminAuth = { authorization: `Bearer ${app.jwt.sign({ sub: adminId, role: 'admin' })}` };
  fakeNetwork();
});

const realFetch = globalThis.fetch;
after(async () => {
  globalThis.fetch = realFetch;
  if (!DSN) return;
  await app?.close();
  for (const t of ['series_trackers', 'series_art', 'series_overrides', 'series_colors']) await q(`DELETE FROM ${t} WHERE series_id = ANY($1)`, [ids()]);
  await q(`DELETE FROM lib_books WHERE series_id = ANY($1)`, [ids()]);
  await q(`DELETE FROM lib_series WHERE id = ANY($1)`, [ids()]);
  await q(`DELETE FROM libraries WHERE id IN ('om-no-anilist','om-yes-anilist','om-add-private')`).catch(() => {});
  await q(`DELETE FROM users WHERE username = $1`, [ADMIN]);
  await rm(ROOT, { recursive: true, force: true });
  await (await import('../src/lib/db')).pool.end();
});

const img = (path: string) => app.inject({ method: 'GET', url: path, headers: { cookie: adminCookie } });
const art = async (id: string) => (await q(`SELECT banner, cover, checked_at FROM series_art WHERE series_id = $1`, [id]))[0] ?? null;
const link = async (id: string) => (await q(`SELECT external_id, linked_by, checked_at FROM series_trackers WHERE series_id = $1 AND provider = 'anilist'`, [id]))[0] ?? null;

test("another work's answer to the backdrop's title search is stored as a miss: no cover, no banner, no link", { skip }, async () => {
  // Reintroduce by returning AniList's entry unchecked (fetchAniListArt without namesMatch): the comic stores the manga's
  // cover and banner and is linked to it -- the first assertion reads the manga's banner.
  const r = await img(`/img/series/${ID.morgan}/backdrop`);
  assert.equal(r.statusCode, 200, r.body.slice(0, 160));
  assert.ok(asked.includes(FOLDERS.morgan), 'AniList was not asked at all');
  const a = await art(ID.morgan);
  assert.ok(a, 'a miss is a stored row, as a 404 is: without one every view asks again');
  assert.equal(a.banner, null, "another work's banner was stored");
  assert.equal(a.cover, null, "another work's cover was stored");
  assert.ok(a.checked_at, 'a row the backdrop writes is checked');
  assert.equal(await link(ID.morgan), null, "the series was linked to another work's AniList entry");
  // Not asked again on the next view: the miss stands.
  const before = asked.filter((s) => s === FOLDERS.morgan).length;
  assert.equal((await img(`/img/series/${ID.morgan}/backdrop?style=banner`)).statusCode, 200);
  assert.equal((await img(`/img/series/${ID.morgan}/thumb`)).statusCode, 200);
  assert.equal(asked.filter((s) => s === FOLDERS.morgan).length, before, 'AniList was asked again on the next view');
});

test('an answer named as the series is stored, linked, and both are marked checked', { skip }, async () => {
  assert.equal((await img(`/img/series/${ID.sasaki}/backdrop`)).statusCode, 200);
  const a = await art(ID.sasaki);
  assert.deepEqual([a?.banner, a?.cover], [MANGA_BANNER, MANGA_COVER], 'the right entry\'s art was not kept');
  assert.ok(a.checked_at);
  const l = await link(ID.sasaki);
  assert.equal(l?.external_id, '9001');
  assert.equal(l?.linked_by, null, 'an automatic link');
  assert.ok(l?.checked_at, 'a link written by the art lookup is checked (lib/trackers.ts linkSeries)');
});

test('the first page, chosen, keeps online art away -- and Reset to automatic gives it back', { skip }, async () => {
  const { heroServable } = await import('../src/lib/autoHero');
  const { artBackfillTargets } = await import('../src/routes/admin');
  const { fetchCoverImage, UnfetchableCoverUrl } = await import('../src/routes/images');
  const id = ID.first;
  await q(`INSERT INTO series_art (series_id, banner, cover, checked_at) VALUES ($1, $2, $3, now())`, [id, BLUE, RED]);
  const thumb = async () => colourOf((await img(`/img/series/${id}/thumb`)).rawPayload);
  const banner = async () => colourOf((await img(`/img/series/${id}/backdrop?style=banner`)).rawPayload);
  const put = (body: Record<string, unknown>) => app.inject({ method: 'PUT', url: `/api/admin/series/${id}/art`, headers: adminAuth, payload: body });
  assert.equal(await thumb(), 'red', 'the stored cover is not the cover to start with');
  assert.equal(await banner(), 'blue');
  assert.equal((await heroServable([id])).has(id), false, 'a series with a banner of its own has no banner made from its pages');

  const r = await put({ kind: 'cover', mode: 'first_page' });
  assert.equal(r.statusCode, 200, r.body);
  assert.equal((await q(`SELECT cover FROM series_overrides WHERE series_id = $1`, [id]))[0]?.cover, 'first_page');
  const payload = (await app.inject({ method: 'GET', url: `/api/series/${id}`, headers: adminAuth })).json();
  assert.equal(payload.overrides?.cover, 'first_page', 'Edit details cannot tell the choice from a link');
  const { artOverview } = await import('../src/lib/seriesArt');
  // The tab answers a page at a time (#471), and puts an overridden series last: on a shared test database this one can
  // be past the first page, so the tile is looked for page by page.
  const tile = async () => {
    for (let offset = 0; ; offset += 200) {
      const page = await artOverview({ limit: 200, offset });
      const found = page.content.find((t) => t.id === id);
      if (found || offset + 200 >= page.total) return found;
    }
  };
  assert.deepEqual([(await tile())?.first_page, (await tile())?.override_cover], [true, true], 'Admin → Art cannot tell the choice from a link');
  assert.equal(await thumb(), 'green', 'the cover is not the first page');
  // Reintroduce by reading series_art for it in backdropRecipe: the stored banner is drawn, and this reads blue.
  assert.equal(await banner(), 'green', "the series' banner is still the one found online");
  // Reintroduce by dropping the first-page half of heroEligible: no banner is made from its pages.
  assert.equal((await heroServable([id])).has(id), true, 'no banner from its own pages is offered in its place');
  // The backfill hunts for a series with no banner -- the comic above, whose lookup was a miss -- but not once its cover
  // is the first page by choice. Reintroduce by dropping the condition from artBackfillTargets: it is hunted for again.
  const hunted = async () => (await artBackfillTargets()).some((t) => t.id === ID.morgan);
  assert.ok(await hunted(), 'a series with no banner is not hunted for: the next assertion would prove nothing');
  assert.equal((await app.inject({ method: 'PUT', url: `/api/admin/series/${ID.morgan}/art`, headers: adminAuth, payload: { kind: 'cover', mode: 'first_page' } })).statusCode, 200);
  assert.ok(!(await hunted()), 'the backfill still hunts art for a series whose cover is the first page by choice');
  await app.inject({ method: 'PUT', url: `/api/admin/series/${ID.morgan}/art`, headers: adminAuth, payload: { kind: 'cover', mode: 'reset' } });
  // Nothing found online is touched by the choice: Reset to automatic shows it again.
  assert.deepEqual(Object.values(await art(id)).slice(0, 2), [BLUE, RED], 'the choice threw away what was found online');
  // A banner is not a first page, and a link is not the sentinel.
  assert.equal((await put({ kind: 'banner', mode: 'first_page' })).statusCode, 400);
  assert.equal((await put({ kind: 'cover', mode: 'url', url: 'first_page' })).statusCode, 400);
  // v0.55.6 after a rollback reads the sentinel as a link it cannot fetch -- and falls back to the same first page.
  await assert.rejects(fetchCoverImage('first_page'), (e: unknown) => e instanceof UnfetchableCoverUrl);

  assert.equal((await put({ kind: 'cover', mode: 'reset' })).statusCode, 200);
  assert.equal((await tile())?.first_page, false);
  assert.equal(await thumb(), 'red', 'Reset to automatic did not give the automatic cover back');
  assert.equal(await banner(), 'blue');
  assert.equal((await heroServable([id])).has(id), false);
});

test("an add keeps AniList's art only from an entry named as the series", { skip }, async () => {
  const { registerAdapter } = await import('../src/lib/sources');
  const { addSeriesFromSource } = await import('../src/routes/sources');
  const adapter = (id: string, title: string) => ({
    id, name: `Zzz Om ${id}`,
    async search() { return []; },
    async getSeries(sid: string) { return { sourceId: sid, source: id, title, coverUrl: RED }; },
    async listChapters() { return [{ number: 1, title: 'Chapter 1', sourceId: `${id}-c1`, pages: 1 }]; },
    async getPageUrls(chId: string) { return [`https://example.invalid/${chId}/p1.png`]; },
    async latest() { return []; },
  });
  registerAdapter(adapter('om-miss', 'Zzz Om Add Miss') as any);
  registerAdapter(adapter('om-hit', 'Zzz Om Add Hit') as any);
  for (const [k, src] of [['addMiss', 'om-miss'], ['addHit', 'om-hit']] as const) {
    const r = await addSeriesFromSource({ source: src, sourceId: `${src}-1`, wait: true });
    assert.equal(r.ok, true, r.message);
    ID[k] = (await q(`SELECT id FROM lib_series WHERE source_id = $1`, [src]))[0].id;
  }
  // The art lookup runs detached after the add answers: wait for both rows to carry AniList's verdict.
  const settled = async (id: string, done: (a: any) => boolean) => {
    for (let i = 0; i < 100; i++) {
      const a = await art(id);
      if (a && done(a)) return a;
      await new Promise((res) => setTimeout(res, 50));
    }
    return art(id);
  };
  const hit = await settled(ID.addHit, (a) => !!a.banner);
  assert.equal(hit?.banner, MANGA_BANNER, 'the right entry\'s banner was not kept');
  assert.equal(hit?.cover, RED, "the source's own cover gave way to AniList's");
  // The miss: AniList was asked (after the hit's, in the same order), and its answer was another work.
  for (let i = 0; i < 100 && !asked.includes('Zzz Om Add Miss'); i++) await new Promise((res) => setTimeout(res, 50));
  await new Promise((res) => setTimeout(res, 300));
  const miss = await art(ID.addMiss);
  // Reintroduce by returning AniList's entry unchecked (fetchAniListArt without its namesMatch): the manga's banner lands
  // here, from the add's art lookup (routes/sources.ts artByTitle).
  assert.equal(miss?.banner, null, "another work's banner was stored on an add");
  assert.equal(miss?.cover, RED, "the source's cover is the series' cover");

  // A fresh add is assigned by its destination folder before the detached art lookup starts. The destination
  // library's policy must therefore suppress the title request without suppressing the source's own cover.
  registerAdapter(adapter('om-private', 'Zzz Om Add Private') as any);
  await q(`INSERT INTO libraries (id, name, path, anilist_lookup)
           VALUES ('om-add-private','Private adds','Zzz Om om-private',false)
           ON CONFLICT (id) DO UPDATE SET anilist_lookup = false`);
  await q(`INSERT INTO library_paths (library_id, path) VALUES ('om-add-private','Zzz Om om-private')
           ON CONFLICT (path) DO UPDATE SET library_id = EXCLUDED.library_id`);
  const beforePrivate = asked.length;
  const added = await addSeriesFromSource({ source: 'om-private', sourceId: 'om-private-1', wait: true });
  assert.equal(added.ok, true, added.message);
  ID.addPrivate = (await q(`SELECT id FROM lib_series WHERE source_id = 'om-private'`))[0].id;
  await new Promise((res) => setTimeout(res, 300));
  assert.equal(asked.slice(beforePrivate).includes('Zzz Om Add Private'), false,
    'an automatic add sent an opted-out library title to AniList');
  const privateRow = (await q(`SELECT library_id FROM lib_series WHERE id = $1`, [ID.addPrivate]))[0];
  assert.equal(privateRow.library_id, 'om-add-private', 'the test add did not land in the opted-out destination');
  const privateArt = await art(ID.addPrivate);
  assert.equal(privateArt?.cover, RED, "the privacy switch removed the source's own cover");
  assert.equal(privateArt?.banner, null, 'automatic AniList art was stored for an opted-out add');

  // The add starts in an enabled destination, then moves while AniList is answering.  The in-flight answer must not
  // write art/link/type/direction under the stale permission; its source cover is preserved for a later re-enable.
  registerAdapter(adapter('om-moving', 'Zzz Om Add Moving') as any);
  duringAniList = async (title) => {
    if (title !== 'Zzz Om Add Moving') return;
    const row = (await q(`SELECT id FROM lib_series WHERE source_id = 'om-moving'`))[0];
    if (row) await q(`UPDATE lib_series SET library_id = 'om-add-private' WHERE id = $1`, [row.id]);
    duringAniList = null;
  };
  const moving = await addSeriesFromSource({ source: 'om-moving', sourceId: 'om-moving-1', wait: true });
  assert.equal(moving.ok, true, moving.message);
  ID.addMoving = (await q(`SELECT id FROM lib_series WHERE source_id = 'om-moving'`))[0].id;
  for (let i = 0; i < 100 && duringAniList; i++) await new Promise((resolve) => setTimeout(resolve, 25));
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal((await q(`SELECT library_id FROM lib_series WHERE id = $1`, [ID.addMoving]))[0].library_id, 'om-add-private');
  assert.deepEqual(await art(ID.addMoving), { banner: null, cover: RED, checked_at: null },
    'an in-flight implicit add lookup mutated or completed art after the destination opted out');
  assert.equal(await link(ID.addMoving), null, 'an in-flight implicit add lookup linked the opted-out series');
});

test('a source cover added while opted out stays private, then gains missing online art after enabling without being replaced', { skip }, async () => {
  await q(`INSERT INTO libraries (id, name, path, anilist_lookup) VALUES ('om-yes-anilist','Online metadata','Zzz Om Online',true)
           ON CONFLICT (id) DO UPDATE SET anilist_lookup = true`);
  // Seeded by the preceding real add, exactly as production leaves it: its source cover exists, no online lookup was
  // made, and the row remains eligible.  Deleting this row would miss the regression -- any row used to suppress the
  // lazy title lookup forever.
  const seeded = await art(ID.addPrivate);
  assert.equal(seeded?.cover, RED, 'the opted-out add did not retain its source cover');
  assert.equal(seeded?.banner, null);
  assert.equal(seeded?.checked_at, null, 'the skipped online lookup was cached as complete');
  const before = asked.length;
  const hidden = await img(`/img/series/${ID.addPrivate}/backdrop`);
  assert.equal(hidden.statusCode, 200, hidden.body.slice(0, 160));
  assert.equal(asked.length, before, 'a lazy backdrop sent the private library title to AniList');
  assert.deepEqual(await art(ID.addPrivate), seeded, 'the private view changed the source art or cached a miss');

  // The current destination decides at request time.  Moving to an enabled library must enrich the same cover-only
  // row without a restart, cache clear, or destructive replacement of the cover supplied by its source.
  await q(`UPDATE lib_series SET library_id = 'om-yes-anilist' WHERE id = $1`, [ID.addPrivate]);
  // The background match checker validates URLs already found by title; it did not perform this pending title search
  // and must not consume the NULL retry marker before the first view gets a chance to do so.
  const { checkMatches } = await import('../src/lib/matchCheck');
  await checkMatches({ info() {}, warn() {} });
  assert.equal((await art(ID.addPrivate))?.checked_at, null,
    'the match checker consumed a source cover before title enrichment');
  assert.equal((await img(`/img/series/${ID.addPrivate}/backdrop`)).statusCode, 200);
  assert.ok(asked.slice(before).includes('Zzz Om Add Private'), 'moving to an enabled library did not permit the lookup');
  const stored = await art(ID.addPrivate);
  assert.equal(stored?.banner, MANGA_BANNER, 'the missing online banner was not filled');
  assert.equal(stored?.cover, RED, "the source's cover was overwritten by online art");
  assert.ok(stored?.checked_at, 'the enabled lookup did not store its verdict');

  // Turning it back off preserves data already found or checked; the switch is not destructive.
  await q(`UPDATE lib_series SET library_id = 'om-add-private' WHERE id = $1`, [ID.addPrivate]);
  const after = asked.length;
  assert.equal((await img(`/img/series/${ID.addPrivate}/backdrop`)).statusCode, 200);
  assert.equal(asked.length, after, 'existing art triggered another automatic title lookup while disabled');
  assert.deepEqual(await art(ID.addPrivate), stored, 'opting out cleared existing art or its check state');
});

test('a lazy lookup whose series moves to an opted-out library while AniList answers applies no response', { skip }, async () => {
  await q(`UPDATE lib_series SET library_id = 'om-yes-anilist' WHERE id = $1`, [ID.privacy]);
  await q(`DELETE FROM series_art WHERE series_id = $1`, [ID.privacy]);
  await q(`DELETE FROM series_trackers WHERE series_id = $1 AND provider = 'anilist'`, [ID.privacy]);
  let moved = false;
  duringAniList = async (title) => {
    if (title !== FOLDERS.privacy) return;
    moved = true;
    duringAniList = null;
    await q(`UPDATE lib_series SET library_id = 'om-add-private' WHERE id = $1`, [ID.privacy]);
  };
  assert.equal((await img(`/img/series/${ID.privacy}/backdrop`)).statusCode, 200);
  assert.equal(moved, true, 'the test did not move the series during the lookup');
  assert.equal(await art(ID.privacy), null, 'the stale AniList response was cached after the destination opted out');
  assert.equal(await link(ID.privacy), null, 'the stale AniList response linked the opted-out series');
});

test('a move in the final pre-write window atomically refuses art, link, direction and type', { skip }, async () => {
  const { setAniListMutationHooks } = await import('../src/lib/anilistPolicy');
  await q(`UPDATE lib_series SET library_id = 'om-yes-anilist', reading_direction = NULL,
             reading_direction_from = NULL, series_type = NULL, series_type_from = NULL
           WHERE id = $1`, [ID.addPrivate]);
  await q(`DELETE FROM series_trackers WHERE series_id = $1 AND provider = 'anilist'`, [ID.addPrivate]);
  await q(`INSERT INTO series_art (series_id, banner, cover, checked_at) VALUES ($1,NULL,$2,NULL)
           ON CONFLICT (series_id) DO UPDATE SET banner = NULL, cover = EXCLUDED.cover, checked_at = NULL`,
    [ID.addPrivate, RED]);

  let moved = false;
  setAniListMutationHooks({
    async beforeLock(where) {
      if (!('id' in where) || where.id !== ID.addPrivate || moved) return;
      moved = true;
      await q(`UPDATE lib_series SET library_id = 'om-add-private' WHERE id = $1`, [ID.addPrivate]);
    },
  });
  try {
    assert.equal((await img(`/img/series/${ID.addPrivate}/backdrop`)).statusCode, 200);
  } finally {
    setAniListMutationHooks();
  }

  assert.equal(moved, true, 'the lookup did not reach the controlled post-answer write boundary');
  assert.deepEqual(await art(ID.addPrivate), { banner: null, cover: RED, checked_at: null },
    'the response changed or completed art after the atomic policy check refused it');
  assert.equal(await link(ID.addPrivate), null, 'the response linked the series after the move');
  const metadata = (await q(`SELECT reading_direction, reading_direction_from, series_type, series_type_from
                               FROM lib_series WHERE id = $1`, [ID.addPrivate]))[0];
  assert.deepEqual(metadata, { reading_direction: null, reading_direction_from: null, series_type: null, series_type_from: null },
    'the response changed direction or type after the move');
});

test('the backfill stores only what is named as the series: AniList, the anime search, Kitsu and MangaDex alike', { skip }, async () => {
  const { registerAdapter } = await import('../src/lib/sources');
  const { huntArt } = await import('../src/routes/admin');
  const OTHER = 'https://uploads.mangadex.org/covers/11111111-1111-4111-8111-111111111111/other.jpg';
  const MINE = 'https://uploads.mangadex.org/covers/22222222-2222-4222-8222-222222222222/mine.jpg';
  // MangaDex's search, first hit somebody else's: the backfill used to take res[0] whatever it was.
  registerAdapter({
    id: 'mangadex', name: 'MangaDex',
    async search() {
      return [{ sourceId: 'o', source: 'mangadex', title: 'Zzz Om Hunt: Dark Novels', coverUrl: OTHER }, { sourceId: 'm', source: 'mangadex', title: 'Zzz Om Hunt', coverUrl: MINE }];
    },
    async getSeries() { return null; }, async listChapters() { return []; }, async getPageUrls() { return []; }, async latest() { return []; },
  } as any);
  // AniList answers another work for both the title and the harsher one; the anime search a sequel; Kitsu a spin-off.
  // This is an explicit Admin → Art action, so the privacy switch must not make it inert.
  await q(`UPDATE lib_series SET library_id = 'om-add-private' WHERE id = $1`, [ID.hunt]);
  const beforeAniList = asked.length;
  const found = await huntArt({ id: ID.hunt, title: FOLDERS.hunt });
  assert.ok(asked.length > beforeAniList, 'an explicit manual art search was blocked by the automatic-lookup switch');
  const a = await art(ID.hunt);
  assert.equal(a?.banner ?? null, null, 'a banner that is not the series\' was stored');
  // Reintroduce by keeping MangaDex's first hit: the spin-off's cover is stored.
  assert.equal(a?.cover, MINE, 'the cover is not the hit named as the series');
  assert.equal(found, 'cover');
  assert.equal(await link(ID.hunt), null, 'the backfill linked another work');
});

test("an admin's Backfill asks again about a series looked at this month; a run nobody asked for passes it over", { skip }, async () => {
  // #471 made a backfill look hold for 30 days (series_art.looked_at), and the Backfill button -- the only run there is --
  // obeyed it too, so a miss could not be asked again for a month whatever changed. Reintroduce by dropping `$2` from
  // artBackfillTargets' condition: the retry below leaves the series out.
  const { artBackfillTargets } = await import('../src/routes/admin');
  const listed = async (opts?: { retry: boolean }) => (await artBackfillTargets(opts)).some((t) => t.id === ID.morgan);
  const was = (await q(`SELECT looked_at FROM series_art WHERE series_id = $1`, [ID.morgan]))[0]?.looked_at ?? null;
  const lookedAt = (ago: string) => q(
    `INSERT INTO series_art (series_id, looked_at) VALUES ($1, now() - $2::interval)
     ON CONFLICT (series_id) DO UPDATE SET looked_at = EXCLUDED.looked_at`, [ID.morgan, ago]);
  try {
    await lookedAt('3 days');
    assert.ok(!(await listed()), 'a series looked at three days ago is hunted again by a run nobody asked for');
    assert.ok(await listed({ retry: true }), "an admin's Backfill cannot ask again about a series looked at this month");
    await lookedAt('31 days');
    assert.ok(await listed(), 'a look over a month old still keeps the series out');
    // The route is the admin's press, and it is the one that retries.
    const admin = readFileSync(join(__dirname, '..', 'src', 'routes', 'admin.ts'), 'utf8');
    const route = admin.slice(admin.indexOf("app.post('/api/admin/art/backfill'"), admin.indexOf("app.get('/api/admin/art/backfill/status'"));
    assert.match(route, /await artBackfillTargets\(\{ retry: true \}\)/, 'the Backfill button passes over what was looked at this month');
  } finally {
    await q(`UPDATE series_art SET looked_at = $2 WHERE series_id = $1`, [ID.morgan, was]);
  }
});

test('Health groups only links known to be the series\'; an unchecked automatic link groups nothing', { skip }, async () => {
  const { findingOf } = (await import('../src/lib/health')) as any;
  await q(`INSERT INTO series_trackers (series_id, provider, external_id) VALUES ($1,'anilist','om-dup'), ($2,'anilist','om-dup')`, [ID.dupA, ID.dupB]);
  // Reintroduce by reading every link in duplicateSeries: the two unrelated series one title search gave the same wrong
  // entry are a finding -- and Fix everything's merge.
  assert.equal(await findingOf('duplicates', 'anilist:om-dup'), null, 'an unchecked link groups nothing');
  await q(`UPDATE series_trackers SET checked_at = now() WHERE series_id = ANY($1)`, [[ID.dupA, ID.dupB]]);
  assert.ok(await findingOf('duplicates', 'anilist:om-dup'), 'two checked links on one entry are no longer found');
  // A person's link counts as it stands.
  await q(`UPDATE series_trackers SET checked_at = NULL, linked_by = (SELECT id FROM users WHERE username = $2) WHERE series_id = ANY($1)`, [[ID.dupA, ID.dupB], ADMIN]);
  assert.ok(await findingOf('duplicates', 'anilist:om-dup'), "a person's links are not grouped");
});

test("a name that is only a synonym gives way to an entry's own title: a new lookup links the manhwa, and a stored link moves with its pictures", { skip }, async () => {
  // A new lookup (routes/images.ts backdropRecipe): AniList's search answers the anthology, whose synonyms carry the name;
  // its next answers carry the manhwa named so by its own title, and that is what the series gets. Reintroduce by keeping
  // the first answer (lib/anilist.ts fetchAniListArt): the anthology's banner is stored and the series linked to it.
  assert.equal((await img(`/img/series/${ID.pickNew}/backdrop`)).statusCode, 200);
  const fresh = await art(ID.pickNew);
  assert.deepEqual([fresh?.banner, fresh?.cover], [BLUE, BLUE], "the anthology's art was stored for a name that is only one of its synonyms");
  assert.equal((await link(ID.pickNew))?.external_id, '9102', 'the series was linked to the anthology');

  // A stored link, as every release before left one: the anthology's, checked, with its pictures. The pictures made from
  // them are cached under the series' keys -- here its first page, as the anthology's own cannot be fetched in a test.
  await q(`INSERT INTO series_trackers (series_id, provider, external_id, title, checked_at) VALUES ($1, 'anilist', '9101', 'Zzz Om Gekka Bijin', now())`, [ID.pick]);
  await q(`INSERT INTO series_art (series_id, banner, cover, checked_at) VALUES ($1, $2, $3, now())`, [ID.pick, ANTHOLOGY_BANNER, ANTHOLOGY_COVER]);
  const thumb = async () => colourOf((await img(`/img/series/${ID.pick}/thumb`)).rawPayload);
  const banner = async () => colourOf((await img(`/img/series/${ID.pick}/backdrop?style=banner`)).rawPayload);
  assert.equal(await thumb(), 'green');
  assert.equal(await banner(), 'green');
  // The upgrade's pass (lib/matchCheck.ts): the link was checked under the rule before, so it is looked at once more.
  await q(`UPDATE server_settings SET match_check_rule = 1 WHERE id = 1`);
  const { checkMatches } = await import('../src/lib/matchCheck');
  const r = await checkMatches({ info() {}, warn() {} });
  assert.equal(r.moved, 1);
  assert.equal((await link(ID.pick))?.external_id, '9102', 'the stored link stayed on the anthology');
  // Reintroduce by keying the pictures on the series alone (no `rev` in serveLibSeriesThumb / backdropRecipe): the picture
  // made from the anthology's cover is served for the manhwa's.
  assert.equal(await thumb(), 'blue', "the cover made from the anthology's was served after the link moved");
  assert.equal(await banner(), 'blue', "the banner made from the anthology's was served after the link moved");
});
