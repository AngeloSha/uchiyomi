// "Leading zeros in chapter file names" (lib/chapterZeros.ts, #492), against real files and a real library: the files
// and their rows move together, reading progress stays, and nothing that is not the downloader's own is touched.
//
// Skipped automatically unless TEST_DATABASE_URL is set (CI provides a throwaway Postgres service).
import test, { before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

const DSN = process.env.TEST_DATABASE_URL;
let ROOT = '', DL = '', LIB = '';
if (DSN) {
  ROOT = mkdtempSync(join(tmpdir(), 'yomi-cz-'));
  DL = join(ROOT, 'dl');
  LIB = join(ROOT, 'lib');
  mkdirSync(DL, { recursive: true });
  mkdirSync(LIB, { recursive: true });
  process.env.DL_ROOT = DL;
  process.env.LIBRARY_ROOT = LIB;
  process.env.CACHE_DIR = join(ROOT, 'cache');
  process.env.DATABASE_URL = DSN;
  process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret-at-least-16-chars';
  process.env.CONFIG_DIR = process.env.CONFIG_DIR || '/tmp/uchiyomi-test-config';
  process.env.LIBRARY_BACKEND = 'owned';
  process.env.MIN_FREE_GB = '0';
  process.env.UCHIYOMI_PING_URL = '';
}
const skip = DSN ? false : 'set TEST_DATABASE_URL to run';
const AdmZip = require('adm-zip');

let q: any, names: typeof import('../src/lib/chapterZeros'), dl: typeof import('../src/lib/downloader');
let lib: typeof import('../src/lib/library'), bulk: typeof import('../src/lib/bulkNewest'), user = '';
const S = 's_cz_tale', DIR = 'T!cz/Zero Tale';

function cbz(abs: string) {
  mkdirSync(dirname(abs), { recursive: true });
  const z = new AdmZip();
  z.addFile('001.png', Buffer.alloc(400, 7));
  writeFileSync(abs, z.toBuffer());
}
async function book(id: string, root: string, name: string, number: number, o: { file?: boolean; pruned?: boolean } = {}) {
  if (o.file !== false) cbz(join(root, DIR, name));
  await q(`INSERT INTO lib_books (id, series_id, source, file, number, title, mtime, root, pages, pruned_at)
           VALUES ($1, $2, 'T!cz', $3, $4, $5, 1, $6, 1, CASE WHEN $7 THEN now() END)`,
    [id, S, `${DIR}/${name}`, number, name.replace(/\.cbz$/, ''), root, !!o.pruned]);
}
const files = async (): Promise<Record<string, string>> =>
  Object.fromEntries((await q('SELECT id, file FROM lib_books WHERE series_id = $1 ORDER BY id', [S])).map((r: any) => [r.id, r.file.slice(DIR.length + 1)]));
const disk = (root = DL) => (existsSync(join(root, DIR)) ? readdirSync(join(root, DIR)).sort() : []);
const zeros = (on: boolean) => q('UPDATE server_settings SET chapter_zeros = $1, chapter_zeros_pending = true WHERE id = 1', [on]);

before(async () => {
  if (skip) return;
  const { migrate } = await import('../src/lib/migrate');
  await migrate();
  ({ q } = await import('../src/lib/db'));
  names = await import('../src/lib/chapterZeros');
  dl = await import('../src/lib/downloader');
  lib = await import('../src/lib/library');
  bulk = await import('../src/lib/bulkNewest');
  user = (await q(`INSERT INTO users (username, display_name, password_hash, role, auth_kind) VALUES ('cz_reader', 'cz', 'x', 'user', 'password') RETURNING id`))[0].id;
});
beforeEach(async () => {
  if (skip) return;
  names.chapterZeroHooks.beforeCommit = undefined;
  await q('DELETE FROM read_progress WHERE user_id = $1', [user]);
  await q('DELETE FROM lib_books WHERE series_id = $1', [S]);
  await q('DELETE FROM lib_series WHERE id = $1', [S]);
  for (const r of [DL, LIB]) rmSync(join(r, 'T!cz'), { recursive: true, force: true });
  await q('UPDATE server_settings SET chapter_zeros = false, chapter_zeros_pending = false WHERE id = 1');
  await q(`INSERT INTO lib_series (id, source, title, folder, books_count) VALUES ($1, 'T!cz', 'Zero Tale', $2, 0)`, [S, DIR]);
});
after(async () => {
  if (skip) return;
  await q('DELETE FROM read_progress WHERE user_id = $1', [user]);
  await q('DELETE FROM lib_books WHERE series_id = $1', [S]);
  await q('DELETE FROM lib_series WHERE id = $1', [S]);
  await q('DELETE FROM users WHERE id = $1', [user]);
  await q('UPDATE server_settings SET chapter_zeros = false, chapter_zeros_pending = false WHERE id = 1');
  rmSync(ROOT, { recursive: true, force: true });
  const { pool } = await import('../src/lib/db');
  await pool.end();
});

test('on renames the downloads and their rows, off puts them back, and progress stays', { skip }, async () => {
  await book('b_cz_1', DL, 'Chapter 1.cbz', 1);
  await book('b_cz_2', DL, 'Chapter 10.5.cbz', 10.5);
  await book('b_cz_3', DL, 'Chapter 1000.cbz', 1000);
  await book('b_cz_4', DL, 'Omake.cbz', 0);
  await book('b_cz_5', LIB, 'Chapter 7.cbz', 7);
  await q('INSERT INTO read_progress (user_id, book_id, series_id, page, completed) VALUES ($1, $2, $3, 1, true)', [user, 'b_cz_1', S]);
  await zeros(true);
  assert.deepEqual(await names.alignChapterZeros(), { renamed: 2, busy: 0, failed: 0 });
  assert.deepEqual(disk(), ['Chapter 0001.cbz', 'Chapter 0010.5.cbz', 'Chapter 1000.cbz', 'Omake.cbz']);
  // Reintroduce by dropping `root = $2` in renameSeries: the owner's own file is renamed.
  assert.deepEqual(disk(LIB), ['Chapter 7.cbz']);
  assert.deepEqual(await files(), { b_cz_1: 'Chapter 0001.cbz', b_cz_2: 'Chapter 0010.5.cbz', b_cz_3: 'Chapter 1000.cbz', b_cz_4: 'Omake.cbz', b_cz_5: 'Chapter 7.cbz' });

  // A scan finds the same books under the new names: no second row, and the title without the zeros.
  await lib.persistScan();
  const rows = await q('SELECT id, title FROM lib_books WHERE series_id = $1 ORDER BY id', [S]);
  assert.equal(rows.length, 5);
  assert.equal(rows[0].title, 'Chapter 1');
  assert.equal((await q('SELECT 1 FROM read_progress WHERE book_id = $1', ['b_cz_1'])).length, 1);
  assert.equal((await q('SELECT chapter_zeros_pending AS p FROM server_settings WHERE id = 1'))[0].p, false);

  await zeros(false);
  assert.equal((await names.alignChapterZeros()).renamed, 2);
  assert.deepEqual(disk(), ['Chapter 1.cbz', 'Chapter 10.5.cbz', 'Chapter 1000.cbz', 'Omake.cbz']);
});

test('off and never on, nobody\'s file is renamed', { skip }, async () => {
  // Reintroduce by running the pass whenever the switch is off: a file somebody named with zeros loses them at a restart.
  await book('b_cz_1', DL, 'Chapter 0001.cbz', 1);
  assert.equal((await names.alignChapterZeros()).renamed, 0);
  assert.deepEqual(disk(), ['Chapter 0001.cbz']);
});

test('a name already taken is never overwritten', { skip }, async () => {
  await book('b_cz_1', DL, 'Chapter 1.cbz', 1);
  await book('b_cz_2', DL, 'Chapter 0001.cbz', 1);
  await book('b_cz_3', DL, 'Chapter 2.cbz', 2);
  cbz(join(DL, DIR, 'Chapter 0002.cbz')); // on disk and in no row
  await zeros(true);
  assert.equal((await names.alignChapterZeros()).renamed, 0);
  assert.deepEqual(disk(), ['Chapter 0001.cbz', 'Chapter 0002.cbz', 'Chapter 1.cbz', 'Chapter 2.cbz']);
});

test('a chapter whose file is not there keeps its name, and a deleted one follows', { skip }, async () => {
  // A drive that is not mounted looks exactly like missing files, and they come back under their old names.
  await book('b_cz_1', DL, 'Chapter 1.cbz', 1, { file: false });
  await book('b_cz_2', DL, 'Chapter 2.cbz', 2, { file: false, pruned: true });
  await zeros(true);
  await names.alignChapterZeros();
  assert.deepEqual(await files(), { b_cz_1: 'Chapter 1.cbz', b_cz_2: 'Chapter 0002.cbz' });
});

test('a failure puts every file back; a crash is finished by the next pass', { skip }, async () => {
  await book('b_cz_1', DL, 'Chapter 1.cbz', 1);
  await book('b_cz_2', DL, 'Chapter 2.cbz', 2);
  await zeros(true);
  names.chapterZeroHooks.beforeCommit = () => { throw new Error('the database went away'); };
  assert.deepEqual(await names.alignChapterZeros(), { renamed: 0, busy: 0, failed: 1 });
  assert.deepEqual(disk(), ['Chapter 1.cbz', 'Chapter 2.cbz']);
  assert.deepEqual(await files(), { b_cz_1: 'Chapter 1.cbz', b_cz_2: 'Chapter 2.cbz' });
  assert.equal((await q('SELECT chapter_zeros_pending AS p FROM server_settings WHERE id = 1'))[0].p, true, 'still to finish');

  // The crash: a file at its new name, its row at the old.
  names.chapterZeroHooks.beforeCommit = undefined;
  renameSync(join(DL, DIR, 'Chapter 1.cbz'), join(DL, DIR, 'Chapter 0001.cbz'));
  assert.equal((await names.alignChapterZeros()).renamed, 2);
  assert.deepEqual(disk(), ['Chapter 0001.cbz', 'Chapter 0002.cbz']);
  assert.deepEqual(await files(), { b_cz_1: 'Chapter 0001.cbz', b_cz_2: 'Chapter 0002.cbz' });
});

test('a series something is writing to waits', { skip }, async () => {
  await book('b_cz_1', DL, 'Chapter 1.cbz', 1);
  await zeros(true);
  const claim = bulk.claimWriterFolders([DIR])!;
  try {
    assert.deepEqual(await names.alignChapterZeros(), { renamed: 0, busy: 1, failed: 0 });
    assert.deepEqual(disk(), ['Chapter 1.cbz']);
  } finally { claim.release(); }
  assert.equal((await names.alignChapterZeros()).renamed, 1);
});

test('a chapter fetched again lands on the name it has', { skip }, async () => {
  await book('b_cz_1', DL, 'Chapter 1.cbz', 1);
  await book('b_cz_2', DL, 'Chapter 2.cbz', 2, { file: false, pruned: true });
  await q('UPDATE server_settings SET chapter_zeros = true WHERE id = 1');
  assert.equal(await dl.chapterFileFor(DIR, 1), `${DIR}/Chapter 1.cbz`, 'the row it has, renames still to come');
  assert.equal(await dl.chapterFileFor(DIR, 2), `${DIR}/Chapter 2.cbz`, 'a deleted chapter keeps its row, and its progress');
  assert.equal(await dl.chapterFileFor(DIR, 3), `${DIR}/Chapter 0003.cbz`, 'a new one goes by the switch');
  await q('UPDATE server_settings SET chapter_zeros = false WHERE id = 1');
  cbz(join(DL, DIR, 'Chapter 0004.cbz'));
  assert.equal(await dl.chapterFileFor(DIR, 4), `${DIR}/Chapter 0004.cbz`, 'on disk, not scanned yet');
  assert.equal(await dl.chapterFileFor(DIR, 5), `${DIR}/Chapter 5.cbz`);
});
