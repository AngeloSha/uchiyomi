// "Replace with preferred copies" (#530, lib/repair.ts stepPreferredCopies and preferredCopyFor, the routes in
// routes/admin.ts): a series page's one-off action that replaces chapter files with NO group by a preferred group's
// copy. The nightly's group upgrade skips those files on purpose -- one could already be the preferred group's copy --
// so this replaces one only when all three hold, and each is pinned here against real files and the real downloader:
//
//   1. the file's own source lists the number with no group either (and still lists it at all);
//   2. the replacement comes from a different source;
//   3. its group is one the preferences rank.
//
// Plus the happy path through the routes (the dry-run count, the press, the run it answers with), the group step's
// own rules (a shorter copy is never taken, at most REPAIR_PREFERRED_MAX a press), and the nightly left as it was.
//
// The fixture, one series added from OWN (a source that never names a group) and following FOL, five-page files:
//
//   ch  OWN lists            FOL lists              expected
//   1   no group             Good, 5 pages          replaced
//   2   Good                 Good                   kept: its own source names a group (condition 1)
//   3   no group, and Good   nothing                kept: the only ranked copy is on its own source (condition 2)
//   4   no group             Unranked               kept: the group is not ranked (condition 3)
//   5   no group             Good                   replaced
//   6   nothing              Good                   kept: its own source no longer lists it (condition 1)
//   7   no group             Good, 1 page           kept: a shorter copy
//
// Skipped automatically unless TEST_DATABASE_URL is set.
import test, { before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const DSN = process.env.TEST_DATABASE_URL;
let ROOT = '';
if (DSN) {
  ROOT = mkdtempSync(join(tmpdir(), 'yomi-prefcopies-'));
  process.env.DL_ROOT = ROOT;
  process.env.DOWNLOAD_MIN_GAP_MS = '0';
  process.env.DOWNLOAD_PAGE_GAP_MS = '0';
  process.env.MIN_FREE_GB = '0';
  process.env.REPAIR_PACE_MS = '0';
  // Read at module load: two, so a press of three candidates shows the cap biting.
  process.env.REPAIR_PREFERRED_MAX = '2';
  process.env.DATABASE_URL = DSN;
  process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret-at-least-16-chars';
  process.env.CONFIG_DIR = process.env.CONFIG_DIR || '/tmp/uchiyomi-test-config';
  process.env.LIBRARY_BACKEND = 'owned';
}
const skip = DSN ? false : 'set TEST_DATABASE_URL to run';

const LIB = 'lib_prefcopies';
const OWN = 'pc-own';
const FOL = 'pc-fol';
const GOOD = 'Zzpc Good Scans';
const UNRANKED = 'Zzpc Unranked Scans';
const S = 's_pc_series';
const ADMIN = 'pc-admin', MEMBER = 'pc-member';
const HELD = Buffer.from('the copy already on disk');
const PIXEL = Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), Buffer.alloc(400, 7)]);

type Copy = { id: string; number: number; group?: string; pages: number };
const LISTS: Record<string, Copy[]> = {
  [OWN]: [
    { id: `${OWN}-c1`, number: 1, pages: 5 },
    { id: `${OWN}-c2`, number: 2, group: GOOD, pages: 5 },
    { id: `${OWN}-c3`, number: 3, pages: 5 },
    { id: `${OWN}-c3g`, number: 3, group: GOOD, pages: 5 },
    { id: `${OWN}-c4`, number: 4, pages: 5 },
    { id: `${OWN}-c5`, number: 5, pages: 5 },
    { id: `${OWN}-c7`, number: 7, pages: 5 },
  ],
  [FOL]: [
    { id: `${FOL}-c1`, number: 1, group: GOOD, pages: 5 },
    { id: `${FOL}-c2`, number: 2, group: GOOD, pages: 5 },
    { id: `${FOL}-c4`, number: 4, group: UNRANKED, pages: 5 },
    { id: `${FOL}-c5`, number: 5, group: GOOD, pages: 5 },
    { id: `${FOL}-c6`, number: 6, group: GOOD, pages: 5 },
    { id: `${FOL}-c7`, number: 7, group: GOOD, pages: 1 },
  ],
};
const NUMBERS = [1, 2, 3, 4, 5, 6, 7];

/** Page-list asks, as `<source chapter id>`. */
const asked: string[] = [];

function source(id: string) {
  return {
    id, name: `Zzz ${id}`,
    async search() { return []; },
    async getSeries(sid: string) { return { sourceId: sid, source: id, title: sid }; },
    async listChapters() {
      return LISTS[id].map((c) => ({ number: c.number, title: `Chapter ${c.number}`, sourceId: c.id, pages: c.pages, ...(c.group ? { scanlator: c.group } : {}) }));
    },
    async getPageUrls(chId: string) {
      asked.push(chId);
      const c = LISTS[id].find((x) => x.id === chId);
      return Array.from({ length: c?.pages ?? 0 }, (_, i) => `https://example.invalid/${chId}/${i}.png`);
    },
    async latest() { return []; },
  };
}

let q: any, repairLibrary: any, updateSeries: any, repairState: any;
let app: any, adminTok = '', memberTok = '';
let savedPrefs: unknown = null;

const fileOf = (n: number) => join(ROOT, S, `Chapter ${n}.cbz`);
const bookId = (n: number) => `${S}_b${n}`;
const row = async (n: number) =>
  (await q('SELECT source_id, scanlator, pages, upgrade_tried_at, source_chapter_id FROM lib_books WHERE id = $1', [bookId(n)]))[0];
const plan = async (tok = adminTok) => app.inject({ method: 'GET', url: `/api/admin/series/${S}/preferred-copies`, headers: { authorization: tok } });
const press = async (tok = adminTok) => app.inject({ method: 'POST', url: `/api/admin/series/${S}/preferred-copies`, headers: { authorization: tok } });

/** The press is detached by design, so wait for the run rather than for a promise nobody is given. */
async function settle() {
  for (let i = 0; i < 500 && repairState.running; i++) await new Promise((r) => setTimeout(r, 20));
  assert.equal(repairState.running, false, 'the run finished');
}

/** The series, its seven no-group files (each the downloader's own, from OWN), and its listing. */
async function series() {
  await q('DELETE FROM lib_series WHERE id = $1', [S]);
  await q(`INSERT INTO lib_series (id, source, title, folder, books_count, library_id, source_id, source_series_id, auto_update)
           VALUES ($1,'T!pc',$1,$1,7,$2,$3,$4,true)`, [S, LIB, OWN, `${OWN}-1`]);
  await q(`INSERT INTO series_sources (series_id, source_id, source_series_id) VALUES ($1,$2,$3)`, [S, FOL, `${FOL}-1`]);
  rmSync(join(ROOT, S), { recursive: true, force: true });
  mkdirSync(join(ROOT, S), { recursive: true });
  for (const n of NUMBERS) {
    writeFileSync(fileOf(n), HELD);
    await q(`INSERT INTO lib_books (id, series_id, source, root, file, number, title, pages, source_id, scanlator, source_chapter_id)
             VALUES ($1,$2,'T!pc',$3,$4,$5,$6,5,$7,NULL,$8)`,
    [bookId(n), S, ROOT, `${S}/Chapter ${n}.cbz`, n, `Chapter ${n}`, OWN, `${OWN}-c${n}`]);
  }
  await updateSeries(S, 0);
  asked.length = 0;
}

before(async () => {
  if (!DSN) return;
  const { migrate } = await import('../src/lib/migrate');
  ({ q } = (await import('../src/lib/db')) as any);
  const { registerAdapter } = await import('../src/lib/sources');
  ({ repairLibrary, repairState } = (await import('../src/lib/repair')) as any);
  ({ updateSeries } = (await import('../src/lib/updater')) as any);
  await migrate();
  registerAdapter(source(OWN) as any);
  registerAdapter(source(FOL) as any);
  await q(`INSERT INTO libraries (id, name, path) VALUES ($1,'PrefCopies',$1) ON CONFLICT (id) DO NOTHING`, [LIB]);
  savedPrefs = (await q('SELECT scanlator_prefs FROM server_settings WHERE id = 1'))[0]?.scanlator_prefs ?? null;
  await q('DELETE FROM users WHERE username = ANY($1::text[])', [[ADMIN, MEMBER]]);
  const ids = await Promise.all([ADMIN, MEMBER].map(async (name, i) =>
    (await q(`INSERT INTO users (display_name, username, role, password_hash, auth_kind)
              VALUES ($1,$1,$2,'x','password') RETURNING id`, [name, i ? 'user' : 'admin']))[0].id));
  const Fastify = (await import('fastify')).default;
  const jwt = (await import('@fastify/jwt')).default;
  const adminRoutes = (await import('../src/routes/admin')).default;
  app = Fastify();
  await app.register(jwt, { secret: process.env.JWT_SECRET! });
  await app.register(adminRoutes);
  await app.ready();
  adminTok = `Bearer ${app.jwt.sign({ sub: ids[0], role: 'admin' })}`;
  memberTok = `Bearer ${app.jwt.sign({ sub: ids[1], role: 'user' })}`;
  globalThis.fetch = (async () => new Response(PIXEL, { status: 200, headers: { 'content-type': 'image/png' } })) as typeof fetch;
});

beforeEach(async () => {
  if (!DSN) return;
  asked.length = 0;
  // The ranking is the server's here; the series has none of its own, so the server's is the one that applies.
  await q('UPDATE server_settings SET scanlator_prefs = $1::jsonb, group_upgrade = false WHERE id = 1',
    [JSON.stringify({ priority: [GOOD], blocked: [], patienceDays: 0 })]);
  await q('DELETE FROM source_health WHERE source_id = ANY($1::text[])', [[OWN, FOL]]);
  // The audit count below is this test's alone: a database reused across runs keeps the last run's rows.
  await q(`DELETE FROM audit_log WHERE event = 'book.group_upgraded' AND detail->>'seriesId' = $1`, [S]);
  await series();
});

/**
 * The chapters that DO qualify (1, 5 and 7) picked by hand, so a press's cap is not spent on them before it reaches
 * the chapter a test is about: what is left is only that chapter, which must not be replaced.
 */
const pickTheGoodOnes = () => q('UPDATE lib_books SET picked_at = now() WHERE id = ANY($1::text[])', [[1, 5, 7].map(bookId)]);

after(async () => {
  if (ROOT) rmSync(ROOT, { recursive: true, force: true });
  if (!DSN) return;
  await app?.close();
  await q('UPDATE server_settings SET scanlator_prefs = $1::jsonb, group_upgrade = false WHERE id = 1', [JSON.stringify(savedPrefs)]).catch(() => {});
  await q('DELETE FROM lib_series WHERE library_id = $1', [LIB]).catch(() => {});
  await q('DELETE FROM source_health WHERE source_id = ANY($1::text[])', [[OWN, FOL]]).catch(() => {});
  await q('DELETE FROM libraries WHERE id = $1', [LIB]).catch(() => {});
  await q('DELETE FROM users WHERE username = ANY($1::text[])', [[ADMIN, MEMBER]]).catch(() => {});
});

const pressDirect = () => repairLibrary(undefined, { only: ['groups'], seriesId: S, preferredCopies: true, userId: null });

test('the happy path: the dry run counts, the press replaces, a member may do neither', { skip }, async () => {
  // Reintroduce by dropping requireAdmin from the admin routes: a member reads the plan.
  assert.equal((await plan(memberTok)).statusCode, 403);
  assert.equal((await press(memberTok)).statusCode, 403);

  const p = (await plan()).json();
  // 1, 5 and 7 qualify on the stored listing (7's copy is short, which only the page list says, at the press).
  assert.deepEqual(p.numbers, [1, 5, 7], JSON.stringify(p));
  assert.equal(p.chapters, 3);
  assert.equal(p.max, 2, 'REPAIR_PREFERRED_MAX, set at the top of this file');
  assert.equal(p.paused, false);
  assert.equal(p.ranked, true);
  assert.deepEqual(asked, [], 'the dry run asked a source');
  for (const n of NUMBERS) assert.deepEqual(readFileSync(fileOf(n)), HELD, `the dry run touched chapter ${n}`);

  const res = (await press()).json();
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.equal(res.chapters, 2, 'one press takes REPAIR_PREFERRED_MAX');
  assert.ok(res.run, 'the press names its run');
  await settle();
  for (const n of [1, 5]) {
    const b = await row(n);
    assert.equal(b.scanlator, GOOD, `chapter ${n} was not replaced`);
    assert.equal(b.source_id, FOL);
    assert.equal(b.source_chapter_id, `${FOL}-c${n}`);
    assert.notDeepEqual(readFileSync(fileOf(n)), HELD, `chapter ${n} was restamped but not rewritten`);
  }
  // Reintroduce by dropping `take.length >= REPAIR_PREFERRED_MAX`: chapter 7 is asked in the first press.
  assert.ok(!asked.includes(`${FOL}-c7`), `the cap did not bite: ${asked}`);
  const rec = (await q('SELECT kind, status, result FROM repair_runs WHERE id = $1', [res.run]))[0];
  assert.equal(rec?.kind, 'preferred_copies', 'the run is filed under its own kind');
  assert.equal(rec?.result?.groups?.replaced, 2, JSON.stringify(rec?.result?.groups));
  const audit = await q(`SELECT count(*)::int AS n FROM audit_log WHERE event = 'book.group_upgraded' AND detail->>'seriesId' = $1`, [S]);
  assert.equal(audit[0].n, 2, 'a replacement was not audited');

  // The next press takes what is left: chapter 7, whose preferred copy is one page to our five.
  assert.deepEqual((await plan()).json().numbers, [7]);
  const again = (await press()).json();
  assert.equal(again.ok, true, JSON.stringify(again));
  await settle();
  // Reintroduce by dropping `count < book.pages` in stepPreferredCopies: the notice is written over chapter 7.
  assert.ok(asked.includes(`${FOL}-c7`), 'PREMISE: chapter 7 was asked');
  assert.deepEqual(readFileSync(fileOf(7)), HELD, 'a shorter copy replaced the chapter');
  assert.equal((await row(7)).scanlator, null);
  assert.ok((await row(7)).upgrade_tried_at, 'the attempt was not stamped');
  // And now nothing: 7 waits out its failed attempt, and the press says there is nothing to do rather than run.
  const p3 = (await plan()).json();
  assert.equal(p3.chapters, 0);
  assert.equal(p3.waiting, 1, 'a chapter whose attempt failed is counted as waiting');
  assert.equal((await press()).json().error, 'nothing');
});

test("a file whose source names a group, or no longer lists it, is not touched (condition 1)", { skip }, async () => {
  // 2: OWN names Good for it, so the file may well be Good's copy already. 6: OWN no longer lists it at all.
  // Reintroduce by dropping either half of preferredCopyFor's condition 1: the dry run counts 2 or 6, and the press
  // replaces it.
  const p = (await plan()).json();
  for (const n of [2, 6]) assert.ok(!p.numbers.includes(n), `the dry run counts chapter ${n}: ${p.numbers}`);
  await pickTheGoodOnes();
  const r = await pressDirect();
  for (const n of [2, 6]) {
    assert.equal((await row(n)).scanlator, null, `chapter ${n} was replaced`);
    assert.deepEqual(readFileSync(fileOf(n)), HELD, `chapter ${n}'s file was written`);
    assert.ok(!asked.includes(`${FOL}-c${n}`), `chapter ${n}'s copy was asked for`);
  }
  assert.equal(r.groups.replaced, 0, JSON.stringify(r.groups));
});

test('a copy on the same source is never the replacement (condition 2)', { skip }, async () => {
  const listing = (await q('SELECT copies FROM series_listing WHERE series_id = $1 AND number = 3', [S]))[0];
  assert.ok(listing?.copies?.some((c: any) => c.sourceId === `${OWN}-c3g`), `PREMISE: OWN's Good copy of 3 is listed: ${JSON.stringify(listing)}`);
  // Reintroduce by dropping `c.source === book.source_id` from preferredCopyFor: OWN's Good post replaces chapter 3.
  assert.ok(!(await plan()).json().numbers.includes(3), 'the dry run counts chapter 3');
  await pickTheGoodOnes();
  await pressDirect();
  assert.equal((await row(3)).scanlator, null, 'chapter 3 was replaced from its own source');
  assert.deepEqual(readFileSync(fileOf(3)), HELD);
  assert.ok(!asked.includes(`${OWN}-c3g`), 'the same-source copy was asked for');
});

test('a group the preferences do not rank is never the replacement (condition 3)', { skip }, async () => {
  // Reintroduce by comparing `rank <= bestRank` in preferredCopyFor (an unranked Infinity then ties and wins): the dry
  // run counts chapter 4, and the press replaces it.
  assert.ok(!(await plan()).json().numbers.includes(4), 'the dry run counts chapter 4');
  await pickTheGoodOnes();
  await pressDirect();
  assert.equal((await row(4)).scanlator, null, 'chapter 4 was replaced by an unranked group');
  assert.deepEqual(readFileSync(fileOf(4)), HELD);
  assert.ok(!asked.includes(`${FOL}-c4`), "the unranked group's copy was asked for");
  // And with no group ranked at all, there is nothing to press for.
  await q('UPDATE server_settings SET scanlator_prefs = $1::jsonb WHERE id = 1', [JSON.stringify({ priority: [], blocked: [], patienceDays: 0 })]);
  const p = (await plan()).json();
  assert.equal(p.ranked, false);
  assert.equal(p.chapters, 0);
  assert.equal((await press()).json().error, 'unranked');
});

test('nothing changes for anyone who does not press it: the nightly still skips files with no group', { skip }, async () => {
  // The group upgrade switched ON, and a whole nightly groups step: not one of these files is looked at.
  await q('UPDATE server_settings SET group_upgrade = true WHERE id = 1');
  const r = await repairLibrary(undefined, { only: ['groups'], userId: null });
  // Reintroduce by dropping the scanlator test from stepGroups' query: chapters 1 and 5 are replaced overnight.
  assert.equal(r.groups.replaced, 0, JSON.stringify(r.groups));
  assert.deepEqual(asked, [], `the nightly asked: ${asked}`);
  for (const n of NUMBERS) assert.equal((await row(n)).scanlator, null);
  // A paused series is not replaced by a press either: stepGroups' "never in a series no longer updated".
  await q('UPDATE lib_series SET auto_update = false WHERE id = $1', [S]);
  assert.equal((await plan()).json().paused, true);
  assert.equal((await press()).json().error, 'paused');
});
