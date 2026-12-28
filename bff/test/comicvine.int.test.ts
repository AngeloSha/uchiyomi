// ComicVine as a library's metadata provider (#508), driven as it runs: the key in Admin -> Settings, the library's
// choice, the nightly repair's `details` step (the automatic look, then Fill in missing details), and Edit details'
// manual search and link. Behaviour, not the source text. ComicVine and AniList answer through a scripted fetch that
// records every request, so "nothing was sent" is checked, not assumed.
//
// Skipped automatically unless TEST_DATABASE_URL is set.
import test from 'node:test';
import assert from 'node:assert/strict';

const DSN = process.env.TEST_DATABASE_URL;
if (DSN) {
  process.env.DATABASE_URL = DSN;
  process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret-at-least-16-chars';
  process.env.CONFIG_DIR = process.env.CONFIG_DIR || '/tmp/uchiyomi-test-config';
  process.env.LIBRARY_BACKEND = 'owned';
  process.env.UCHIYOMI_PING_URL = '';
}
delete process.env.COMICVINE_API_KEY;
const skip = DSN ? false : 'set TEST_DATABASE_URL to run';

const LIB_CV = 'lib_cv_comics', LIB_AL = 'lib_cv_manga';
const SAGA = 's_cv_saga', BAT = 's_cv_bat', AMBIG = 's_cv_ambig', HAND = 's_cv_hand', MANGA = 's_cv_manga';
const SERIES = [SAGA, BAT, AMBIG, HAND, MANGA];
const KEY = 'cv-secret-key-0123456789';

const VOLUMES: Record<string, any> = {
  Saga: [{ id: 43350, name: 'Saga', start_year: '2012', publisher: { name: 'Image' }, count_of_issues: 66,
    image: { original_url: 'https://cv.invalid/saga.jpg' }, site_detail_url: 'https://comicvine.gamespot.com/saga/4050-43350/',
    description: '<p>The epic of <b>Alana</b> &amp; Marko.</p>' }],
  Batman: [
    { id: 42721, name: 'Batman', start_year: '2011', count_of_issues: 57, image: { original_url: 'https://cv.invalid/bat11.jpg' }, description: '<p>New 52.</p>' },
    { id: 91273, name: 'Batman', start_year: '2016', count_of_issues: 160, image: { original_url: 'https://cv.invalid/bat16.jpg' }, description: '<p>Rebirth.</p>' },
  ],
  Monstress: [{ id: 5, name: 'Monstress', start_year: '2015', count_of_issues: 50, image: { original_url: 'https://cv.invalid/m.jpg' }, description: 'Maika.' }],
};
const cvAsked: Array<{ path: string; query: string | null; key: string | null }> = [];
const anilistAsked: number[][] = [];
const realFetch = globalThis.fetch;

test('ComicVine: only with a key, only for libraries that chose it, never over what is there', { skip }, async (t) => {
  globalThis.fetch = (async (u: any, init?: any) => {
    const url = String(u?.url ?? u);
    if (url.includes('comicvine.gamespot.com/api')) {
      const p = new URL(url);
      cvAsked.push({ path: p.pathname, query: p.searchParams.get('query'), key: p.searchParams.get('api_key') });
      if (p.pathname.endsWith('/search/')) {
        return Response.json({ status_code: 1, error: 'OK', results: VOLUMES[p.searchParams.get('query') ?? ''] ?? [] });
      }
      const id = /4050-(\d+)/.exec(p.pathname)?.[1];
      const v = Object.values(VOLUMES).flat().find((x: any) => String(x.id) === id);
      return v ? Response.json({ status_code: 1, error: 'OK', results: v }) : Response.json({ status_code: 101, error: 'Object Not Found' });
    }
    if (url.includes('graphql.anilist.co')) {
      const body = JSON.parse(String(init?.body ?? '{}'));
      if (!String(body.query).includes('description')) return new Response('{}', { status: 503 });
      const ids: number[] = body.variables?.ids ?? [];
      anilistAsked.push(ids);
      return Response.json({ data: { Page: { media: ids.map((id) => ({ id, description: 'From AniList.', genres: ['Drama'] })) } } });
    }
    return realFetch(u, init);
  }) as typeof fetch;
  const { migrate } = await import('../src/lib/migrate');
  const { q, one } = await import('../src/lib/db');
  const { repairLibrary } = await import('../src/lib/repair');
  const { configureComicVine } = await import('../src/lib/comicvine');
  const Fastify = (await import('fastify')).default;
  const jwt = (await import('@fastify/jwt')).default;
  await migrate();
  // The real fetch path (the global one, scripted above), with no gap: the test's requests need not wait a second.
  configureComicVine({ gapMs: 0 });

  const cleanup = async () => {
    for (const tb of ['series_comicvine', 'series_auto_details', 'series_overrides', 'series_art', 'series_trackers']) {
      await q(`DELETE FROM ${tb} WHERE series_id = ANY($1)`, [SERIES]).catch(() => {});
    }
    await q('DELETE FROM lib_books WHERE series_id = ANY($1)', [SERIES]).catch(() => {});
    await q('DELETE FROM lib_series WHERE id = ANY($1)', [SERIES]).catch(() => {});
    await q(`DELETE FROM libraries WHERE id = ANY($1) OR id IN (SELECT library_id FROM library_paths WHERE path = 'cv-new')`,
      [[LIB_CV, LIB_AL]]).catch(() => {});
    await q(`DELETE FROM users WHERE username = 'cv-admin'`).catch(() => {});
    await q(`UPDATE server_settings SET fill_details = false, comicvine_api_key = NULL WHERE id = 1`).catch(() => {});
  };
  await cleanup();
  await q(`INSERT INTO libraries (id, name, path, anilist_lookup, comicvine_lookup) VALUES
             ($1, 'Comics', '/cv-comics', false, true), ($2, 'Manga', '/cv-manga', true, false)`, [LIB_CV, LIB_AL]);
  const mk = async (id: string, title: string, lib: string, chapters = 0) => {
    await q(`INSERT INTO lib_series (id, source, title, folder, books_count, library_id, auto_update, latest_mtime, created_at)
             VALUES ($1, 'T!cv', $2, $3, $4, $5, false, 1, now())`, [id, title, `T!cv/${title}`, chapters, lib]);
    for (let n = 1; n <= chapters; n++) {
      await q(`INSERT INTO lib_books (id, series_id, source, file, number, title, root) VALUES ($1, $2, 'T!cv', $3, $4, $5, '/library')`,
        [`b_${id}_${n}`, id, `T!cv/${title}/ch${n}.cbz`, n, `Chapter ${n}`]);
    }
  };
  await mk(SAGA, 'Saga', LIB_CV);
  // Named with its year, as comic folders are; it has a description an admin wrote and a cover of its own.
  await mk(BAT, 'Batman (2016)', LIB_CV, 1);
  await q(`INSERT INTO series_overrides (series_id, summary) VALUES ($1, 'My own words.')`, [BAT]);
  await q(`INSERT INTO series_art (series_id, cover) VALUES ($1, 'https://own.invalid/cover.jpg')`, [BAT]);
  // Two volumes of this name and no year: nothing is guessed.
  await mk(AMBIG, 'Batman', LIB_CV);
  await mk(HAND, 'Monstress', LIB_CV);
  // A manga library left on AniList, linked there: its series is never sent to ComicVine.
  await mk(MANGA, 'Monstress', LIB_AL);
  await q(`INSERT INTO series_trackers (series_id, provider, external_id, checked_at) VALUES ($1, 'anilist', '9101', now())`, [MANGA]);

  const admin = (await q<{ id: string }>(
    `INSERT INTO users (username, display_name, password_hash, role, auth_kind) VALUES ('cv-admin','cv-admin','x','admin','password') RETURNING id`))[0].id;
  const app = Fastify();
  await app.register(jwt, { secret: process.env.JWT_SECRET! });
  await app.register((await import('../src/routes/catalog')).default);
  await app.register((await import('../src/routes/admin')).default);
  await app.ready();
  const H = { authorization: `Bearer ${app.jwt.sign({ sub: admin, role: 'admin' })}` };
  const run = () => repairLibrary(undefined, { only: ['details'], userId: admin });
  const link = (id: string) => one<{ volume_id: string | null; linked_by: string | null; publisher: string | null }>(
    'SELECT volume_id, linked_by, publisher FROM series_comicvine WHERE series_id = $1', [id]);
  const auto = (id: string) => one<{ summary: string | null; summary_from: string | null }>('SELECT summary, summary_from FROM series_auto_details WHERE series_id = $1', [id]);
  const art = async (id: string) => (await one<{ cover: string | null }>('SELECT cover FROM series_art WHERE series_id = $1', [id]))?.cover ?? null;
  const settings = (payload: Record<string, unknown>) => app.inject({ method: 'PATCH', url: '/api/admin/settings', headers: H, payload });

  try {
    // Reintroduce by dropping comicVineLookups' key check: a ComicVine request goes out with no key.
    await t.test('PREMISE: no key, nothing is sent to ComicVine and nothing is stored', async () => {
      await run();
      assert.equal(cvAsked.length, 0, 'ComicVine was asked with no key');
      assert.equal(await one('SELECT 1 FROM series_comicvine WHERE series_id = ANY($1)', [SERIES]), null);
      const s = (await app.inject({ method: 'GET', url: '/api/admin/settings', headers: H })).json();
      assert.deepEqual(s.comicvine, { set: false, from: null });
      const r = await app.inject({ method: 'GET', url: '/api/admin/comicvine/search?q=Saga', headers: H });
      assert.equal(r.statusCode, 409);
      assert.equal(cvAsked.length, 0);
    });

    // Reintroduce by returning the column in settingsRow, or logging `b` whole: the key shows in the answer or the audit.
    await t.test('the key is set in Settings, said to be set, and never handed back or logged', async () => {
      const r = await settings({ comicvineApiKey: `  ${KEY}  ` });
      assert.equal(r.statusCode, 200);
      assert.deepEqual(r.json().comicvine, { set: true, from: 'settings' });
      assert.ok(!r.body.includes(KEY), 'the key came back in the settings answer');
      const audit = await q<{ detail: unknown }>(`SELECT detail FROM audit_log WHERE event = 'settings.update' ORDER BY id DESC LIMIT 1`);
      assert.ok(!JSON.stringify(audit).includes(KEY), 'the key was written to the audit log');
    });

    // #552: the library had chosen ComicVine before there was a key, and nothing looked it up until the night.
    // Reintroduce by dropping kickComicVine() from the settings PATCH: no link is ever made here.
    await t.test('saving the key looks the ComicVine libraries up at once', async () => {
      const until = Date.now() + 10_000;
      const all = () => q('SELECT 1 FROM series_comicvine WHERE series_id = ANY($1)', [[SAGA, BAT, AMBIG, HAND]]);
      while ((await all()).length < 4 && Date.now() < until) await new Promise((r) => setTimeout(r, 25));
      assert.equal((await link(SAGA))?.volume_id, '43350', 'nothing was looked up when the key was saved');
      assert.equal(await one('SELECT 1 FROM series_comicvine WHERE series_id = $1', [MANGA]), null, 'the AniList library was looked up');
      const asked = cvAsked.length;
      assert.equal((await settings({ comicvineApiKey: '' })).statusCode, 200);
      assert.equal((await settings({ comicvineApiKey: KEY })).statusCode, 200);
      await new Promise((r) => setTimeout(r, 200));
      assert.equal(cvAsked.length, asked, 'a series already looked at was asked about again');
    });

    // Reintroduce by dropping `l.comicvine_lookup` from lookupTargets: the AniList library's Monstress is searched too.
    await t.test('the nightly links the ComicVine library by name and year; the AniList library is not asked about', async () => {
      await run();
      assert.ok(cvAsked.every((c) => c.key === KEY), 'a request went out without the key');
      assert.equal(cvAsked.filter((c) => c.query === 'Monstress').length, 1, 'only the ComicVine library’s Monstress is searched');
      assert.ok(cvAsked.some((c) => c.query === 'Batman'), 'the year was not taken out of the search');
      assert.equal((await link(SAGA))?.volume_id, '43350');
      assert.equal((await link(SAGA))?.publisher, 'Image');
      assert.equal((await link(BAT))?.volume_id, '91273', 'the year did not choose the 2016 volume');
      const amb = await link(AMBIG);
      assert.ok(amb && amb.volume_id === null, 'two volumes of one name, and one was guessed');
      assert.equal(await link(MANGA), null, 'a series in the AniList library was linked to ComicVine');
      // The automatic cover, only where there was none.
      assert.equal(await art(SAGA), 'https://cv.invalid/saga.jpg');
      assert.equal(await art(BAT), 'https://own.invalid/cover.jpg', 'a cover the series had was replaced');
      // Fill in missing details is off: no description yet.
      assert.equal((await auto(SAGA))?.summary ?? null, null, 'a description was filled with the switch off');
      // A second night asks nothing again: linked ones and fresh misses wait.
      const before = cvAsked.length;
      await run();
      assert.equal(cvAsked.length, before, 'the nightly asked again about series it had just looked at');
    });

    // Reintroduce by reading the AniList join in fillDetailsFromComicVine (or dropping LACKS.summary): the AniList
    // series gets ComicVine's text, or the admin's own words are covered.
    await t.test('Fill in missing details: ComicVine for its library, AniList unchanged for the other, nothing by hand overwritten', async () => {
      assert.equal((await settings({ fillDetails: true })).statusCode, 200);
      await run();
      const s = await auto(SAGA);
      assert.equal(s?.summary, 'The epic of Alana & Marko.', 'the description was not stripped of HTML');
      assert.equal(s?.summary_from, 'comicvine');
      assert.equal((await auto(BAT))?.summary ?? null, null, 'an admin’s description was shadowed');
      const m = await auto(MANGA);
      assert.equal(m?.summary, 'From AniList.', 'the AniList library no longer gets AniList’s description');
      assert.equal(m?.summary_from, 'anilist');
      assert.ok(anilistAsked.flat().includes(9101));
      const shown = (await app.inject({ method: 'GET', url: `/api/series/${SAGA}`, headers: H })).json().metadata;
      assert.equal(shown.summary, 'The epic of Alana & Marko.');
    });

    // Reintroduce by letting the automatic look overwrite linked_by rows: the hand-made link is replaced.
    await t.test('Edit details: search and link by hand, which the automatic look then leaves alone', async () => {
      const found = await app.inject({ method: 'GET', url: '/api/admin/comicvine/search?q=Batman&year=2011', headers: H });
      assert.equal(found.statusCode, 200);
      assert.equal(found.json().content[0].id, '42721', 'the year did not put its volume first');
      const info = (await app.inject({ method: 'GET', url: `/api/admin/series/${AMBIG}/comicvine`, headers: H })).json();
      assert.equal(info.configured, true);
      assert.equal(info.automatic, true);
      assert.equal(info.query, 'Batman');
      const put = await app.inject({ method: 'PUT', url: `/api/admin/series/${AMBIG}/comicvine`, headers: H, payload: { volumeId: '42721' } });
      assert.equal(put.statusCode, 200);
      assert.equal(put.json().link.volumeId, '42721');
      assert.equal(put.json().link.manual, true);
      assert.equal(await art(AMBIG), 'https://cv.invalid/bat11.jpg');
      assert.equal((await auto(AMBIG))?.summary, 'New 52.', 'a hand-made link did not bring its description at once');
      await q(`UPDATE series_comicvine SET looked_at = now() - interval '400 days' WHERE series_id = $1`, [AMBIG]);
      await run();
      assert.equal((await link(AMBIG))?.volume_id, '42721', 'the automatic look replaced a hand-made link');
      // Unlinking hands it back to automatic, and takes back the cover the link gave.
      const del = await app.inject({ method: 'DELETE', url: `/api/admin/series/${AMBIG}/comicvine`, headers: H });
      assert.equal(del.statusCode, 200);
      assert.equal(await link(AMBIG), null);
      assert.equal(await art(AMBIG), null, 'the cover the link gave stayed after unlinking');
    });

    // Reintroduce by letting a PATCH set both switches: the 400 is a 200 and the library has two providers.
    await t.test('a library has one provider: choosing ComicVine switches AniList off, both at once is refused', async () => {
      const created = await app.inject({ method: 'POST', url: '/api/admin/libraries', headers: H,
        payload: { name: 'New comics', paths: ['cv-new'], comicvineLookup: true } });
      assert.equal(created.statusCode, 200, created.body);
      const LIB_NEW = created.json().id as string;
      const lib = async () => one<{ anilist_lookup: boolean; comicvine_lookup: boolean }>(
        'SELECT anilist_lookup, comicvine_lookup FROM libraries WHERE id = $1', [LIB_NEW]);
      assert.deepEqual(await lib(), { anilist_lookup: false, comicvine_lookup: true });
      const both = await app.inject({ method: 'PATCH', url: `/api/admin/libraries/${LIB_NEW}`, headers: H, payload: { anilistLookup: true, comicvineLookup: true } });
      assert.equal(both.statusCode, 400);
      // An older page's save, with the AniList box unticked as it showed it: nothing changes.
      await app.inject({ method: 'PATCH', url: `/api/admin/libraries/${LIB_NEW}`, headers: H, payload: { anilistLookup: false } });
      assert.deepEqual(await lib(), { anilist_lookup: false, comicvine_lookup: true });
      await app.inject({ method: 'PATCH', url: `/api/admin/libraries/${LIB_NEW}`, headers: H, payload: { anilistLookup: true } });
      assert.deepEqual(await lib(), { anilist_lookup: true, comicvine_lookup: false }, 'back to AniList left ComicVine on');
      const listed = (await app.inject({ method: 'GET', url: '/api/admin/libraries', headers: H })).json().content as any[];
      assert.equal(listed.find((l) => l.id === LIB_CV)?.comicvine_lookup, true);
      assert.equal(listed.find((l) => l.id === LIB_AL)?.comicvine_lookup, false);
    });
  } finally {
    await cleanup();
    globalThis.fetch = realFetch;
    await app.close();
    const { pool } = await import('../src/lib/db');
    await pool.end();
  }
});
