// Group prefs chosen in the add dialog (#531): the add takes its copies under
// them and the new series keeps them for the sweep. Skipped automatically
// unless TEST_DATABASE_URL is set.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const DSN = process.env.TEST_DATABASE_URL;
let root = '';
if (DSN) {
  root = mkdtempSync(join(tmpdir(), 'yomi-addprefs-'));
  process.env.DATABASE_URL = DSN;
  process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret-at-least-16-chars';
  process.env.CONFIG_DIR = process.env.CONFIG_DIR || '/tmp/uchiyomi-test-config';
  process.env.LIBRARY_BACKEND = 'owned';
  process.env.DL_ROOT = root;
  process.env.DOWNLOAD_PAGE_GAP_MS = '0';
  process.env.DOWNLOAD_MIN_GAP_MS = '0';
  process.env.MIN_FREE_GB = '0';
}
const skip = DSN ? false : 'set TEST_DATABASE_URL to run';

const SRC = 'add-prefs';
const ADMIN = 'add-prefs-admin';
const MEMBER = 'add-prefs-member';
const LIB = 'add-prefs-lib';
let addSeriesFromSource: any, q: any;
let serverPrefs: unknown;
/** Which chapter ids were asked for pages: whose copies the add actually downloaded. */
let asked: string[] = [];
/** Holds every page lookup while set, so a detached download cannot run ahead. */
let hold: Promise<void> | null = null;
const PIXEL = Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), Buffer.alloc(400, 7)]);
const realFetch = globalThis.fetch;

/** Every title on it lists chapters 1 and 2 from Alpha and from Beta, Alpha's row first. */
function source() {
  return {
    id: SRC, name: 'Prefs Source',
    async search() { return []; },
    async getSeries(sid: string) { return { sourceId: sid, source: SRC, title: `Prefs ${sid}` }; },
    async listChapters() {
      return [1, 2].flatMap((n) => [
        { number: n, title: `Chapter ${n}`, sourceId: `alpha-c${n}`, pages: 1, scanlator: 'Alpha' },
        { number: n, title: `Chapter ${n}`, sourceId: `beta-c${n}`, pages: 1, scanlator: 'Beta' },
      ]);
    },
    async getPageUrls(chId: string) {
      await hold;
      asked.push(chId); return [`https://example.invalid/${chId}/p1.png`];
    },
    async latest() { return []; },
  };
}

const prefsOf = async (sid: string) =>
  (await q(`SELECT scanlator_prefs FROM lib_series WHERE source_id = $1 AND source_series_id = $2`, [SRC, sid]))[0]?.scanlator_prefs;

/** The background loop fetches past chapter 1; wait for both rather than guess a duration. */
async function settle(n: number) {
  for (let i = 0; i < 150 && asked.length < n; i++) await new Promise((r) => setTimeout(r, 100));
}

before(async () => {
  if (!DSN) return;
  const { migrate } = await import('../src/lib/migrate');
  ({ q } = (await import('../src/lib/db')) as any);
  const { registerAdapter } = await import('../src/lib/sources');
  ({ addSeriesFromSource } = (await import('../src/routes/sources')) as any);
  await migrate();
  registerAdapter(source() as any);
  // Shared with every suite: put back as found.
  serverPrefs = (await q(`SELECT scanlator_prefs FROM server_settings WHERE id = 1`))[0]?.scanlator_prefs;
  await q(`UPDATE server_settings SET scanlator_prefs = DEFAULT WHERE id = 1`);
  // A cooldown left by an interrupted run would refuse every add here.
  await q(`DELETE FROM source_health WHERE source_id = $1`, [SRC]);
  globalThis.fetch = (async () => new Response(PIXEL, { status: 200, headers: { 'content-type': 'image/png' } })) as typeof fetch;
});

after(async () => {
  globalThis.fetch = realFetch;
  if (root) rmSync(root, { recursive: true, force: true });
  if (!DSN) return;
  await dropUsers().catch(() => {});
  if (serverPrefs !== undefined) {
    await q(`UPDATE server_settings SET scanlator_prefs = $1::jsonb WHERE id = 1`, [JSON.stringify(serverPrefs)]).catch(() => {});
  }
});

/** The member's add made a private library it owns; it goes before the users. */
async function dropUsers() {
  await q(`DELETE FROM lib_series WHERE source_id = $1`, [SRC]);
  await q(`DELETE FROM libraries WHERE id = $1`, [LIB]);
  await q(`DELETE FROM libraries WHERE owner_user_id IN (SELECT id FROM users WHERE username = ANY($1))`, [[ADMIN, MEMBER]]);
  await q('DELETE FROM users WHERE username = ANY($1)', [[ADMIN, MEMBER]]);
}

/** Reintroduce by choosing under `effectivePrefsFor(null, 0)` again: Alpha's copies are fetched. */
test('an add with a preferred group fetches that group\'s copies and keeps the preference', { skip }, async () => {
  asked = [];
  const prefs = { priority: ['Beta'], blocked: [], patienceDays: null };
  const r = await addSeriesFromSource({ source: SRC, sourceId: 'prio', wait: true, scanlatorPrefs: prefs });
  assert.equal(r.ok, true, r.message);
  await settle(2);
  assert.deepEqual([...asked].sort(), ['beta-c1', 'beta-c2'], `asked for ${JSON.stringify(asked)}`);
  assert.deepEqual(await prefsOf('prio'), prefs, 'the row keeps them, so the sweep follows them too');
});

test('an add with a blocked group never fetches it', { skip }, async () => {
  asked = [];
  const r = await addSeriesFromSource({ source: SRC, sourceId: 'block', wait: true,
    scanlatorPrefs: { priority: [], blocked: ['Alpha'], patienceDays: null } });
  assert.equal(r.ok, true, r.message);
  await settle(2);
  assert.ok(asked.length && asked.every((id) => id.startsWith('beta-')), `asked for ${JSON.stringify(asked)}`);
  assert.deepEqual((await prefsOf('block'))?.blocked, ['Alpha']);
});

/**
 * Removed, then added back with every chapter still on disk: the "nothing left
 * to fetch" branch. Reintroduce by dropping `scanlator_prefs` from its UPDATE.
 */
test('an add that finds every chapter held stores the preferences too', { skip }, async () => {
  const held = async () => Number((await q(`SELECT count(*) AS n FROM lib_books b JOIN lib_series s ON s.id = b.series_id
    WHERE s.source_id = $1 AND s.source_series_id = 'prio' AND b.pruned_at IS NULL`, [SRC]))[0].n);
  for (let i = 0; i < 150 && (await held()) < 2; i++) await new Promise((r) => setTimeout(r, 100));
  await q(`UPDATE lib_series SET deleted_at = now(), scanlator_prefs = NULL WHERE source_id = $1 AND source_series_id = 'prio'`, [SRC]);
  const prefs = { priority: ['Alpha'], blocked: [], patienceDays: null };
  const r = await addSeriesFromSource({ source: SRC, sourceId: 'prio', wait: true, scanlatorPrefs: prefs });
  assert.equal(r.ok, true, r.message);
  assert.equal(r.alreadyHere, 2, 'reached the all-held branch');
  assert.deepEqual(await prefsOf('prio'), prefs);
});

/** Reintroduce by dropping `scanlator_prefs` from the nothing-yet INSERT: the row reads NULL. */
test('a nothing-yet add stores the preferences on the row it writes', { skip }, async () => {
  const prefs = { priority: ['Beta', 'Alpha'], blocked: [], patienceDays: null };
  const r = await addSeriesFromSource({ source: SRC, sourceId: 'later', chapterFrom: 'none', scanlatorPrefs: prefs });
  assert.equal(r.ok, true, r.message);
  assert.equal(r.nothing, true);
  assert.deepEqual(await prefsOf('later'), prefs);
});

test('an add without preferences leaves the row inheriting the server\'s', { skip }, async () => {
  const r = await addSeriesFromSource({ source: SRC, sourceId: 'plain', chapterFrom: 'none' });
  assert.equal(r.ok, true, r.message);
  assert.equal(await prefsOf('plain'), null);
});

/**
 * The route: an admin's choice reaches the row, a member's is dropped, an empty
 * one is none. Reintroduce by passing `b.data.scanlatorPrefs` through unchecked.
 */
test('POST /api/sources/add takes group preferences from an admin only', { skip }, async (t) => {
  const Fastify = (await import('fastify')).default;
  const jwt = (await import('@fastify/jwt')).default;
  const sourceRoutes = (await import('../src/routes/sources')).default;
  await q(`DELETE FROM libraries WHERE owner_user_id IN (SELECT id FROM users WHERE username = ANY($1))`, [[ADMIN, MEMBER]]);
  await q('DELETE FROM users WHERE username = ANY($1)', [[ADMIN, MEMBER]]);
  const mk = async (name: string, role: string) => (await q(
    `INSERT INTO users (username, display_name, password_hash, role, auth_kind, perms, max_age_rating)
     VALUES ($1,$1,'x',$2,'password','{}',NULL) RETURNING id`, [name, role]))[0].id;
  const aid = await mk(ADMIN, 'admin');
  const mid = await mk(MEMBER, 'member');
  const app = Fastify();
  await app.register(jwt, { secret: process.env.JWT_SECRET! });
  await app.register(sourceRoutes);
  await app.ready();
  const as = (sub: string, role: string) => ({ authorization: `Bearer ${app.jwt.sign({ sub, role })}` });
  const prefs = { priority: ['Beta'], blocked: ['Alpha'], patienceDays: null };
  try {
    await t.test('an admin\'s preferences are stored', async () => {
      const r = await app.inject({ method: 'POST', url: '/api/sources/add', headers: as(aid, 'admin'),
        payload: { source: SRC, sourceId: 'route-admin', chapterFrom: 'none', scanlatorPrefs: prefs } });
      assert.equal(r.statusCode, 200, r.body);
      assert.deepEqual(await prefsOf('route-admin'), prefs);
    });
    await t.test('an empty choice leaves the row inheriting', async () => {
      const r = await app.inject({ method: 'POST', url: '/api/sources/add', headers: as(aid, 'admin'),
        payload: { source: SRC, sourceId: 'route-empty', chapterFrom: 'none', scanlatorPrefs: { priority: [], blocked: [] } } });
      assert.equal(r.statusCode, 200, r.body);
      assert.equal(await prefsOf('route-empty'), null);
    });
    await t.test('a malformed choice is a 400', async () => {
      const r = await app.inject({ method: 'POST', url: '/api/sources/add', headers: as(aid, 'admin'),
        payload: { source: SRC, sourceId: 'route-bad', chapterFrom: 'none', scanlatorPrefs: { priority: [''] } } });
      assert.equal(r.statusCode, 400, r.body);
    });
    await t.test('an add into a library the path would not pick stores them before fetching', async () => {
      // That library is not the one the folder's path picks, so keepForLater
      // writes the row first. Reintroduce by dropping `scanlator_prefs` there.
      await q(`INSERT INTO libraries (id, name, path, age_rating) VALUES ($1,'Prefs Elsewhere','/add-prefs-elsewhere',NULL)
        ON CONFLICT (id) DO NOTHING`, [LIB]);
      // Held, so the run's UPDATE (which stores them too) cannot land first.
      let release!: () => void;
      hold = new Promise<void>((res) => { release = res; });
      let row: any;
      try {
        const r = await app.inject({ method: 'POST', url: '/api/sources/add', headers: as(aid, 'admin'),
          payload: { source: SRC, sourceId: 'route-pinned', visibility: 'shared', libraryId: LIB, scanlatorPrefs: prefs } });
        assert.equal(r.statusCode, 200, r.body);
        assert.equal(r.json().started, true, r.body);
        row = (await q(`SELECT scanlator_prefs, library_pinned FROM lib_series WHERE source_id = $1 AND source_series_id = 'route-pinned'`, [SRC]))[0];
      } finally { hold = null; release(); }
      assert.equal(row?.library_pinned, true, 'written up front by keepForLater');
      assert.deepEqual(row?.scanlator_prefs, prefs);
      // Its download runs on detached: let it finish while fetch is stubbed.
      for (let i = 0; i < 150; i++) {
        const n = Number((await q(`SELECT count(*) AS n FROM lib_books b JOIN lib_series s ON s.id = b.series_id
          WHERE s.source_id = $1 AND s.source_series_id = 'route-pinned'`, [SRC]))[0].n);
        if (n >= 2) break;
        await new Promise((res) => setTimeout(res, 100));
      }
    });
    await t.test('the detail tells an admin which groups the server blocks, and a member nothing', async () => {
      await q(`UPDATE server_settings SET scanlator_prefs = $1::jsonb WHERE id = 1`,
        [JSON.stringify({ priority: [], blocked: ['Alpha'], patienceDays: 2 })]);
      try {
        const url = `/api/sources/detail?source=${SRC}&sourceId=route-detail&visibility=private`;
        const a = await app.inject({ method: 'GET', url, headers: as(aid, 'admin') });
        assert.equal(a.statusCode, 200, a.body);
        assert.deepEqual(a.json().blockedOnServer, ['Alpha']);
        const m = await app.inject({ method: 'GET', url, headers: as(mid, 'member') });
        assert.equal(m.statusCode, 200, m.body);
        assert.equal(m.json().blockedOnServer, undefined, 'admin settings are not a member\'s to read');
      } finally { await q(`UPDATE server_settings SET scanlator_prefs = DEFAULT WHERE id = 1`); }
    });
    await t.test('a member\'s preferences are dropped, and the add still goes through', async () => {
      const r = await app.inject({ method: 'POST', url: '/api/sources/add', headers: as(mid, 'member'),
        payload: { source: SRC, sourceId: 'route-member', chapterFrom: 'none', visibility: 'private', scanlatorPrefs: prefs } });
      assert.equal(r.statusCode, 200, r.body);
      assert.equal(await prefsOf('route-member'), null);
    });
  } finally { await app.close(); }
});
