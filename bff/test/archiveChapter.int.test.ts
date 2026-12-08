// A chapter a source hands over as ONE finished archive (SourceAdapter.archive).
//
// PandaChaika publishes every gallery only as a zip, and the extension it was read with unzipped it client-side,
// so those "pages" never existed as URLs. The downloader stores that zip instead: the site's own api.json is kept,
// a spec ComicInfo.xml (PageCount, not the <Pages> number Suwayomi writes) is added over it, and the file lands by
// the same rules as a page-built chapter -- so a library made by the pack holds the file the extension left behind.
//
// It is also the one archive this server takes from the internet and stores, so the second half of this file is the
// archive a hostile or broken site serves: written byte by byte (rawZip), because no well-behaved writer -- adm-zip
// included -- will write a `../` name or a symlink entry. Each is refused as a failed CHAPTER: no file, no download
// left behind, and the source left alone (lib/sourceArchive.ts).
//
// Skipped automatically unless TEST_DATABASE_URL is set.
import test, { before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { crc32, deflateRawSync } from 'node:zlib';
import AdmZip from 'adm-zip';
import { MAX_ARCHIVE_BYTES, MAX_ARCHIVE_ENTRIES, MAX_PAGE_BYTES } from '../src/lib/archiveCaps';

const DSN = process.env.TEST_DATABASE_URL;
let ROOT = '';
if (DSN) {
  ROOT = mkdtempSync(join(tmpdir(), 'yomi-archive-'));
  process.env.DATABASE_URL = DSN;
  process.env.DL_ROOT = ROOT;
  process.env.DOWNLOAD_MIN_GAP_MS = '0';
  process.env.DOWNLOAD_PAGE_GAP_MS = '0';
  process.env.MIN_FREE_GB = '0';
  process.env.CONFIG_DIR = process.env.CONFIG_DIR || '/tmp/uchiyomi-test-config';
}
const skip = DSN ? false : 'set TEST_DATABASE_URL to run';

const SRC = 'archive-src';
const ZIP_URL = 'https://archive.example.invalid/1.zip';
const API_URL = 'https://archive.example.invalid/api.json';
const PIXEL = Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), Buffer.alloc(400, 7)]);
const API = JSON.stringify({ gallery: 7, title: 'Secret', filecount: 2, filesize: 900 });
let q: any, downloadChapter: any;
/** What the site's own zip holds; api.json is a sidecar here, the case the downloader must fill in. */
const siteZip = () => {
  const z = new AdmZip();
  z.addFile('001.png', PIXEL);
  z.addFile('002.png', PIXEL);
  return z.toBuffer();
};

const chapter = { sourceId: '7', number: 1, title: 'Secret', pages: 2 };
const meta = { series: 'Secret', url: 'https://archive.example.invalid/archive/7/', genres: ['doujinshi'] };

before(async () => {
  if (!DSN) return;
  const { migrate } = await import('../src/lib/migrate');
  ({ q } = (await import('../src/lib/db')) as any);
  const { registerAdapter } = await import('../src/lib/sources/loader');
  ({ downloadChapter } = (await import('../src/lib/downloader')) as any);
  await migrate();
  registerAdapter({
    id: SRC, name: 'Archive Source',
    search: async () => [], getSeries: async () => null, listChapters: async () => [],
    getPageUrls: async () => { throw new Error('archive source has no page list'); },
    archive: async (id: string) => id === '7' ? { url: ZIP_URL, files: [{ name: 'api.json', url: API_URL }] } : null,
  });
  registerAdapter({
    id: HOSTILE, name: 'Hostile Source',
    search: async () => [], getSeries: async () => null, listChapters: async () => [],
    getPageUrls: async () => { throw new Error('archive source has no page list'); },
    archive: async (id: string) => plan[id] ?? null,
  });
});

beforeEach(() => {
  globalThis.fetch = (async (u: any) => {
    const url = String(u);
    if (url === ZIP_URL) return new Response(siteZip(), { status: 200, headers: { 'content-type': 'application/vnd.comicbook+zip' } });
    if (url === API_URL) return new Response(API, { status: 200, headers: { 'content-type': 'application/json' } });
    return new Response('nope', { status: 404 });
  }) as typeof fetch;
});

after(() => { if (ROOT) rmSync(ROOT, { recursive: true, force: true }); });

test('an archive chapter is stored whole, with api.json kept and a spec ComicInfo', { skip }, async () => {
  const r = await downloadChapter({ sourceId: SRC, seriesFolder: 'Archive Source/Secret', chapter, meta });
  assert.equal(r.pages, 2);
  const zip = new AdmZip(await readFile(join(ROOT, 'Archive Source/Secret/Chapter 1.cbz')));
  const names = zip.getEntries().map((e) => e.entryName).sort();
  assert.deepEqual(names, ['001.png', '002.png', 'ComicInfo.xml', 'api.json']);
  assert.equal(zip.readAsText('api.json'), API, "the site's own api.json is kept byte for byte");
  const xml = zip.readAsText('ComicInfo.xml');
  assert.match(xml, /<PageCount>2<\/PageCount>/, 'the spec count, not a bare <Pages>');
  assert.doesNotMatch(xml, /<Pages>/);
  assert.match(xml, /<Series>Secret<\/Series>/);
  assert.match(xml, /<Web>https:\/\/archive\.example\.invalid\/archive\/7\/<\/Web>/);
});

test('a second call sees the file and downloads nothing', { skip }, async () => {
  let asked = 0;
  globalThis.fetch = (async (u: any) => {
    asked++;
    return new Response(String(u) === API_URL ? API : siteZip(), { status: 200 });
  }) as typeof fetch;
  assert.equal(await downloadChapter({ sourceId: SRC, seriesFolder: 'Archive Source/Secret', chapter, meta }), null);
  assert.equal(asked, 0);
});

test('an archive the site refuses names the refusal, so the run stops', { skip }, async () => {
  globalThis.fetch = (async () => new Response('no', { status: 403 })) as typeof fetch;
  await assert.rejects(
    () => downloadChapter({ sourceId: SRC, seriesFolder: 'Archive Source/Refused', chapter, meta }),
    (e: any) => e.blockStatus === 'blocked',
  );
  const row = (await q(`SELECT status FROM source_health WHERE source_id = $1`, [SRC]))[0];
  assert.equal(row?.status, 'blocked');
});

test('archive() returning null leaves the page path alone', { skip }, async () => {
  globalThis.fetch = (async () => new Response(PIXEL, { status: 200, headers: { 'content-type': 'image/png' } })) as typeof fetch;
  const { registerAdapter } = await import('../src/lib/sources/loader');
  registerAdapter({
    id: 'mixed-src', name: 'Mixed Source',
    search: async () => [], getSeries: async () => null, listChapters: async () => [],
    getPageUrls: async () => ['https://archive.example.invalid/p1.png'],
    archive: async () => null,
  });
  const r = await downloadChapter({ sourceId: 'mixed-src', seriesFolder: 'Mixed Source/Thing', chapter: { sourceId: 'x', number: 1, pages: 1 }, meta });
  assert.equal(r.pages, 1);
});

// ── the archive a hostile or broken site serves ─────────────────────────────────────────────────────────────────

const HOSTILE = 'archive-hostile';
/** What the hostile source's archive() answers, by chapter id. */
const plan: Record<string, { url: string; files?: { name: string; url: string }[] }> = {};

interface RawEntry {
  name: string;
  data?: Buffer;
  /** The Unix mode, file type included: 0o120777 is a symlink. Default a regular file. */
  mode?: number;
  /** Already deflated, with the size and CRC of what it inflates to: a small file that claims a large one. */
  deflated?: { data: Buffer; size: number; crc: number };
}

/** A zip written byte by byte: local headers, the central directory, its end record. Stored unless `deflated`. */
function rawZip(entries: RawEntry[]): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const e of entries) {
    const name = Buffer.from(e.name, 'utf8');
    const body = e.deflated ? e.deflated.data : (e.data ?? Buffer.alloc(0));
    const size = e.deflated ? e.deflated.size : body.length;
    const crc = e.deflated ? e.deflated.crc : crc32(body);
    const method = e.deflated ? 8 : 0;
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);              // version needed
    local.writeUInt16LE(0x0800, 6);          // UTF-8 names
    local.writeUInt16LE(method, 8);
    local.writeUInt16LE(0x21, 12);           // 1980-01-01
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(body.length, 18);
    local.writeUInt32LE(size, 22);
    local.writeUInt16LE(name.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE((3 << 8) | 20, 4); // made by Unix: the high half of the attributes is a mode
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt16LE(0x21, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(body.length, 20);
    central.writeUInt32LE(size, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(((e.mode ?? 0o100644) << 16) >>> 0, 38);
    central.writeUInt32LE(offset, 42);
    locals.push(local, name, body);
    centrals.push(central, name);
    offset += local.length + name.length + body.length;
  }
  const dir = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(dir.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, dir, end]);
}

/**
 * Chapter `id` of the hostile source, its archive served as `body` and every `extra` URL as given. Each id is its own
 * series folder, so no test finds another's file already there.
 */
function fetchHostile(id: string, body: Buffer | (() => Response), files?: { name: string; url: string }[], extra: Record<string, string | (() => Response)> = {}) {
  const url = `https://archive.example.invalid/h/${encodeURIComponent(id)}.zip`;
  plan[id] = { url, ...(files ? { files } : {}) };
  globalThis.fetch = (async (u: any) => {
    const at = String(u);
    if (at === url) return typeof body === 'function' ? body() : new Response(body, { status: 200 });
    if (at in extra) { const x = extra[at]; return typeof x === 'function' ? x() : new Response(x, { status: 200 }); }
    return new Response('nope', { status: 404 });
  }) as typeof fetch;
  return downloadChapter({ sourceId: HOSTILE, seriesFolder: `Hostile/${id}`, chapter: { sourceId: id, number: 1, pages: 2 }, meta });
}
const stored = (id: string) => join(ROOT, 'Hostile', id, 'Chapter 1.cbz');
/** Every half-written file under the library root: a refused archive's download must not outlive the refusal. */
function leftovers(dir = ROOT): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? leftovers(join(dir, e.name)) : /\.tmp\./.test(e.name) ? [join(dir, e.name)] : []);
}
const hostileHealth = async () => (await q(`SELECT status FROM source_health WHERE source_id = $1`, [HOSTILE]))[0]?.status ?? null;
/** A chapter failure as the ledger files one: `error`, its own tries -- no blockStatus to end the run, no shortfall. */
const chapterFailure = (re: RegExp) => (e: any) => {
  assert.match(String(e?.message), re);
  assert.equal(e.blockStatus, undefined, 'blockStatus ends the whole run and is for the source refusing');
  assert.equal(e.pages, undefined, 'not a shortfall either');
  return true;
};

test('an archive entry that is not a plain relative file is refused, and nothing is stored', { skip }, async () => {
  // Reintroduce by storing the archive as the site sent it (the first version kept every entry): each of these lands
  // in the library -- a `../` path or a symlink that any reader extracting the CBZ follows out of its folder.
  const page = { name: '001.png', data: PIXEL };
  const cases: Record<string, RawEntry[]> = {
    traversal: [page, { name: '../escape.png', data: PIXEL }],
    'deep traversal': [page, { name: 'pages/../../escape.png', data: PIXEL }],
    absolute: [page, { name: '/etc/escape.png', data: PIXEL }],
    'drive letter': [page, { name: 'C:/escape.png', data: PIXEL }],
    backslash: [page, { name: 'pages\\..\\escape.png', data: PIXEL }],
    'dot segment': [page, { name: 'pages/./002.png', data: PIXEL }],
    'empty segment': [page, { name: 'pages//002.png', data: PIXEL }],
    'control character': [page, { name: '002\u0000.png', data: PIXEL }],
    symlink: [page, { name: '002.png', data: Buffer.from('/etc/passwd'), mode: 0o120777 }],
    fifo: [page, { name: '002.png', mode: 0o010644 }],
    'the same name twice': [page, page],
  };
  for (const [id, entries] of Object.entries(cases)) {
    await assert.rejects(() => fetchHostile(id, rawZip(entries)), chapterFailure(/archive/), id);
    assert.equal(existsSync(stored(id)), false, `${id}: nothing stored`);
  }
  assert.deepEqual(leftovers(), [], 'no download left behind');
  assert.notEqual(await hostileHealth(), 'down', 'a bad archive is the chapter\'s failure, not the source\'s');
});

test('an archive past the entry cap is refused before any entry is read', { skip }, async () => {
  // Reintroduce by dropping the count: the 2001 entries are copied, and a crafted central directory of millions of
  // empty entries becomes millions of objects before anything else is checked.
  const many = Array.from({ length: MAX_ARCHIVE_ENTRIES + 1 }, (_, i) => ({ name: `${String(i).padStart(5, '0')}.png`, data: Buffer.from([i & 0xff]) }));
  await assert.rejects(() => fetchHostile('many', rawZip(many)), chapterFailure(/entries/));
  assert.equal(existsSync(stored('many')), false);
  assert.deepEqual(leftovers(), []);
});

test('a gallery that inflates past 128 MiB is refused, however small the download', { skip }, async () => {
  // A few hundred KB on the wire and 129 MiB inflated: each entry under the page cap, the sum over MAX_ARCHIVE_BYTES,
  // which is what bounds the memory a rebuild holds (lib/archiveCaps.ts). Reintroduce the 512 MB cap, or drop the
  // total: the gallery is stored, and rebuilding it held about three times its size.
  const zeros = Buffer.alloc(43 * 1024 * 1024);
  const entry = { data: deflateRawSync(zeros), size: zeros.length, crc: crc32(zeros) };
  assert.ok(entry.size <= MAX_PAGE_BYTES, 'premise: every entry alone is a legal page');
  const bomb = rawZip(Array.from({ length: 3 }, (_, i) => ({ name: `${i}.png`, deflated: entry })));
  assert.ok(bomb.length < 1024 * 1024, 'premise: the download itself is small');
  await assert.rejects(() => fetchHostile('bomb', bomb), chapterFailure(/128 MiB uncompressed/));
  assert.equal(existsSync(stored('bomb')), false);
  assert.deepEqual(leftovers(), []);
});

test('a download past the byte cap is stopped as it streams, and its file removed', { skip }, async () => {
  // No Content-Length, so only the count can stop it. Reintroduce by buffering the body (readCapped): the whole
  // download is held in memory first; by dropping the cap, all of it is read and written to disk.
  const chunk = Buffer.alloc(1024 * 1024, 1);
  let sent = 0;
  const endless = () => new Response(new ReadableStream({
    pull(c) { sent += chunk.length; c.enqueue(new Uint8Array(chunk)); if (sent > MAX_ARCHIVE_BYTES + 64 * chunk.length) c.close(); },
  }), { status: 200 });
  await assert.rejects(() => fetchHostile('endless', endless), chapterFailure(/MiB/));
  assert.ok(sent <= MAX_ARCHIVE_BYTES + 8 * chunk.length, `stopped near the cap, not after ${sent} bytes`);
  assert.equal(existsSync(stored('endless')), false);
  assert.deepEqual(leftovers(), []);
});

test('an empty archive, or one that is not a zip, fails the chapter and leaves the source alone', { skip }, async () => {
  // Reintroduce `reportFail(input.sourceId, 'down', ...)` for "archive holds no pages": one empty gallery puts the
  // whole source into a cooldown, and every run that meets it stops.
  const untouched = async () => {
    const status = await hostileHealth();
    assert.ok(status === null || status === 'ok', `the source is ${status}`);
  };
  await assert.rejects(() => fetchHostile('empty', rawZip([{ name: 'readme.txt', data: Buffer.from('no pages here') }])),
    chapterFailure(/archive holds no pages/));
  await untouched();
  await assert.rejects(() => fetchHostile('nothing', rawZip([])), chapterFailure(/archive holds no pages/));
  await assert.rejects(() => fetchHostile('html', Buffer.from('<html>please log in</html>')), chapterFailure(/archive/));
  await untouched();
  assert.deepEqual(leftovers(), []);
});

test('a normal archive keeps every page under its own name, with one ComicInfo: ours', { skip }, async () => {
  // Every page the site sent, nested or not, under its own name and with its own bytes. The site's ComicInfo goes,
  // whatever its case (the scan reads any of them), and so does a partial manifest it carried, which would have the
  // library fill "holes" in a chapter that arrived whole. Reintroduce by copying every entry: two ComicInfo files and a
  // manifest land in the chapter.
  const site = rawZip([
    { name: '001.png', data: PIXEL },
    { name: 'extra/', mode: 0o040755 },
    { name: 'extra/002.png', data: PIXEL },
    { name: '頁3.png', data: PIXEL },
    { name: 'comicinfo.xml', data: Buffer.from('<ComicInfo><Series>Theirs</Series></ComicInfo>') },
    { name: 'uchiyomi-partial.json', data: Buffer.from('{"missing":[0]}') },
    { name: 'notes.txt', data: Buffer.from('hello') },
  ]);
  const r = await fetchHostile('normal', site, [{ name: 'api.json', url: API_URL }], { [API_URL]: API });
  assert.equal(r.pages, 3);
  const zip = new AdmZip(await readFile(stored('normal')));
  assert.deepEqual(zip.getEntries().map((e) => e.entryName).sort(),
    ['001.png', 'ComicInfo.xml', 'api.json', 'extra/002.png', 'notes.txt', '頁3.png']);
  assert.ok(zip.readFile('頁3.png')!.equals(PIXEL), 'page bytes are kept as they were');
  assert.equal(zip.readAsText('notes.txt'), 'hello');
  assert.equal(zip.readAsText('api.json'), API);
  assert.equal(zip.getEntry('001.png')!.header.method, 0, 'a page is stored, not deflated a second time');
  const xml = zip.readAsText('ComicInfo.xml');
  assert.match(xml, /<PageCount>3<\/PageCount>/);
  assert.match(xml, /<Series>Secret<\/Series>/);
  assert.deepEqual(leftovers(), []);
});

test('a pack\'s sidecar is added only under a plain file name, and one that will not come costs nothing', { skip }, async () => {
  // The name goes into the CBZ as a path. Reintroduce by adding `f.name` as the pack gave it: '../escape.json' and
  // 'a/b.json' land in the file, and '004.png' is counted as a page. A sidecar whose request fails is skipped as a
  // 404 is -- the archive is already in hand -- where the first version lost the chapter to it.
  const site = rawZip([{ name: '001.png', data: PIXEL }, { name: '002.png', data: PIXEL }, { name: 'notes.txt', data: Buffer.from('hello') }]);
  const sidecar = (name: string) => ({ name, url: `https://archive.example.invalid/side/${encodeURIComponent(name)}` });
  const names = ['api.json', '../escape.json', 'a/b.json', '.hidden', 'ComicInfo.xml', '004.png', 'notes.txt', 'uchiyomi-partial.json', 'gone.json'];
  const extra: Record<string, string | (() => Response)> = Object.fromEntries(names.map((n) => [sidecar(n).url, `sidecar ${n}`]));
  extra[sidecar('gone.json').url] = () => { throw new TypeError('fetch failed'); };
  const r = await fetchHostile('sidecars', site, names.map(sidecar), extra);
  assert.equal(r.pages, 2);
  const zip = new AdmZip(await readFile(stored('sidecars')));
  assert.deepEqual(zip.getEntries().map((e) => e.entryName).sort(), ['001.png', '002.png', 'ComicInfo.xml', 'api.json', 'notes.txt']);
  assert.equal(zip.readAsText('api.json'), 'sidecar api.json');
  assert.equal(zip.readAsText('notes.txt'), 'hello', "the archive's own file wins over a sidecar of the same name");
  assert.match(zip.readAsText('ComicInfo.xml'), /<PageCount>2<\/PageCount>/);
  assert.deepEqual(leftovers(), []);
});
