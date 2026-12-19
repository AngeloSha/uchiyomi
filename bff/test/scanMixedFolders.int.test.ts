// A folder that holds chapters AND subfolders with chapters of their own (#510, @XargonWan).
//
// Up to v0.111.0 the walk stopped at the first folder that directly held a chapter, so one stray
// `comics/Uncommon Stories.pdf` made `comics` a series of one chapter and hid the ~2,000 issues in
// Publisher/Series/ below it, with nothing in the log at any level. Now a series' subfolders are walked too
// (lib/library.ts findSeriesDirs, subSeries): each one that holds chapters is a series of its own.
//
// The other half matters as much: nothing already indexed may move. A series' id, folder, title and chapter list
// come from its own folder only, so a library scanned before this change scans to the same rows after it, plus
// the series it used to miss.
//
// Skipped automatically unless TEST_DATABASE_URL is set (CI provides a throwaway Postgres service).
import test, { before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, rm, writeFile, rename } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';

const DSN = process.env.TEST_DATABASE_URL;
const ROOT = join(tmpdir(), `uchiyomi-mixed-${process.pid}`);
const DL = join(tmpdir(), `uchiyomi-mixeddl-${process.pid}`);

if (DSN) {
  process.env.DATABASE_URL = DSN;
  process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret-at-least-16-chars';
  process.env.CONFIG_DIR = process.env.CONFIG_DIR || '/tmp/uchiyomi-test-config';
  process.env.LIBRARY_ROOT = ROOT;
  process.env.DL_ROOT = DL;
}
const skip = DSN ? false : 'set TEST_DATABASE_URL to run';

// eslint-disable-next-line @typescript-eslint/no-var-requires
const AdmZip = require('adm-zip');

let q: <T = any>(sql: string, params?: any[]) => Promise<T[]>;
let persistScan: () => Promise<any>;
let scanLog: { on: boolean };

async function cbz(relDir: string, name: string) {
  const zip = new AdmZip();
  zip.addFile('001.jpg', Buffer.from(`${relDir}/${name}`));
  await mkdir(join(ROOT, relDir), { recursive: true });
  await writeFile(join(ROOT, relDir, name), zip.toBuffer());
}

/** A one-page PDF, by hand (as in pdfEpub.test.ts): the scan lists a `.pdf` by name and indexes it. */
async function pdf(relDir: string, name: string) {
  const objs = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 600 900] >>',
  ];
  let out = '%PDF-1.4\n';
  const offs: number[] = [];
  objs.forEach((body, i) => { offs.push(out.length); out += `${i + 1} 0 obj\n${body}\nendobj\n`; });
  const xref = out.length;
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n${offs.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('')}`;
  out += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  await mkdir(join(ROOT, relDir), { recursive: true });
  await writeFile(join(ROOT, relDir, name), out);
}

async function img(relDir: string, name: string) {
  await mkdir(join(ROOT, relDir), { recursive: true });
  await writeFile(join(ROOT, relDir, name), Buffer.from('img'));
}

const series = () => q<{ id: string; folder: string; title: string; source: string; books_count: number; library_id: string }>(
  `SELECT id, folder, title, source, books_count, library_id FROM lib_series ORDER BY folder`,
);
const books = () => q<{ id: string; series_id: string; file: string; number: number }>(
  `SELECT id, series_id, file, number FROM lib_books ORDER BY file`,
);
const booksOf = async (folder: string) => (await q<{ file: string }>(
  `SELECT b.file FROM lib_books b JOIN lib_series s ON s.id = b.series_id WHERE s.folder = $1 ORDER BY b.file`, [folder],
)).map((r) => r.file);

before(async () => {
  if (!DSN) return;
  const { migrate } = await import('../src/lib/migrate');
  ({ q } = (await import('../src/lib/db')) as any);
  ({ persistScan, scanLog } = await import('../src/lib/library'));
  await migrate();
  await mkdir(DL, { recursive: true });
});

beforeEach(async () => {
  if (!DSN) return;
  await q(`DELETE FROM lib_books`);
  await q(`DELETE FROM lib_series`);
  await rm(ROOT, { recursive: true, force: true }).catch(() => {});
  await mkdir(ROOT, { recursive: true });
});

after(async () => {
  if (!DSN) return;
  await q(`DELETE FROM lib_books`).catch(() => {});
  await q(`DELETE FROM lib_series`).catch(() => {});
  await rm(ROOT, { recursive: true, force: true }).catch(() => {});
  await rm(DL, { recursive: true, force: true }).catch(() => {});
});

test('a loose file at the top of a library no longer hides the series below it', { skip }, async () => {
  // Reintroduce by returning right after the parent is pushed in findSeriesDirs (no subSeries call): only
  // `comics` is found, with its one book, and every other assertion here fails.
  await pdf('comics', 'Uncommon Stories.pdf');
  await cbz('comics/Marvel', 'Dark Reign The List X-Men (2009).cbz');
  await cbz('comics/Marvel/The Amazing Spider-Man', 'Amazing Spider-Man 001.cbz');
  await cbz('comics/Marvel/The Amazing Spider-Man', 'Amazing Spider-Man 002.cbz');
  await img('comics/Marvel/The Amazing Spider-Man', 'cover.jpg');
  await cbz('comics/Marvel/The Amazing Spider-Man/The Amazing Spider- Man Annuals', 'Annual 01.cbz');
  await cbz('comics/DC Comics/Batman', 'Batman 001.cbz');
  await cbz('comics/Dynamite Entertainment/Gargoyles (2022)', 'Gargoyles - 11 (2024).cbz');

  const lines: string[] = [];
  const log = console.log;
  scanLog.on = true;
  console.log = (...a: unknown[]) => { lines.push(a.map(String).join(' ')); };
  try {
    await persistScan();
  } finally {
    console.log = log;
    scanLog.on = false;
  }

  const rows = await series();
  assert.deepEqual(rows.map((r) => `${r.folder}|${r.source}|${r.books_count}`), [
    'comics|Library|1',
    'comics/DC Comics/Batman|DC Comics|1',
    'comics/Dynamite Entertainment/Gargoyles (2022)|Dynamite Entertainment|1',
    'comics/Marvel|comics|1',
    'comics/Marvel/The Amazing Spider-Man|Marvel|2',
    'comics/Marvel/The Amazing Spider-Man/The Amazing Spider- Man Annuals|The Amazing Spider-Man|1',
  ]);
  // The loose files keep forming the parent's series, and only they do.
  assert.deepEqual(await booksOf('comics'), ['comics/Uncommon Stories.pdf']);
  assert.deepEqual(await booksOf('comics/Marvel'), ['comics/Marvel/Dark Reign The List X-Men (2009).cbz']);
  assert.equal((await books()).length, 7, 'every file is a book exactly once');
  // And LOG_LEVEL=debug says what it did, which is what the reporter looked for and did not find.
  assert.ok(lines.some((l) => l.includes('"comics/Marvel" is a series of its own inside the series "comics"')), lines.join('\n'));
});

test('a series with volume and chapter folders of images is still one series', { skip }, async () => {
  // Today's rule, kept: a folder of loose images is a CHAPTER of the folder it is in, never a series, and is not
  // looked into -- whether or not the series also has archives beside it. A chapter folder that also holds an
  // `extras/` folder of images is not a loose-image chapter (isImageChapterDir), and under a series it is part of
  // that series, not a series named "Chapter 3" (subSeries, rule 4).
  // Reintroduce by dropping the isPageFolder branch in findSeriesDirs: a series 'Aqua/Berserk/Chapter 3' appears.
  await cbz('Aqua/Berserk', 'Volume 00.cbz');
  await img('Aqua/Berserk/Volume 01', '001.jpg');
  await img('Aqua/Berserk/Volume 01', '002.jpg');
  await img('Aqua/Berserk/Volume 02', '001.jpg');
  await img('Aqua/Berserk/Volume 02/extras', '001.jpg'); // makes Volume 02 not a loose-image chapter
  await img('Aqua/Berserk/Volume 02/extras', '002.jpg');
  await img('Aqua/Berserk', 'cover.jpg');
  await img('Aqua/Berserk/artwork', 'banner.jpg');
  await img('Aqua/Berserk/artwork', 'cover.jpg');

  await persistScan();
  const rows = await series();
  assert.deepEqual(rows.map((r) => r.folder), ['Aqua/Berserk'], 'a volume, art or chapter folder became a series');
  assert.deepEqual(await booksOf('Aqua/Berserk'), ['Aqua/Berserk/Volume 00.cbz', 'Aqua/Berserk/Volume 01']);
});

test('volume folders of archives under a folder with no chapters of its own are series, as they always were', { skip }, async () => {
  // Pinned so the rule above is not mistaken for more than it is: `Series/Vol 01/ch1.cbz` with nothing loose in
  // `Series` was a series per volume before #510 and still is -- nothing about that layout changed.
  // Reintroduce by folding archive subfolders into a parent: 'Aqua/Claymore' appears with two books.
  await cbz('Aqua/Claymore/Vol 01', 'ch1.cbz');
  await cbz('Aqua/Claymore/Vol 02', 'ch2.cbz');
  await persistScan();
  assert.deepEqual((await series()).map((r) => `${r.folder}|${r.source}`), ['Aqua/Claymore/Vol 01|Claymore', 'Aqua/Claymore/Vol 02|Claymore']);
});

test('a rescan of a library indexed before #510 keeps every existing row exactly as it was', { skip }, async () => {
  // "Before": the subtree the old walk could not see is hidden (a dot folder, SKIP_DIR), which is exactly what the
  // old walk did to it. Then it becomes visible, as the new walk sees it, and two more scans run.
  // Reintroduce by letting a mixed folder fold its sub-series' chapters into its own list (or re-path it, e.g.
  // push the parent only when it has no sub-series): the parent's rows differ after the second scan. Dropping the
  // subSeries walk fails it too, at the new series that should appear.
  await pdf('comics', 'Uncommon Stories.pdf');
  await cbz('comics', 'Another One.cbz');
  await cbz('comics/.Marvel/Spider-Man', 'Spider-Man 001.cbz');
  await cbz('comics/.Marvel/Spider-Man', 'Spider-Man 002.cbz');
  await cbz('Aqua/One Piece', 'Chapter 1.cbz');
  await persistScan();
  const seriesBefore = await series();
  const booksBefore = await books();
  assert.deepEqual(seriesBefore.map((r) => r.folder), ['Aqua/One Piece', 'comics']);

  await rename(join(ROOT, 'comics/.Marvel'), join(ROOT, 'comics/Marvel'));
  await persistScan();
  const seriesAfter = await series();
  const booksAfter = await books();
  // Every row that was there is there, field for field: id, folder, title, source, count, library.
  for (const was of seriesBefore) assert.deepEqual(seriesAfter.find((r) => r.id === was.id), was, `series ${was.folder} changed`);
  for (const was of booksBefore) assert.deepEqual(booksAfter.find((b) => b.id === was.id), was, `book ${was.file} changed`);
  // And the one it used to miss is new, beside them.
  assert.deepEqual(seriesAfter.map((r) => r.folder), ['Aqua/One Piece', 'comics', 'comics/Marvel/Spider-Man']);
  assert.equal(booksAfter.length, booksBefore.length + 2);

  // A third pass changes nothing at all.
  await persistScan();
  assert.deepEqual(await series(), seriesAfter);
  assert.deepEqual(await books(), booksAfter);
});
