// #109: chapters on disk that never reach the library.
//
// Two Unraid installs reported the same shape: a Fetch shows "Fetching 1 chapters" for a second and adds
// nothing, a series added from Discover downloads but never appears, nothing in the log, and a manual Library
// Scan changes nothing -- while the same files moved into the library folder are picked up at once. The
// downloads root is walked SECOND, so one folder the scan could not index anywhere before it ended the whole
// pass, on every run, and every caller swallowed the throw. So:
//
//   - one folder that cannot be indexed is skipped, and every other folder still is;
//   - the skip is reported: the scan's report, and the Health page's Library scan check;
//   - a NUL in a ComicInfo field (Postgres refuses it; a source's description can carry one into the file)
//     costs nothing: stripped, and the series is indexed;
//   - a folder with a deleted twin in another library goes to the live row;
//   - a Fetch whose chapter is already on disk but cannot be indexed says so on its card.
//
// v0.48.2, because v0.48.0 did not fix it for one of the two reporters (the walk dropped folders before the
// database saw them; scanWalk.test.ts has the walk itself):
//   - requests that arrive during a scan share one follow-up scan, and scans never overlap;
//   - a Fetch, and an add, whose DOWNLOAD the scan never indexes end as an error that says so, not "done";
//   - Admin → Health → Downloads missing from the library lists every such chapter, with the reason;
//   - a downloads folder the scan cannot read is on the Health page, not skipped in silence.
//
// Skipped automatically unless TEST_DATABASE_URL is set.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';

const DSN = process.env.TEST_DATABASE_URL;
// Read at module load by lib/library.ts, so set before the first import of it.
const LIB_ROOT = join(tmpdir(), `uchiyomi-sr-lib-${process.pid}`);
const DL = join(tmpdir(), `uchiyomi-sr-dl-${process.pid}`);
if (DSN) {
  process.env.DATABASE_URL = DSN;
  process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret-at-least-16-chars';
  process.env.CONFIG_DIR = process.env.CONFIG_DIR || '/tmp/uchiyomi-test-config';
  process.env.LIBRARY_BACKEND = 'owned';
  process.env.LIBRARY_ROOT = LIB_ROOT;
  process.env.DL_ROOT = DL;
  process.env.MIN_FREE_GB = '0';
  process.env.DOWNLOAD_MIN_GAP_MS = '0';
  process.env.DOWNLOAD_PAGE_GAP_MS = '0';
  // Files here land seconds before a scan; the census's allowance for a NAS clock would call them all pending.
  process.env.CENSUS_CLOCK_SKEW_MS = '0';
}
const skip = DSN ? false : 'set TEST_DATABASE_URL to run';

/** The folder a Postgres trigger refuses: the stand-in for whatever a real library holds that cannot be indexed. */
const BOOM = 'Zsr/Boom';
const SRC = 'sr-src';
/** A source whose chapters really download (the page fetch is stubbed): what landed is the subject. */
const SRC_DL = 'sr-src-dl';
const PIXEL = Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), Buffer.alloc(400, 7)]);
const realFetch = globalThis.fetch;

function cbz(abs: string, series: string) {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const AdmZip = require('adm-zip');
  const zip = new AdmZip();
  zip.addFile('001.jpg', Buffer.from('page-bytes'));
  zip.addFile('ComicInfo.xml', Buffer.from(`<?xml version="1.0"?><ComicInfo><Series>${series}</Series><Summary>A summary.</Summary></ComicInfo>`));
  mkdirSync(dirname(abs), { recursive: true });
  writeFileSync(abs, zip.toBuffer());
}

let q: any, persistScan: any, lastScanReport: any, runHealthChecks: any;
const books = async (folder: string) =>
  (await q(`SELECT b.number::float8 AS n, s.id, s.title, s.deleted_at FROM lib_books b JOIN lib_series s ON s.id = b.series_id
             WHERE s.folder = $1 AND b.pruned_at IS NULL ORDER BY b.number`, [folder])) as Array<{ n: number; id: string; title: string; deleted_at: Date | null }>;

before(async () => {
  if (!DSN) return;
  rmSync(LIB_ROOT, { recursive: true, force: true });
  rmSync(DL, { recursive: true, force: true });
  mkdirSync(LIB_ROOT, { recursive: true });
  mkdirSync(DL, { recursive: true });
  const { migrate } = await import('../src/lib/migrate');
  ({ q } = (await import('../src/lib/db')) as any);
  ({ persistScan, lastScanReport } = (await import('../src/lib/library')) as any);
  ({ runHealthChecks } = (await import('../src/lib/health')) as any);
  await migrate();
  await q(`DELETE FROM lib_series WHERE folder LIKE 'Zsr/%' OR folder LIKE 'Zzz SR DL/%'`);
  await q(`CREATE OR REPLACE FUNCTION sr_boom() RETURNS trigger AS $$
             BEGIN IF NEW.folder IN ('${BOOM}', 'Zsr/Stuck') OR NEW.folder LIKE '%Refused%' THEN RAISE EXCEPTION 'refused for the test: %', NEW.folder; END IF; RETURN NEW; END
           $$ LANGUAGE plpgsql`);
  await q('DROP TRIGGER IF EXISTS sr_boom ON lib_series');
  await q('CREATE TRIGGER sr_boom BEFORE INSERT OR UPDATE ON lib_series FOR EACH ROW EXECUTE FUNCTION sr_boom()');
});

after(async () => {
  if (!DSN) return;
  await q('DROP TRIGGER IF EXISTS sr_boom ON lib_series').catch(() => {});
  await q('DROP FUNCTION IF EXISTS sr_boom()').catch(() => {});
  await q(`DELETE FROM lib_series WHERE folder LIKE 'Zsr/%' OR folder LIKE 'Zzz SR DL/%'`).catch(() => {});
  await q(`DELETE FROM libraries WHERE id = 'lib_sr_twin'`).catch(() => {});
  await q(`DELETE FROM users WHERE username = 'sr-admin'`).catch(() => {});
  globalThis.fetch = realFetch;
  rmSync(LIB_ROOT, { recursive: true, force: true });
  rmSync(DL, { recursive: true, force: true });
});

test('one folder that cannot be indexed does not stop the scan', { skip }, async () => {
  // In the LIBRARY root, which is walked first: everything under the downloads root comes after it.
  cbz(join(LIB_ROOT, BOOM, 'Chapter 1.cbz'), 'Boom');
  cbz(join(DL, 'Zsr/Downloaded', 'Chapter 1.cbz'), 'Downloaded');
  cbz(join(DL, 'Zsr/Downloaded', 'Chapter 2.cbz'), 'Downloaded');

  // Reintroduce by removing the per-folder catch in persistScan: this throws "refused for the test", and --
  // as every caller used to swallow it -- nothing under the downloads root is ever indexed.
  const r = await persistScan();
  assert.deepEqual((await books('Zsr/Downloaded')).map((b) => b.n), [1, 2], 'a download after the bad folder was not indexed');
  assert.equal(r.skipped, 1);
  assert.equal((await books(BOOM)).length, 0);

  const report = lastScanReport();
  assert.equal(report.skippedTotal, 1);
  assert.equal(report.skipped[0].folder, BOOM);
  assert.equal(report.skipped[0].root, 'library');
  assert.match(report.skipped[0].error, /refused for the test/);
});

test("the Health page's Library scan check names the folder and the scanner's reason", { skip }, async () => {
  const report = await runHealthChecks();
  const c = report.checks.find((x: any) => x.id === 'library-scan');
  assert.ok(c, 'no library-scan check on the Health page');
  assert.equal(c.status, 'problem');
  assert.match(c.summary, /could not index 1 folder/);
  assert.ok(c.items.some((i: any) => i.title === `Library / ${BOOM}` && /refused for the test/.test(i.detail)), JSON.stringify(c.items));
});

test('a NUL in a ComicInfo field is stripped, and the series is indexed', { skip }, async () => {
  // A source's description can carry a `\u0000` (JSON allows the escape) and the downloader copied it into the
  // file; Postgres refuses it in any text value. Reintroduce by dropping XML_FORBIDDEN from field() in
  // lib/library.ts: this folder is skipped ("invalid byte sequence ... 0x00") and has no books.
  cbz(join(DL, 'Zsr/Nul', 'Chapter 1.cbz'), 'Nul\u0000Title');
  await persistScan();
  const b = await books('Zsr/Nul');
  assert.equal(b.length, 1, `the NUL cost the series: ${JSON.stringify(lastScanReport().skipped)}`);
  assert.equal(b[0].title, 'NulTitle');
});

test('a folder with a deleted twin in another library goes to the live row', { skip }, async () => {
  // A folder is unique per LIBRARY, so a deleted row can sit beside the live one. Deleted FIRST, so an
  // unordered lookup meets it first. Reintroduce by dropping the ORDER BY on the `known` lookup: the scan
  // takes the deleted twin, `continue`s, and the live series never gets its chapters.
  await q(`INSERT INTO libraries (id, name, path) VALUES ('lib_sr_twin','Twin','Elsewhere') ON CONFLICT (id) DO NOTHING`);
  await q(`INSERT INTO lib_series (id, source, title, folder, books_count, library_id, deleted_at)
           VALUES ('s_sr_twin_dead','Zsr','Twin','Zsr/Twin',0,'lib_sr_twin', now())`);
  await q(`INSERT INTO lib_series (id, source, title, folder, books_count, library_id)
           VALUES ('s_sr_twin_live','Zsr','Twin','Zsr/Twin',0,'lib')`);
  cbz(join(DL, 'Zsr/Twin', 'Chapter 1.cbz'), 'Twin');
  await persistScan();
  const b = await books('Zsr/Twin');
  assert.deepEqual(b.map((x) => [x.id, x.n]), [['s_sr_twin_live', 1]], JSON.stringify(b));
});

test('a Fetch whose chapter is on disk but cannot be indexed says so on its card', { skip }, async () => {
  const { registerAdapter } = await import('../src/lib/sources');
  const { startDownloadJob } = await import('../src/routes/sources');
  registerAdapter({
    id: SRC, name: 'Zzz SR',
    async search() { return []; },
    async getSeries(sid: string) { return { sourceId: sid, source: SRC, title: sid }; },
    async listChapters() { return []; },
    async getPageUrls() { throw new Error('the file is on disk; nothing should be fetched'); },
    async latest() { return []; },
  } as any);
  // The trigger lets the row in once (as the add would have written it), then refuses the scan's update.
  await q('ALTER TABLE lib_series DISABLE TRIGGER sr_boom');
  await q(`INSERT INTO lib_series (id, source, title, folder, books_count, library_id, source_id, source_series_id)
           VALUES ('s_sr_stuck','Zsr','Stuck','Zsr/Stuck',0,'lib',$1,'stuck-1')`, [SRC]);
  await q('ALTER TABLE lib_series ENABLE TRIGGER sr_boom');
  cbz(join(DL, 'Zsr/Stuck', 'Chapter 1.cbz'), 'Stuck');

  const Fastify = (await import('fastify')).default;
  const jwt = (await import('@fastify/jwt')).default;
  const app = Fastify();
  await app.register(jwt, { secret: process.env.JWT_SECRET! });
  await app.register((await import('../src/routes/sources')).default);
  await app.ready();
  await q(`DELETE FROM users WHERE username = 'sr-admin'`);
  const admin = (await q(`INSERT INTO users (username, display_name, password_hash, role, auth_kind)
                          VALUES ('sr-admin','sr-admin','x','admin','password') RETURNING id`))[0].id;
  const card = async () =>
    ((await app.inject({ method: 'GET', url: '/api/sources/jobs', headers: { authorization: `Bearer ${app.jwt.sign({ sub: admin, role: 'admin' })}` } }))
      .json().content as any[]).find((j) => j.folder === 'Zsr/Stuck');

  startDownloadJob({
    folder: 'Zsr/Stuck', title: 'Stuck', seriesId: 's_sr_stuck',
    chapters: [{ number: 1, title: 'Chapter 1', sourceId: `${SRC}-c1`, source: SRC } as any],
    meta: { series: 'Stuck' }, by: admin,
  });
  const t0 = Date.now();
  let c: any;
  while (Date.now() - t0 < 15_000) {
    c = await card();
    if (c && c.status !== 'downloading') break;
    await new Promise((r) => setTimeout(r, 50));
  }
  await app.close();
  // Reintroduce by dropping the `unindexed` check in startDownloadJob: the card ends `done` with no reason --
  // "Fetching 1 chapters" for a second, then nothing, which is exactly what #109 reported.
  assert.equal(c?.status, 'error', JSON.stringify(c));
  assert.match(c?.reason ?? '', /Chapter 1 is on disk, but the library scan could not add it \(the library refused it: refused for the test/);
  // v0.49.1: the card's reason as codes too, the database's refusal riding as a parameter, and they say its English
  // (lib/said.ts englishOf). Reintroduce `j.reason = notInLibraryReason(…)` alone: no codes, and this fails.
  const { englishOf } = await import('../src/lib/said');
  assert.deepEqual(c?.reasonSaid?.map((s: any) => s.code), ['job.notInLibrary', 'census.refused', 'job.healthDetails']);
  assert.equal(englishOf(c?.reasonSaid), c?.reason, 'the card\'s codes say something else');
  await q(`DELETE FROM users WHERE username = 'sr-admin'`).catch(() => {});
});

// ---- v0.48.2 --------------------------------------------------------------------------------------------

/** A signed-in admin and the jobs route, for reading job cards as the web app does. */
async function jobsApp() {
  const Fastify = (await import('fastify')).default;
  const jwt = (await import('@fastify/jwt')).default;
  const app = Fastify();
  await app.register(jwt, { secret: process.env.JWT_SECRET! });
  await app.register((await import('../src/routes/sources')).default);
  await app.ready();
  await q(`DELETE FROM users WHERE username = 'sr-admin'`);
  const admin: string = (await q(`INSERT INTO users (username, display_name, password_hash, role, auth_kind)
                          VALUES ('sr-admin','sr-admin','x','admin','password') RETURNING id`))[0].id;
  const token = app.jwt.sign({ sub: admin, role: 'admin' });
  const card = async (folder: string) =>
    ((await app.inject({ method: 'GET', url: '/api/sources/jobs', headers: { authorization: `Bearer ${token}` } }))
      .json().content as any[]).find((j) => j.folder === folder);
  const settled = async (folder: string) => {
    const t0 = Date.now();
    let c: any;
    while (Date.now() - t0 < 20_000) {
      c = await card(folder);
      if (c && c.status !== 'downloading') return c;
      await new Promise((r) => setTimeout(r, 50));
    }
    return c;
  };
  return { app, admin, settled };
}

function registerDownloader() {
  return import('../src/lib/sources').then(({ registerAdapter }) => registerAdapter({
    id: SRC_DL, name: 'Zzz SR DL',
    async search() { return []; },
    async getSeries(sid: string) { return { sourceId: sid, source: SRC_DL, title: sid }; },
    async listChapters() { return [1, 2].map((n) => ({ number: n, title: `Chapter ${n}`, sourceId: `${SRC_DL}-c${n}`, pages: 1 })); },
    async getPageUrls(chId: string) { return [`https://example.invalid/${chId}/p1.png`]; },
    async latest() { return []; },
  } as any));
}

test('requests during a scan share one follow-up, and nobody waits for a third scan', { skip }, async () => {
  // Reintroduce by starting a scan on every call: five calls, five scans. Reintroduce the first version's
  // `return persistScan()` in the follow-up: a caller that asks again the moment its own scan ends starts the
  // second scan first, and the follow-up then chains a THIRD behind it.
  const { scanCount } = (await import('../src/lib/library')) as any;
  await persistScan(); // nothing of an earlier test's still running: `first` must start a scan of its own
  const n0 = scanCount();
  const first = persistScan();
  const second = persistScan();
  const third = persistScan();
  assert.notEqual(first, second, 'a request during a scan was answered with the scan already running');
  assert.equal(second, third, 'two requests during one scan got two different follow-ups');
  // The first caller asks again the moment its scan ends, before the follow-up has run.
  const again = first.then(() => persistScan());
  await Promise.all([first, second, third, again]);
  assert.equal(scanCount() - n0, 2, 'one scan and one follow-up were not enough for four requests');
  // Nothing left running or queued: the next call starts a fresh scan of its own.
  const next = persistScan();
  assert.notEqual(next, second);
  await next;
  assert.equal(scanCount() - n0, 3);
});

test("a download's scan indexes its folder, not the library", { skip }, async () => {
  // v0.108.2: an add downloads and then asks for a scan. A full pass is hours on a large library, and the one
  // running had already walked past the folder -- so the series had no row, Discover offered it again, and a
  // second add found the file on disk and did nothing. Reintroduce by calling persistScan() with no folder at
  // the end of a job: the second folder is indexed too and the library's report moves.
  const folder = 'Zsr/Added Now';
  const other = 'Zsr/Not Yet';
  cbz(join(DL, folder, 'Chapter 1.cbz'), 'Added Now');
  cbz(join(DL, other, 'Chapter 1.cbz'), 'Not Yet');
  const report = lastScanReport();
  await persistScan(folder);
  assert.deepEqual((await books(folder)).map((b) => b.n), [1], 'the folder the job wrote was not indexed');
  assert.equal((await books(other)).length, 0, 'the pass walked the library anyway');
  assert.equal(lastScanReport(), report, 'a one-folder pass rewrote the library scan report');
});

test('a folder asked for during a full pass is indexed by that pass, which still finishes', { skip }, async () => {
  // #469 review: a server that downloads all day asks for a folder every few chapters. Cutting the full pass
  // short each time would leave the folders added by hand unindexed and the Health report at the last pass that
  // completed. Reintroduce by stopping the pass on `onlyNext`: the report below is the previous pass's and a
  // second scan runs for the folder.
  const { scanCount } = (await import('../src/lib/library')) as any;
  const folder = 'Zsr/Asked Now';
  const later = 'Zsr/Asked Twice';
  const other = 'Zsr/Still Walking';
  cbz(join(DL, folder, 'Chapter 1.cbz'), 'Asked Now');
  cbz(join(DL, later, 'Chapter 1.cbz'), 'Asked Twice');
  cbz(join(DL, other, 'Chapter 1.cbz'), 'Still Walking');
  const report = lastScanReport();
  const n0 = scanCount();
  const full = persistScan();
  const only = persistScan(folder);
  const only2 = persistScan(later);
  await Promise.all([full, only, only2]);
  assert.deepEqual((await books(folder)).map((b) => b.n), [1], 'the folder the download asked for was not indexed');
  assert.deepEqual((await books(later)).map((b) => b.n), [1], 'the second folder asked for was not indexed');
  assert.deepEqual((await books(other)).map((b) => b.n), [1], 'the full pass stopped for the folder');
  assert.notEqual(lastScanReport(), report, 'the full pass wrote no report of its own');
  assert.equal(scanCount() - n0, 1, 'a second scan ran for a folder the first one indexed');
});

/**
 * A full pass held where the test wants it (#469 review), so a download can ask for its folder at a known point of
 * a pass that is still running: a folder named `Zsr/Gate <n>` waits, the first time a pass indexes it, until the
 * test opens gate n (an advisory lock it holds). The walk meets folders in the disk's order, not the alphabet's, so
 * a test relies only on a gate in the library root (walked, and indexed, before every downloads folder), on one it
 * asked for itself (taken in the order asked), or on one it has seen the pass waiting at.
 */
async function gates(...held: number[]) {
  const { pool } = (await import('../src/lib/db')) as any;
  await q(`CREATE OR REPLACE FUNCTION sr_gate() RETURNS trigger AS $$
             BEGIN IF NEW.folder ~ '^Zsr/Gate [0-9]+$' THEN PERFORM pg_advisory_xact_lock(469, substring(NEW.folder from '[0-9]+$')::int); END IF; RETURN NEW; END
           $$ LANGUAGE plpgsql`);
  await q('DROP TRIGGER IF EXISTS sr_gate ON lib_series');
  await q('CREATE TRIGGER sr_gate BEFORE INSERT ON lib_series FOR EACH ROW EXECUTE FUNCTION sr_gate()');
  const client = await pool.connect();
  for (const n of held) await client.query('SELECT pg_advisory_lock(469, $1)', [n]);
  const open = async (n: number) => {
    const at = held.indexOf(n);
    if (at < 0) return;
    held.splice(at, 1);
    await client.query('SELECT pg_advisory_unlock(469, $1)', [n]);
  };
  return {
    open,
    /** Until the pass is waiting at gate n. */
    async reached(n: number) {
      for (const t0 = Date.now(); Date.now() - t0 < 20_000; await new Promise((r) => setTimeout(r, 20))) {
        const waiting = await q(`SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND classid = 469 AND objid = $1 AND NOT granted`, [n]);
        if (waiting.length) return;
      }
      throw new Error(`the pass never reached gate ${n}`);
    },
    async close() {
      for (const n of [...held]) await open(n);
      client.release(true);
      await q('DROP TRIGGER IF EXISTS sr_gate ON lib_series');
    },
  };
}

/** True when `p` settles within `ms`; false while it is still waiting (behind a gate the test holds, say). */
async function answered(p: Promise<unknown>, ms = 15_000): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([p.then(() => true), new Promise<boolean>((r) => { timer = setTimeout(() => r(false), ms); })]);
  } finally {
    clearTimeout(timer);
  }
}

/** Off the disk, so the later tests' passes and the census never meet them. */
const forget = (...folders: string[]) => {
  for (const f of folders) for (const root of [DL, LIB_ROOT]) rmSync(join(root, f), { recursive: true, force: true });
};

test('a folder the running pass already indexed is listed again when a download asks, before the pass ends', { skip }, async () => {
  // #469 review: a Fetch into a series the running full pass had already been through was answered at once, with
  // its new chapter never listed and no pass queued for it -- the job card said "on disk but not in the library"
  // until the next full pass. Reintroduce by answering, in takeAsked, a folder this pass has been through instead
  // of listing it again (the first version did): `again` is answered with chapter 1 alone. Reintroduce by answering
  // whoever has asked by the time a turn ends (`asks` for `t.seen` in endTurn): Gate 2's second chapter is missing.
  const { scanCount, scanRunning } = (await import('../src/lib/library')) as any;
  const target = 'Zsr/Landed Twice';
  cbz(join(DL, target, 'Chapter 1.cbz'), 'Landed Twice');
  cbz(join(LIB_ROOT, 'Zsr/Gate 1', 'Chapter 1.cbz'), 'Gate 1');
  const gate = await gates(1, 2, 3);
  const n0 = scanCount();
  const full = persistScan();
  try {
    await gate.reached(1);
    const first = persistScan(target);
    // Asked for after the target, so taken after it: the pass is held again once it has been through the target.
    cbz(join(DL, 'Zsr/Gate 2', 'Chapter 1.cbz'), 'Gate 2');
    const gate2 = persistScan('Zsr/Gate 2');
    await gate.open(1);
    assert.ok(await answered(first), 'the download waited for the whole pass');
    assert.deepEqual((await books(target)).map((b) => b.n), [1]);
    await gate.reached(2);
    // The download's next chapter lands in the folder the pass has been through, and the job asks -- twice, as its
    // every-five-chapters scan and its last one can. And a chapter lands in Gate 2, whose turn is under way: that
    // turn listed the folder before it landed.
    cbz(join(DL, target, 'Chapter 2.cbz'), 'Landed Twice');
    const again = Promise.all([persistScan(target), persistScan(target)]);
    cbz(join(DL, 'Zsr/Gate 2', 'Chapter 2.cbz'), 'Gate 2');
    const midTurn = persistScan('Zsr/Gate 2');
    cbz(join(DL, 'Zsr/Gate 3', 'Chapter 1.cbz'), 'Gate 3');
    const gate3 = persistScan('Zsr/Gate 3');
    await gate.open(2);
    assert.ok(await answered(Promise.all([again, midTurn])), 'a download that asked again waited for the whole pass');
    assert.deepEqual((await books(target)).map((b) => b.n), [1, 2], 'answered with the chapter it asked for not indexed');
    assert.deepEqual((await books('Zsr/Gate 2')).map((b) => b.n), [1, 2], 'answered by a turn that listed the folder before the chapter landed');
    assert.ok(scanRunning(), 'precondition: answered while the pass is still running');
    await gate.open(3);
    await Promise.all([full, gate2, gate3]);
    assert.equal(scanCount() - n0, 1, 'a second pass ran for folders the running one could take');
  } finally {
    await gate.close();
    await full.catch(() => {});
    forget(target, 'Zsr/Gate 1', 'Zsr/Gate 2', 'Zsr/Gate 3');
  }
});

test('a folder the walk listed before the download asked is listed again, not indexed from that listing', { skip }, async () => {
  // #469 review: a folder the walk had found and the pass not yet reached was left to its turn, which indexed the
  // walk's listing -- taken before the chapter landed -- and answered the job: chapter 1 in the library, chapter 2 on
  // disk and not. Reintroduce by taking the walk's listing for a fresh one (`asks` for `walkSeen` in listedAt):
  // `asked` is answered with chapter 1 alone.
  const { scanRunning } = (await import('../src/lib/library')) as any;
  const target = 'Zsr/Listed Early';
  cbz(join(DL, target, 'Chapter 1.cbz'), 'Listed Early');
  cbz(join(LIB_ROOT, 'Zsr/Gate 4', 'Chapter 1.cbz'), 'Gate 4');
  const gate = await gates(4, 5);
  const full = persistScan();
  try {
    // Held in the library root: both roots are walked, the target listed with chapter 1, its turn still ahead.
    await gate.reached(4);
    cbz(join(DL, target, 'Chapter 2.cbz'), 'Listed Early');
    const asked = persistScan(target);
    cbz(join(DL, 'Zsr/Gate 5', 'Chapter 1.cbz'), 'Gate 5');
    const gate5 = persistScan('Zsr/Gate 5');
    await gate.open(4);
    assert.ok(await answered(asked), 'the download waited for the whole pass');
    assert.deepEqual((await books(target)).map((b) => b.n), [1, 2], 'indexed from the listing the walk took before the chapter landed');
    assert.ok(scanRunning(), 'precondition: answered while the pass is still running');
    await gate.open(5);
    await Promise.all([full, gate5]);
    assert.deepEqual((await books(target)).map((b) => b.n), [1, 2]);
  } finally {
    await gate.close();
    await full.catch(() => {});
    forget(target, 'Zsr/Gate 4', 'Zsr/Gate 5');
  }
});

test('a folder that cannot be indexed answers the download that asked, with the reason, and is listed once', { skip }, async () => {
  // A download's folder the database refuses must not leave its job waiting, and its card must say why: the refusal
  // is kept for it (scanRefusal), as the report's `skipped` keeps it for a full pass. Asked for again in the same
  // pass it is indexed -- and refused -- again, and is still one folder. Reintroduce by keeping every turn's counts
  // in endTurn: the report lists the folder twice.
  const { scanReasonFor } = await import('../src/lib/downloadCensus');
  const refused = 'Zsr/Refused Midway';
  cbz(join(DL, refused, 'Chapter 1.cbz'), 'Refused Midway');
  cbz(join(LIB_ROOT, 'Zsr/Gate 6', 'Chapter 1.cbz'), 'Gate 6');
  const gate = await gates(6, 7);
  const full = persistScan();
  try {
    await gate.reached(6);
    const asked = persistScan(refused);
    cbz(join(DL, 'Zsr/Gate 7', 'Chapter 1.cbz'), 'Gate 7');
    const gate7 = persistScan('Zsr/Gate 7');
    await gate.open(6);
    assert.ok(await answered(asked), 'the download was left waiting on a folder the pass could not index');
    assert.match(scanReasonFor(refused) ?? '', /the library refused it: refused for the test/);
    await gate.reached(7);
    const again = persistScan(refused);
    await gate.open(7);
    assert.ok(await answered(again), 'the download that asked again was left waiting');
    await Promise.all([full, gate7]);
    assert.equal(lastScanReport().skipped.filter((s: any) => s.folder === refused).length, 1, 'a folder indexed twice in one pass is listed twice');
  } finally {
    await gate.close();
    await full.catch(() => {});
    forget(refused, 'Zsr/Gate 6', 'Zsr/Gate 7');
  }
});

test('a Fetch whose download the scan never indexes ends as an error that says so', { skip }, async () => {
  // v0.48.0 checked only chapters it FOUND on disk. One that downloaded into a folder the scan never indexed
  // ended "done" -- the card green, the chapter nowhere. Reintroduce by checking `onDisk` alone in
  // startDownloadJob: this card reads `done`.
  await registerDownloader();
  globalThis.fetch = (async () => new Response(PIXEL, { status: 200, headers: { 'content-type': 'image/png' } })) as typeof fetch;
  await q('ALTER TABLE lib_series DISABLE TRIGGER sr_boom');
  await q(`INSERT INTO lib_series (id, source, title, folder, books_count, library_id, source_id, source_series_id)
           VALUES ('s_sr_refused','Zsr','Refused','Zsr/Refused',0,'lib',$1,'refused-1')`, [SRC_DL]);
  await q('ALTER TABLE lib_series ENABLE TRIGGER sr_boom');
  const { startDownloadJob } = await import('../src/routes/sources');
  const { app, admin, settled } = await jobsApp();
  try {
    startDownloadJob({
      folder: 'Zsr/Refused', title: 'Refused', seriesId: 's_sr_refused',
      chapters: [{ number: 1, title: 'Chapter 1', sourceId: `${SRC_DL}-c1`, source: SRC_DL } as any],
      meta: { series: 'Refused' }, by: admin,
    });
    const c = await settled('Zsr/Refused');
    assert.ok(existsSync(join(DL, 'Zsr/Refused', 'Chapter 1.cbz')), 'the chapter never downloaded; the test proves nothing');
    assert.equal(c?.status, 'error', JSON.stringify(c));
    assert.match(c?.reason ?? '', /Chapter 1 is on disk, but the library scan could not add it \(the library refused it: refused for the test/);
  } finally {
    globalThis.fetch = realFetch;
    await app.close();
  }
});

test('an add whose download the scan never indexes ends as an error that says so', { skip }, async () => {
  // The Discover half of #109: the add downloaded every chapter into a folder the scan never indexed, and ended
  // "done" with the series nowhere in the library. Reintroduce by dropping the check at the end of the add's
  // run: this card reads `done`.
  await registerDownloader();
  globalThis.fetch = (async () => new Response(PIXEL, { status: 200, headers: { 'content-type': 'image/png' } })) as typeof fetch;
  const { addSeriesFromSource } = await import('../src/routes/sources');
  const { app, admin, settled } = await jobsApp();
  try {
    const r = await addSeriesFromSource({ source: SRC_DL, sourceId: 'Refused Add', chapterCount: 2, userId: admin, wait: true });
    assert.equal(r.ok, true, JSON.stringify(r));
    const c = await settled('Zzz SR DL/Refused Add');
    assert.ok(existsSync(join(DL, 'Zzz SR DL/Refused Add', 'Chapter 2.cbz')), 'the chapters never downloaded; the test proves nothing');
    assert.equal(c?.status, 'error', JSON.stringify(c));
    assert.match(c?.reason ?? '', /Chapters 1, 2 are on disk, but the library scan could not add them/);
  } finally {
    globalThis.fetch = realFetch;
    await app.close();
  }
});

test('Admin → Health → Downloads missing from the library lists them, with the reason', { skip }, async () => {
  // Reintroduce by counting a file as present whenever its FOLDER has a series row: Zsr/Refused has one.
  const { clearCensusCache } = await import('../src/lib/downloadCensus');
  // Straight in the downloads folder: never a series, whatever the scan does.
  cbz(join(DL, 'Loose.cbz'), 'Loose');
  await new Promise((r) => setTimeout(r, 20)); // its mtime strictly before the scan below begins
  await persistScan();
  // Landed after that scan began: not scanned yet, which is not the same as missing.
  cbz(join(DL, 'Zsr/Late', 'Chapter 1.cbz'), 'Late');
  clearCensusCache();
  const report = await runHealthChecks();
  const c = report.checks.find((x: any) => x.id === 'downloads-missing');
  assert.ok(c, 'no downloads-missing check on the Health page');
  assert.equal(c.status, 'problem');
  const item = (folder: string) => c.items.find((i: any) => i.title === `Downloads / ${folder}`);
  assert.match(item('Zsr/Refused')?.detail ?? '', /1 chapter not in the library \(Chapter 1\.cbz\): the library refused it: refused for the test/, JSON.stringify(c.items));
  assert.equal(item('Zsr/Refused')?.seriesId, 's_sr_refused', 'the item does not lead to its series');
  assert.match(item('Zzz SR DL/Refused Add')?.detail ?? '', /2 chapters not in the library/);
  assert.match(item('(the folder itself)')?.detail ?? '', /straight in the downloads folder: only a folder can be a series/);
  assert.equal(item('Zsr/Late'), undefined, 'a chapter newer than the last scan was called missing');
  assert.match(c.note ?? '', /1 landed after the last scan began/);
  // A stray file of the person's own, where the scan never reads chapters: listed, dimmed, never counted.
  assert.equal(item('(the folder itself)')?.info, true, 'a stray file of the person\'s own turns Health red');
  assert.match(c.note ?? '', /1 folder holds files of your own where the scan never reads chapters/);
  // Every indexed download is present, and not listed.
  assert.equal(item('Zsr/Downloaded'), undefined);
  rmSync(join(DL, 'Loose.cbz'), { force: true });
  clearCensusCache();
});

test('a removed series\' files are counted, not listed; a chapter still marked deleted is not in the library', { skip }, async () => {
  const { clearCensusCache, notInLibrary } = await import('../src/lib/downloadCensus');
  // Removed while a download was still going: files with no rows in a folder whose every row is removed.
  // Reintroduce by deciding "removed" from the rows alone: this folder is listed as missing, with no reason.
  await q(`INSERT INTO lib_series (id, source, title, folder, books_count, library_id, deleted_at)
           VALUES ('s_sr_gone','Zsr','Gone','Zsr/Gone',0,'lib', now())`);
  cbz(join(DL, 'Zsr/Gone', 'Chapter 1.cbz'), 'Gone');
  // A tombstone at the very path a Fetch writes to (Fetch again marks the old copy deleted first). Only the
  // scan that reads the new file clears it, and this folder is one the scan never gets through. Reintroduce by
  // dropping `pruned_at IS NULL` from notInLibrary: the tombstone reads as the chapter, and the card says done.
  await q(`INSERT INTO lib_books (id, series_id, source, file, number, title, mtime, root, pruned_at)
           VALUES ('b_sr_tomb','s_sr_refused','Zsr','Zsr/Refused/Chapter 1.cbz',1,'Chapter 1',0,$1, now())`, [DL]);
  try {
    await persistScan();
    clearCensusCache();
    const report = await runHealthChecks();
    const c = report.checks.find((x: any) => x.id === 'downloads-missing');
    const item = (folder: string) => c.items.find((i: any) => i.title === `Downloads / ${folder}`);
    assert.equal(item('Zsr/Gone'), undefined, 'a removed series\' download is listed as missing');
    assert.match(c.note ?? '', /1 belongs to series someone removed/);
    assert.ok(item('Zsr/Refused'), 'a chapter still marked deleted counts as in the library');
    assert.deepEqual(await notInLibrary('Zsr/Refused', [1]), [1], 'a tombstone at the path counts as the chapter');
  } finally {
    await q(`DELETE FROM lib_books WHERE id = 'b_sr_tomb'`).catch(() => {});
    await q(`DELETE FROM lib_series WHERE id = 's_sr_gone'`).catch(() => {});
    rmSync(join(DL, 'Zsr/Gone'), { recursive: true, force: true });
    clearCensusCache();
  }
});

test('the census is taken again once a scan has run, not five minutes later', { skip }, async () => {
  // Reintroduce by caching on age alone: the second census is the first one, and still says missing.
  const { downloadCensus, clearCensusCache } = await import('../src/lib/downloadCensus');
  clearCensusCache();
  cbz(join(DL, 'Zsr/Cached', 'Chapter 1.cbz'), 'Cached');
  await new Promise((r) => setTimeout(r, 20));
  await q(`DROP TRIGGER IF EXISTS sr_boom_cached ON lib_series`);
  // Refused first, so it is missing; then let through, and scanned.
  await q(`CREATE OR REPLACE FUNCTION sr_boom_cached() RETURNS trigger AS $$
             BEGIN IF NEW.folder = 'Zsr/Cached' THEN RAISE EXCEPTION 'not yet'; END IF; RETURN NEW; END $$ LANGUAGE plpgsql`);
  await q('CREATE TRIGGER sr_boom_cached BEFORE INSERT OR UPDATE ON lib_series FOR EACH ROW EXECUTE FUNCTION sr_boom_cached()');
  try {
    await persistScan();
    await new Promise((r) => setTimeout(r, 20));
    const a = await downloadCensus();
    assert.ok(a.missing.some((m: any) => m.folder === 'Zsr/Cached'), JSON.stringify(a.missing));
    await q('DROP TRIGGER sr_boom_cached ON lib_series');
    await persistScan();
    const b = await downloadCensus();
    assert.ok(!b.missing.some((m: any) => m.folder === 'Zsr/Cached'), 'the census from before the scan was reused');
    // And one census at a time: two askers at once share it.
    clearCensusCache();
    const [x, y] = [downloadCensus(), downloadCensus()];
    assert.equal(x, y, 'two askers walked the downloads folder twice');
    await x;
  } finally {
    await q('DROP TRIGGER IF EXISTS sr_boom_cached ON lib_series').catch(() => {});
    await q('DROP FUNCTION IF EXISTS sr_boom_cached()').catch(() => {});
    clearCensusCache();
  }
});

const asRoot = typeof process.getuid === 'function' && process.getuid() === 0;
test('a downloads folder the scan cannot read is on the Health page, not skipped in silence', { skip: skip || (asRoot && 'root reads everything') }, async () => {
  // Reintroduce by returning quietly on a failed listing in findSeriesDirs: Library scan says all is well.
  cbz(join(DL, 'Zsr/Locked', 'Chapter 1.cbz'), 'Locked');
  chmodSync(join(DL, 'Zsr/Locked'), 0o000);
  try {
    await persistScan();
    const report = await runHealthChecks();
    const c = report.checks.find((x: any) => x.id === 'library-scan');
    assert.equal(c.status, 'problem', JSON.stringify(c));
    assert.ok(c.items.some((i: any) => i.title === 'Downloads / Zsr/Locked' && /could not be read \(EACCES\)/.test(i.detail)), JSON.stringify(c.items));
    assert.match(c.summary, /left out 1 folder or file it could not read/);
  } finally {
    chmodSync(join(DL, 'Zsr/Locked'), 0o755);
  }
});
