// Owned library scanner: reads the CBZ folder Suwayomi writes (replacing Komga's library role).
// Layout: <root>/<source>/<series title>/<chapter>.cbz ; each cbz carries ComicInfo.xml + page images.
import { readdir, stat, lstat, readFile, realpath } from 'fs/promises';
import type { Stats } from 'fs';
import { join } from 'path';
import sharp from 'sharp';
import { q, one, tx } from './db';
import { privateScopeForFolder } from './contentScope';
import { newSeriesId, newBookId } from './ids';
import { env, logLevel } from '../env';
import { localArtFilename, refreshLocalSeriesArt } from './localSeriesArt';
import { fingerprintChapter } from './fingerprint';
import { findRematch, applyRematch, logRematch, MIN_BOOKS } from './rematch';
import { ownFileTitle } from './chapterFile';
import { naturalCmp, pageCmp, chapterName, numberByRule, NAME_RULE } from './naming';
import { parseComicInfoAgeRating } from './ageRating';
import { directionFromComicInfo } from './directionSignals';
import { typeFromGenres, SERIES_TYPE_FROM } from './seriesTypeSignals';
import { reconcileListingProgress } from './listingProgress';
import { holdsRaw, isRange } from './chapterRanges';
import { cleanGenres } from './genres';
import { setAsideByRoot, stillSetAside, type SetAsideFile } from './setAside';

// node-stream-zip reads the central directory only (cheap) and can stream a single entry.
// eslint-disable-next-line @typescript-eslint/no-var-requires
const StreamZip = require('node-stream-zip');
// node-unrar-js: pure-wasm RAR reader (no native build) for .cbr comic archives.
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { createExtractorFromData } = require('node-unrar-js');
import { MAX_META_BYTES, EntryTooLarge, zipEntryCapped, regularFiles, readRegularFile, rarEntryAllowed } from './archiveCaps';
// PDF and image-EPUB chapters. Both live in their own modules: EPUB is a zip and reuses this file's zip
// reader, needing only its own page ORDER, while PDF is genuinely different and reads nothing from here.
import { pdfPages, pdfPageBytes, pdfPageCount, pdfPageDims, pdfPageIndex, pdfPageName } from './readers/pdf';
import { epubPages } from './readers/epub';

export const LIBRARY_ROOT = process.env.LIBRARY_ROOT || '/library';
const IMG = /\.(jpe?g|png|webp|gif|avif)$/i;

/** An archive's image entries in page order (lib/naming.ts pageCmp), the order page cleanup numbers them by. */
export function zipPageNames(entries: Record<string, { isDirectory: boolean }>): string[] {
  return Object.keys(entries).filter((name) => !entries[name].isDirectory && IMG.test(name)).sort(pageCmp);
}

export interface ScanBook {
  id: string;
  seriesId: string;
  file: string; // path relative to LIBRARY_ROOT
  number: number;
  title: string;
  pages: number;
}
export interface ScanSeries {
  id: string;
  source: string;
  title: string;
  summary: string | null;
  author: string | null;
  status: string | null;
  genres: string[];
  web: string | null;
  folder: string; // relative
  books: ScanBook[];
}

/**
 * The C0 control characters XML 1.0 forbids (everything below 0x20 but tab, newline and return).
 *
 * ⚠️ NUL is the one that matters: Postgres refuses it in any text value, so a ComicInfo field carrying one
 * made the scan's INSERT throw -- and before the scan isolated its folders (#109) that one throw ended the
 * whole pass, silently, leaving every folder after it unindexed. A source whose description held a `\u0000`
 * was enough, because the downloader copied it into the file (`comicInfo` in downloader.ts strips them too).
 */
// eslint-disable-next-line no-control-regex
export const XML_FORBIDDEN = /[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g;

function field(xml: string, tag: string): string | null {
  // allow an optional XML namespace prefix, e.g. <ty:PublishingStatusTachiyomi>
  const m = xml.match(new RegExp(`<(?:\\w+:)?${tag}\\b[^>]*>([\\s\\S]*?)</(?:\\w+:)?${tag}>`, 'i'));
  return m ? m[1].replace(/<!\[CDATA\[|\]\]>/g, '').replace(XML_FORBIDDEN, '').trim() : null;
}
// Some source pages leak an inline <style>/<script> block into the summary. Detect CSS/JS so a garbage
// ComicInfo can never become a series description (a lone stray brace in real prose is fine).
export function looksLikeCss(s: string): boolean {
  return s.length > 2500 || /<\/?(?:style|script)\b|\.[a-z][\w-]*\s*[{,]|@import|gtag\(|wp-manga|woocommerce|settings-page|datalayer|sourceurl/i.test(s);
}
function cleanSummary(s: string | null): string | null {
  return s && !looksLikeCss(s) ? s : null;
}
function cleanStatus(s: string | null): string | null {
  return s && !looksLikeCss(s) && s.length < 60 ? s : null; // a real status is one short word
}
// numberByRule / naturalCmp live in ./naming (dependency-free so they're unit-testable)

// A "chapter" can be a CBZ (zip), a CBR (rar), or a loose folder of images. These helpers read all three so
// the scanner + page server are format-agnostic. (The downloader still WRITES CBZ; this is read-side only.)
type ChapterKind = 'zip' | 'rar' | 'dir' | 'pdf' | 'epub';
function chapterKind(path: string): ChapterKind {
  if (/\.(cbz|zip)$/i.test(path)) return 'zip';
  if (/\.(cbr|rar)$/i.test(path)) return 'rar';
  if (/\.pdf$/i.test(path)) return 'pdf';
  // An EPUB is a zip, but its pages come in spine order rather than filename order, so it is its own kind.
  if (/\.epub$/i.test(path)) return 'epub';
  return 'dir';
}

/** Whether a chapter's pages are in name order (lib/naming.ts pageCmp): archives and folders; a PDF or EPUB has its own. */
export function pagesInNameOrder(path: string): boolean {
  const k = chapterKind(path);
  return k === 'zip' || k === 'rar' || k === 'dir';
}

const ARCHIVE = /\.(cbz|cbr|zip|rar|pdf|epub)$/i;

/**
 * The filesystem calls the scan makes, as a parameter.
 *
 * The failures #109 turned on happen on Unraid's user shares, network mounts and FUSE layers, and cannot be
 * made on a test machine's own disk: two different folders reporting one disk id, a listing that fails because
 * one entry in it cannot be checked. The tests hand in a filesystem that does exactly that.
 */
export interface WalkFs {
  /** Exact ids: `{ bigint: true }`. A JavaScript number rounds an id above 2^53 onto its neighbours. */
  stat(p: string): Promise<{ dev: bigint | number; ino: bigint | number }>;
  readdirTyped(p: string): Promise<Array<{ name: string; isFile(): boolean; isDirectory(): boolean; isSymbolicLink(): boolean }>>;
  readdirNames(p: string): Promise<string[]>;
  lstat(p: string): Promise<{ isFile(): boolean; isDirectory(): boolean; isSymbolicLink(): boolean }>;
}
export const nodeFs: WalkFs = {
  stat: (p) => stat(p, { bigint: true }),
  readdirTyped: (p) => readdir(p, { withFileTypes: true }),
  readdirNames: (p) => readdir(p),
  lstat: (p) => lstat(p),
};

export type EntryKind = 'file' | 'dir' | 'link' | 'other';
export interface Listing {
  entries: Array<{ name: string; kind: EntryKind }>;
  /** The folder itself could not be read (an errno code), so it lists nothing. */
  error?: string;
  /** Listed, but the entry could not be checked, so nobody can say whether it is a chapter or a series. */
  unchecked?: string[];
}
const kindOf = (e: { isFile(): boolean; isDirectory(): boolean; isSymbolicLink(): boolean }): EntryKind =>
  e.isFile() ? 'file' : e.isDirectory() ? 'dir' : e.isSymbolicLink() ? 'link' : 'other';
export const errCode = (e: unknown): string =>
  (e as NodeJS.ErrnoException)?.code || String((e as Error)?.message || e).slice(0, 160);

/**
 * One folder's entries, and never all-or-nothing (#109).
 *
 * ⚠️ `readdir(..., { withFileTypes: true })` is all-or-nothing on a filesystem that does not report entry types
 * (many FUSE and network mounts): Node then `lstat`s every entry itself, and the FIRST one that fails rejects
 * the whole listing -- a name that is not valid UTF-8 (Node can never open it), a file renamed away mid-scan.
 * Every caller caught that as "empty", so one bad entry hid every series in its folder, on every scan, and
 * nothing said so. Here a failed typed listing falls back to the names and checks each entry on its own: one
 * bad entry costs itself, and is named. An entry that vanished (ENOENT, with a readable name) was a temporary
 * file being renamed into place, and is not a finding.
 * Reintroduce by returning `[]` from the catch: "a listing that fails on one entry still lists the rest" in
 * scanWalk.test.ts finds the series missing.
 */
export async function listDir(abs: string, fsx: WalkFs = nodeFs): Promise<Listing> {
  try {
    return { entries: (await fsx.readdirTyped(abs)).map((e) => ({ name: e.name, kind: kindOf(e) })) };
  } catch {
    // fall through: the folder may be unreadable, or one entry may be
  }
  let names: string[];
  try {
    names = await fsx.readdirNames(abs);
  } catch (e) {
    return { entries: [], error: errCode(e) };
  }
  const entries: Listing['entries'] = [];
  const unchecked: string[] = [];
  for (const name of names) {
    try {
      entries.push({ name, kind: kindOf(await fsx.lstat(join(abs, name))) });
    } catch (e) {
      if (errCode(e) === 'ENOENT' && !name.includes('�')) continue;
      unchecked.push(name);
    }
  }
  return unchecked.length ? { entries, unchecked } : { entries };
}

/**
 * Is this subfolder a chapter made of loose images -- as opposed to a SERIES that happens to hold a cover?
 *
 * ⚠️ "CONTAINS AN IMAGE" IS NOT ENOUGH, AND THAT ONE TEST EMPTIED WHOLE LIBRARIES. Tranga, Komga, Kavita and
 * Mihon's local source all write a `cover.jpg` (or a thumbnail named after the series) INTO each series
 * folder, next to its chapters. Judged by "has an image", every one of those series folders reads as a
 * chapter of its parent -- so the library root looked like a series with 38 chapters, `findSeriesDirs`
 * declined to descend into it, and a scan of 5,536 chapters reported `{series: 0}` in four seconds with no
 * error anywhere. Reported with the diagnosis in #34 by @ThomasRunting.
 *
 * A folder that holds archives, or holds image-bearing subfolders, is a series: its chapters are INSIDE it.
 * Only a folder whose images are the whole of its contents is itself a chapter. The one layout this changes
 * is a chapter folder with a nested image subfolder (`Ch 1/extras/`), which now reads as a tiny series with
 * one chapter instead of a chapter that silently ignores its extras -- a rarer shape, and the new reading
 * at least shows everything.
 * Reintroduce by going back to `.some((n) => IMG.test(n))`: the Tranga fixture in scanLayouts.int.test.ts
 * scans to zero series again.
 */
async function isImageChapterDir(abs: string, fsx: WalkFs = nodeFs): Promise<boolean> {
  const { entries } = await listDir(abs, fsx);
  let images = 0;
  for (const e of entries) {
    if (e.kind === 'file') {
      if (ARCHIVE.test(e.name)) return false;
      if (IMG.test(e.name)) images++;
    } else if (e.kind === 'dir' && !SKIP_DIR.test(e.name)) {
      const inner = await fsx.readdirNames(join(abs, e.name)).catch(() => [] as string[]);
      if (inner.some((n) => IMG.test(n) || ARCHIVE.test(n))) return false;
    }
  }
  return images > 0;
}

/** Chapter entries in a series folder: cbz/cbr/zip/rar/pdf files, image EPUBs, + subfolders of images. */
export async function listChapters(folderAbs: string, opts: {
  fsx?: WalkFs;
  /** The folder's listing, when the caller has already read it. */
  listing?: Listing;
} = {}): Promise<string[]> {
  const fsx = opts.fsx ?? nodeFs;
  const out: string[] = [];
  for (const e of (opts.listing ?? await listDir(folderAbs, fsx)).entries) {
    if (e.kind === 'file' && /\.(cbz|cbr|zip|rar|pdf)$/i.test(e.name)) out.push(e.name);
    // An EPUB counts only if it actually holds pages. A reflowable novel has none, so it is skipped here
    // rather than becoming a chapter that opens to nothing -- which is what "skips ebooks" really meant.
    // (A damaged one reads as none too: epubPages catches its own errors.)
    else if (e.kind === 'file' && /\.epub$/i.test(e.name)) {
      if ((await epubPages(join(folderAbs, e.name))).length) out.push(e.name);
    }
    else if (e.kind === 'dir' && !SKIP_DIR.test(e.name)) {
      if (await isArtworkDir(folderAbs, e.name, fsx)) continue;
      if (await isImageChapterDir(join(folderAbs, e.name), fsx)) out.push(e.name);
    }
  }
  return out.sort(naturalCmp);
}

/** A series' own `artwork/` folder (cover and banner only, lib/localSeriesArt.ts): neither a chapter nor a series. */
async function isArtworkDir(folderAbs: string, name: string, fsx: WalkFs): Promise<boolean> {
  if (name.toLowerCase() !== 'artwork') return false;
  const names = await fsx.readdirNames(join(folderAbs, name)).catch(() => [] as string[]);
  return names.length > 0 && names.every(n => n.startsWith('.') || localArtFilename(n));
}

// ---- RAR (.cbr) via node-unrar-js (wasm; reads a whole archive from memory) ----
async function rarExtractor(path: string): Promise<any> {
  const buf = await readFile(path);
  const data = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
  return createExtractorFromData({ data });
}
async function rarHeaders(ex: any): Promise<any[]> {
  return [...ex.getFileList().fileHeaders].filter((h: any) => !h.flags?.directory);
}
async function rarExtract(ex: any, name: string, cap?: number): Promise<Buffer> {
  // Judged on the header before anything is extracted: node-unrar-js has no streaming read, it hands back the whole
  // entry, so the declared unpacked size is the only place a bomb can be refused (lib/archiveCaps.ts).
  if (!rarEntryAllowed((await rarHeaders(ex)).find((h: any) => h.name === name), cap)) throw new EntryTooLarge(name);
  const files = [...ex.extract({ files: [name] }).files];
  const f = files.find((x: any) => x.fileHeader?.name === name) || files[0];
  if (!f?.extraction) throw new Error('rar entry not found');
  return Buffer.from(f.extraction);
}

/**
 * How the scan reads a series' ComicInfo, as a number: part of every lib_series.info_read (infoReadOf). Raise it when
 * that changes -- a field read differently, a cleaning step like v0.55.5's cleanGenres -- and every folder's first
 * archive is read again on the next scan, as a data migration would have to otherwise.
 */
const COMICINFO_READ = 1;

/**
 * What a scan stores of the file it read a series' ComicInfo from (lib_series.info_read, v0.55.7): JSON, so no file name
 * can make two of them equal. Null for a chapter that is a folder of loose images, read every time: its ComicInfo.xml
 * is a file of its own, which a tagger can rewrite in place without the folder's mtime or size moving.
 */
export function infoReadOf(abs: string, st: { mtimeMs: number; size: number }): string | null {
  if (chapterKind(abs) === 'dir') return null;
  return JSON.stringify([COMICINFO_READ, abs, Math.floor(st.mtimeMs), st.size]);
}

/** How many first archives this process's scans opened for a series' ComicInfo: the tests and the speed measurement. */
let infoReads = 0;
export const comicInfoReads = (): number => infoReads;

/** Open one chapter (CBZ/CBR/folder); return its ComicInfo.xml (if any) + image page count. */
async function readArchive(path: string): Promise<{ xml: string; pages: number }> {
  const k = chapterKind(path);
  // Neither format carries ComicInfo.xml; an EPUB has its own metadata and a PDF has none worth trusting.
  if (k === 'pdf') return { xml: '', pages: await pdfPageCount(path) };
  if (k === 'epub') return { xml: '', pages: (await epubPages(path)).length };
  if (k === 'dir') {
    const names = await regularFiles(path, () => true);
    const xmlName = names.find((n) => /comicinfo\.xml$/i.test(n));
    const xml = xmlName ? await readRegularFile(path, xmlName, MAX_META_BYTES).then((b) => b.toString('utf8')).catch(() => '') : '';
    return { xml, pages: names.filter((n) => IMG.test(n)).length };
  }
  if (k === 'rar') {
    const ex = await rarExtractor(path);
    const headers = await rarHeaders(ex);
    const xmlH = headers.find((h) => /comicinfo\.xml$/i.test(h.name));
    let xml = '';
    if (xmlH) { try { xml = (await rarExtract(ex, xmlH.name, MAX_META_BYTES)).toString('utf8'); } catch {} }
    return { xml, pages: headers.filter((h) => IMG.test(h.name)).length };
  }
  const zip = new StreamZip.async({ file: path });
  try {
    const entries = await zip.entries();
    let pages = 0, xml = '';
    for (const name of Object.keys(entries)) {
      if (entries[name].isDirectory) continue;
      if (IMG.test(name)) pages++;
      // Capped, and a refused one reads as no ComicInfo: the scan goes on with the folder's other facts.
      else if (/comicinfo\.xml$/i.test(name)) xml = await zipEntryCapped(zip, name, MAX_META_BYTES).then((b) => b.toString('utf8')).catch(() => '');
    }
    return { xml, pages };
  } finally {
    await zip.close();
  }
}

/** Sorted image page names inside a chapter (CBZ/CBR/folder) — used by the page server. */
export async function cbzPages(path: string, formatName: string = path): Promise<string[]> {
  const k = chapterKind(formatName);
  if (k === 'pdf') return pdfPages(path);
  if (k === 'epub') return epubPages(path);   // already in spine order; do NOT re-sort
  if (k === 'dir') return regularFiles(path, (n) => IMG.test(n), pageCmp);
  if (k === 'rar') return (await rarHeaders(await rarExtractor(path))).map((h) => h.name).filter((n) => IMG.test(n)).sort(pageCmp);
  const zip = new StreamZip.async({ file: path });
  try {
    const entries = await zip.entries();
    return zipPageNames(entries);
  } finally {
    await zip.close();
  }
}

/** Raw bytes of a single page (CBZ/CBR/folder) — used by the page server. */
export async function cbzEntry(path: string, name: string, formatName: string = path): Promise<Buffer> {
  const k = chapterKind(formatName);
  if (k === 'pdf') return pdfPageBytes(path, pdfPageIndex(name));
  if (k === 'dir') return readRegularFile(path, name);
  if (k === 'rar') return rarExtract(await rarExtractor(path), name);
  const zip = new StreamZip.async({ file: path });
  try {
    return await zipEntryCapped(zip, name);
  } finally {
    await zip.close();
  }
}

/**
 * One page, by index, opening the archive exactly once.
 *
 * Every caller wanted a page AND the page count, and got them by calling cbzPages() then cbzEntry() -- two
 * independent opens of the same file. On the chapter-thumbnail route that is two opens per tile, and a series
 * page fires hundreds of those at a library that mostly lives on a spinning disk.
 *
 * Returns null when the index is out of range, so callers keep their own 404 wording.
 */
export async function cbzPageAt(
  path: string,
  index: number,
): Promise<{ name: string; bytes: Buffer; total: number } | null> {
  const k = chapterKind(path);
  if (k === 'pdf') {
    const total = await pdfPageCount(path);
    if (index < 0 || index >= total) return null;
    return { name: pdfPageName(index), bytes: await pdfPageBytes(path, index), total };
  }
  if (k === 'epub') {
    // Spine order, so this cannot go through the zip branch below and its filename sort.
    const names = await epubPages(path);
    const name = names[index];
    if (!name) return null;
    const zip = new StreamZip.async({ file: path });
    try { return { name, bytes: await zipEntryCapped(zip, name), total: names.length }; }
    finally { await zip.close(); }
  }
  if (k === 'dir') {
    const names = await regularFiles(path, (n) => IMG.test(n), pageCmp);
    const name = names[index];
    return name ? { name, bytes: await readRegularFile(path, name), total: names.length } : null;
  }
  if (k === 'rar') {
    const ex = await rarExtractor(path); // one extractor for both the listing and the read
    const names = (await rarHeaders(ex)).map((h) => h.name).filter((n) => IMG.test(n)).sort(pageCmp);
    const name = names[index];
    return name ? { name, bytes: await rarExtract(ex, name), total: names.length } : null;
  }
  const archive = openZipPages(path);
  try { return await archive.read(index); }
  finally { await archive.close(); }
}

/** A CBZ transfer can share its sorted directory while still inflating only the requested page. */
function openZipPages(path: string) {
  const zip: import('node-stream-zip').StreamZipAsync = new StreamZip.async({ file: path });
  const listing = zip.entries().then(entries => ({ entries, names: zipPageNames(entries) }));
  return {
    // The transfer carries the original images, so use the uncompressed member sizes.
    async pageSizes() {
      const { entries, names } = await listing;
      return names.map(name => entries[name].size);
    },
    async read(index: number) {
      const { names } = await listing;
      const name = names[index];
      return name ? { name, bytes: await zipEntryCapped(zip, name), total: names.length } : null;
    },
    close: (): Promise<void> => zip.close(),
  };
}

export function openChapterPages(path: string) {
  if (chapterKind(path) === 'zip') return openZipPages(path);
  return { pageSizes: undefined, read: (index: number) => cbzPageAt(path, index), close: async () => {} };
}

/** Real pixel dimensions of every page (CBZ/CBR/folder). The reader needs these to reserve the right height
 *  per page — without them, tall webtoon pages overlap. Cached in lib_books.page_dims after first read. */
export async function cbzPageDims(path: string): Promise<Array<{ name: string; width: number | null; height: number | null }>> {
  const out: Array<{ name: string; width: number | null; height: number | null }> = [];
  const dim = async (name: string, bytes: Buffer) => {
    try { const m = await sharp(bytes).metadata(); out.push({ name, width: m.width ?? null, height: m.height ?? null }); }
    catch { out.push({ name, width: null, height: null }); }
  };
  const kind = chapterKind(path);
  // Measured from the page box rather than by rendering: this runs over every page of a chapter, and
  // rasterising a whole volume to find out how tall it is would be absurd.
  if (kind === 'pdf') return pdfPageDims(path);
  if (kind === 'zip') {
    // CBZ fast path: open the archive once for all pages
    const zip = new StreamZip.async({ file: path });
    try {
      const entries = await zip.entries();
      for (const name of zipPageNames(entries)) {
        // A page over the cap is measured as unknown rather than failing the whole chapter's dimensions.
        const bytes = await zipEntryCapped(zip, name).catch(() => null);
        if (bytes) await dim(name, bytes); else out.push({ name, width: null, height: null });
      }
    } finally { await zip.close(); }
    return out;
  }
  for (const name of await cbzPages(path)) {
    const bytes = await cbzEntry(path, name).catch(() => null);
    if (bytes) await dim(name, bytes); else out.push({ name, width: null, height: null });
  }
  return out;
}

/**
 * Every page's bytes in the reader's order, the archive opened once for a CBZ (#229: spread joining's background measure,
 * lib/spreadMeasure.ts). `fn` gets each page in turn, null for one that cannot be read (over the cap, a broken entry), so
 * the rest keep their numbers. Answers how many pages there were; an archive that cannot be opened throws. A PDF hands
 * over nothing and answers 0: its pages are drawn, not stored, and the measure has nothing to read.
 */
export async function eachPageBytes(path: string, fn: (bytes: Buffer | null) => Promise<void>): Promise<number> {
  const kind = chapterKind(path);
  if (kind === 'pdf') return 0;
  if (kind === 'zip') {
    const zip = new StreamZip.async({ file: path });
    try {
      const entries = await zip.entries();
      const names = zipPageNames(entries);
      for (const name of names) await fn(await zipEntryCapped(zip, name).catch(() => null));
      return names.length;
    } finally { await zip.close(); }
  }
  // A folder, a CBR or an EPUB (spine order), page by page as cbzPageDims reads them.
  const names = await cbzPages(path);
  for (const name of names) await fn(await cbzEntry(path, name).catch(() => null));
  return names.length;
}

// Owned download dir (writable; separate from Suwayomi's read library so permissions stay clean).
export const DL_ROOT = process.env.DL_ROOT || '/library-dl';

/**
 * Scan all library roots (Suwayomi's existing dir + the owned download dir) and upsert into lib_series/
 * lib_books. Each book records the root it lives in so the image server can resolve it. Page counts fill
 * lazily on first read. books_count + latest_mtime are recomputed across roots at the end.
 */
// How deep below a root we walk. Two levels is what shipped, and is what every existing lib_series.folder
// was minted from, so the walk has to reach at least that far. Six covers the layouts people actually have
// (Comics/Manga/Author/Series is four) without turning a LIBRARY_PATH accidentally pointed at / into an
// all-night crawl. Set LIBRARY_MAX_DEPTH=2 to reproduce the old behaviour exactly.
const MAX_DEPTH = Number(process.env.LIBRARY_MAX_DEPTH) || 6;
/** For the downloads census (lib/downloadCensus.ts): a folder deeper than this is one the scan never looks in. */
export const SCAN_MAX_DEPTH = MAX_DEPTH;
// A pathological mount stops the scan rather than the process. 200k turned out to be a real library, not a
// pathological one: a collection of 45k series plus one 144k-folder import passed the cap inside a single
// top-level folder, and every folder the walk had not reached yet stayed invisible -- indexed on no scan at
// all, with only the `limit` walk issue to say so. Set LIBRARY_MAX_DIRS to raise it further.
const MAX_DIRS = Number(process.env.LIBRARY_MAX_DIRS) || 500_000;

// Never library content. @eaDir is the one that matters: Synology fills it with generated thumbnails, and
// listChapters() already counts it as a chapter folder, so today every series on a Synology has a phantom
// "@eaDir" chapter. Recursing would promote that from one bad chapter to one bad series.
export const SKIP_DIR = /^(?:\.|@eaDir$|#recycle$|lost\+found$|__MACOSX$|\$RECYCLE\.BIN$|System Volume Information$)/i;

/**
 * LOG_LEVEL=debug (#510): `[scan]` lines saying which subfolders of a series were read as part of it and which became
 * series of their own. @XargonWan's library scanned to one series out of ~2,000 files and the log, at debug, said
 * nothing about why. Mutable for the tests.
 */
export const scanLog = { on: logLevel === 'debug' || logLevel === 'trace' };

/**
 * A folder that holds page images and no chapter file of its own, so that its only "chapters" are image
 * subfolders: a chapter with an `extras/` folder inside it, not a series (findSeriesDirs subSeries, rule 4).
 * Asked only of a folder directly inside a series.
 */
function isPageFolder(listing: Listing, chapters: string[]): boolean {
  const files = new Set(listing.entries.filter((e) => e.kind === 'file').map((e) => e.name));
  return chapters.every((c) => !files.has(c)) && listing.entries.some((e) => e.kind === 'file' && IMG.test(e.name));
}

export interface FoundSeries {
  /** posix, relative to the root, no leading or trailing slash */
  folderRel: string;
  folderAbs: string;
  /** the segment directly ABOVE the series folder; 'Library' when the series sits at the root */
  source: string;
  /** basenames, exactly what listChapters returned */
  chapters: string[];
}

/**
 * The loop guard's name for a directory: the same directory gets the same key however it was reached.
 *
 * ⚠️ Not dev:ino on Windows. NTFS file ids are 64-bit and lose precision in a JavaScript number, so two
 * different folders can share a key; FAT and exFAT drives (most USB sticks and SD cards) have no stable id at
 * all. The real path, case-folded because NTFS is case-insensitive, names a folder exactly once there. POSIX
 * keeps dev:ino, read EXACTLY (`nodeFs.stat` asks for bigints). `platform` and `real` are parameters for the
 * test. Reintroduce by returning dev:ino on every platform: relPath.test.ts "the loop guard on Windows" finds
 * two folders under one key.
 *
 * ⚠️ A shared key is NOT proof of one directory, even exact (#109). Unraid's user shares are one FUSE mount
 * over several disks and report each disk's own inode numbers, so a folder on the cache pool and one on an
 * array disk can report the same dev:ino; network and union mounts can too. `findSeriesDirs` therefore
 * refuses a folder only when it repeats one of its own ancestors, with the same entries.
 */
export async function dirKey(
  abs: string,
  st: { dev: number | bigint; ino: number | bigint },
  platform: NodeJS.Platform = process.platform,
  real: (p: string) => Promise<string> = realpath,
): Promise<string> {
  return platform === 'win32' ? (await real(abs).catch(() => abs)).toLowerCase() : `${st.dev}:${st.ino}`;
}

/** Why the walk left a folder out, or looked no further. Every one of these used to be silent (#109). */
export type WalkReason = 'loop' | 'unreadable' | 'unchecked' | 'stat' | 'depth' | 'limit';
export interface WalkIssue {
  /** Relative to the root; '' is the root itself, or the walk as a whole for `depth` and `limit`. */
  folder: string;
  reason: WalkReason;
  detail: string;
  /**
   * v0.49.1: what `detail` says, as data, so Health words it in the reader's language (lib/said.ts `walk.*`):
   * the `ancestor` a loop leads back to ('' the root), the `n` entries it could not check and the first `names`,
   * the `n` folders past the depth cap and the cap (`max`), the folder cap, and the error of a walk that `failed`
   * outright. An unreadable folder's or a failed stat's `detail` is the error code alone and needs none.
   */
  params?: { ancestor?: string; n?: number; names?: string[]; max?: number; failed?: string };
}
/**
 * Another root as a walk would meet it (v0.52.0, #134): its key (dirKey) and its entries, sorted. A folder of this
 * walk with both is that root, reached again from here -- two mounts of one folder, or a path inside it.
 */
export interface RootMark { key: string; names: string }

/** `root` as findSeriesDirs' `watch` -- null when it cannot be read or holds nothing, so there is nothing to meet twice. */
export async function rootMark(root: string, fsx: WalkFs = nodeFs, platform: NodeJS.Platform = process.platform): Promise<RootMark | null> {
  const st = await fsx.stat(root).catch(() => null);
  if (!st) return null;
  const listing = await listDir(root, fsx);
  if (listing.error || !listing.entries.length) return null;
  return { key: await dirKey(root, st, platform), names: listing.entries.map((e) => e.name).sort().join('\n') };
}

export interface WalkResult {
  /**
   * v0.52.0 (#134): where this walk met `watch`, the other root -- relative to this root, '' for the root itself.
   * Absent when it did not. The folder is scanned all the same; meeting it is what makes every file in it a second
   * copy of the other root's, which is Health's to say.
   */
  met?: string;
  found: FoundSeries[];
  issues: WalkIssue[];
  /**
   * Folders that reported a disk id another folder had already reported, and were scanned all the same. Up to
   * v0.48.1 each of them was skipped with its whole subtree, silently: the count is what lets a Health
   * screenshot say whether that is what an install was hitting.
   */
  sharedIds: number;
}

/**
 * Every directory under `root` that IS a series.
 *
 * A directory is a series when it DIRECTLY contains chapters. Depth is irrelevant, which is the whole point:
 * Comics/Manga/Author/Series/ch1.cbz works, and so does the Series/ch1.cbz layout the docs described for two
 * releases while the scanner silently required a grouping level above it.
 *
 * Two invariants keep this byte-compatible with the two-level walk it replaces. `folder` is the natural key
 * a series id hangs off, so breaking either would re-mint every id on every install and strand everyone's
 * reading progress on rows nothing points at:
 *
 *   1. folderRel is the path relative to the root, '/'-joined. At depth 2 that is character for character
 *      the old two-level `<level 1>/<level 2>`.
 *   2. source is the segment directly above the series folder, which at depth 2 IS the level-1 directory,
 *      i.e. exactly the level-1 directory the old walk used as `source`.
 *
 * A directory already claimed as a chapter is never descended into: an "extras" folder nested inside a
 * loose-image chapter would otherwise become a series and count those pages twice.
 *
 * A series' OTHER subfolders are walked like any folder (#510), so a folder can be a series AND hold
 * series of its own: `comics/Uncommon Stories.pdf` beside `comics/Marvel/Spider-Man/001.cbz` is the series
 * `comics` plus the series `comics/Marvel/Spider-Man`. Which subfolder is part of its parent and which is a
 * series of its own is subSeries' to say.
 *
 * Nothing is left out silently any more (#109): a folder that cannot be read, entries that cannot be checked,
 * a loop, and the depth and folder caps all come back in `issues`, which the scan report and Admin → Health →
 * Library scan carry. `fsx` and `platform` are parameters for the test.
 */
export async function findSeriesDirs(
  root: string, fsx: WalkFs = nodeFs, platform: NodeJS.Platform = process.platform, watch: RootMark | null = null,
): Promise<WalkResult> {
  const found: FoundSeries[] = [];
  const issues: WalkIssue[] = [];
  let met: string | undefined;
  const reported = new Set<string>();
  let sharedIds = 0;
  let visited = 0;
  let tooDeep = 0;
  let capped = false;

  // `inSeries`: the series (or page folder of one, see below) this folder sits directly in, or null. Only a direct
  // child of a series can be a part of it; a plain container in between resets it.
  const walk = async (abs: string, rel: string, depth: number, chain: Array<{ key: string; rel: string; names: string }>, inSeries: string | null = null): Promise<void> => {
    if (depth > MAX_DEPTH) { tooDeep++; return; }
    if (visited >= MAX_DIRS) { capped = true; return; }
    visited++;

    // Gone since its parent was listed (moved, or a Remove deleting it) is not a finding.
    const st = await fsx.stat(abs).catch((e) => {
      if (errCode(e) !== 'ENOENT') issues.push({ folder: rel, reason: 'stat', detail: errCode(e) });
      return null;
    });
    if (!st) return;
    const key = await dirKey(abs, st, platform);
    const listing = await listDir(abs, fsx);
    const names = () => listing.entries.map((e) => e.name).sort().join('\n');

    /**
     * ⚠️ THE LOOP GUARD, AND WHY IT IS NARROW (#109). It used to be one set of every dev:ino seen in the root,
     * and a folder whose id was already in it was dropped, with everything under it, without a word. It never
     * met a real loop -- the walk does not follow symlinks (their entries are `link`, not `dir`) -- but it met
     * Unraid: a user share is one FUSE mount over several disks and reports each disk's own inode numbers, so
     * two unrelated series folders could share an id, and one of them never reached the library. Moving it
     * into /library "fixed" it (another walk, new ids), a rescan never did, and the Health page said all was
     * well. And the id was a JavaScript number, so above 2^53 neighbouring ids rounded onto one another.
     *
     * A walk that cannot follow a symlink can only loop through a bind mount of an ancestor, and that is the
     * same directory: an ancestor's id AND its entries. Anything less is two folders, and both are scanned.
     * Reintroduce by refusing every repeated id: "two folders that report one disk id are both scanned" in
     * scanWalk.test.ts finds one of them missing.
     */
    const ancestor = chain.find((a) => a.key === key);
    if (ancestor && ancestor.names === names()) {
      issues.push({
        folder: rel, reason: 'loop', detail: `the same folder as ${ancestor.rel ? `"${ancestor.rel}"` : 'the root'}, reached again through a mount`,
        params: { ancestor: ancestor.rel },
      });
      return;
    }
    // The other root, reached again from this one (v0.52.0, #134): @Kedryn mounted his downloads at /library-dl and
    // their parent folder at /library, so the library walk read every downloaded chapter a second time, as a series
    // with no source. The same key AND the same entries, as the loop guard above asks of an ancestor: an Unraid share
    // reports one key for unrelated folders. Noted, never refused -- the folder is scanned as it always was.
    if (watch && met === undefined && key === watch.key && names() === watch.names) met = rel;
    if (reported.has(key)) sharedIds++;
    else reported.add(key);

    if (listing.error) {
      if (listing.error !== 'ENOENT') issues.push({ folder: rel, reason: 'unreadable', detail: listing.error });
      return;
    }
    if (listing.unchecked?.length) {
      const n = listing.unchecked.length;
      issues.push({
        folder: rel, reason: 'unchecked',
        detail: `${n} entr${n === 1 ? 'y' : 'ies'} could not be checked: ${listing.unchecked.slice(0, 3).map((x) => `"${x}"`).join(', ')}${n > 3 ? ', …' : ''}`,
        params: { n, names: listing.unchecked.slice(0, 3) },
      });
    }

    const chapters = await listChapters(abs, { fsx, listing });
    const below = [...chain, { key, rel, names: names() }];
    // Chapters win: this directory is a series. Its chapter subfolders are chapters, not series, and are never
    // descended into.
    //
    // ⚠️ `&& rel`: the ROOT is never a series, so the root having chapters must not END the walk. It used
    // to -- `if (rel) push; return;` pushed nothing at the root and returned without descending, so any
    // root that looked chapter-ish scanned to zero. isImageChapterDir now stops a series folder from looking
    // chapter-ish in the first place; this is the second lock on the same door, and it is the one-line fix
    // @ThomasRunting proposed in #34.
    if (chapters.length && rel) {
      if (inSeries !== null && isPageFolder(listing, chapters)) {
        // Part of the series it sits in, not a series of its own: see subSeries. Today's reading, kept --
        // but what is BELOW it is still looked at, as below any folder that is not a series.
        if (scanLog.on) console.log(`[scan] "${rel}" is read as part of the series "${inSeries}" (it holds pages and no chapter files of its own), not as a series`);
        for (const e of listing.entries) {
          if (e.kind !== 'dir' || SKIP_DIR.test(e.name) || chapters.includes(e.name)) continue;
          await walk(join(abs, e.name), `${rel}/${e.name}`, depth + 1, below, inSeries);
        }
        return;
      }
      found.push({ folderRel: rel, folderAbs: abs, source: rel.split('/').slice(-2, -1)[0] || 'Library', chapters });
      if (inSeries !== null && scanLog.on) console.log(`[scan] "${rel}" is a series of its own inside the series "${inSeries}"`);
      await subSeries(abs, rel, depth, below, listing, chapters);
      return;
    }

    for (const e of listing.entries) {
      if (e.kind !== 'dir' || SKIP_DIR.test(e.name)) continue;
      await walk(join(abs, e.name), rel ? `${rel}/${e.name}` : e.name, depth + 1, below);
    }
  };

  /**
   * The subfolders of the series at `rel` that may be series of their own (#510), walked.
   *
   * ⚠️ THE RULE: WHICH SUBFOLDER IS PART OF THE SERIES, AND WHICH IS ANOTHER SERIES. Up to v0.111.0 the walk stopped
   * at a series folder, and whatever its subfolders held that was not one of its chapters was never looked at: one
   * stray `Uncommon Stories.pdf` at the top of @XargonWan's `comics` made `comics` a series of one chapter and hid
   * the ~2,000 issues in `Publisher/Series/` below it, with nothing in the log. Nothing a series folder's
   * subfolders held was ever FOLDED into the series, though -- it was dropped. What the old walk did make part of
   * the series, and still does, exactly as before:
   *   1. a folder of loose images: one of its chapters (listChapters). Never descended into, as before, or an
   *      `extras/` inside a chapter would count its pages twice;
   *   2. its `artwork/` folder of cover and banner: its art (isArtworkDir);
   *   3. hidden and NAS junk folders (SKIP_DIR): nothing;
   *   4. a folder that holds page images and no chapter FILE of its own, whose only "chapters" would be image
   *      subfolders -- `Ch 1/` with its pages AND an `extras/` folder (which stops it reading as a loose-image
   *      chapter, isImageChapterDir), a bonus-art folder of the same shape (isPageFolder). Read as a series it
   *      would be a series named "Ch 1" whose one chapter is "extras". No rule tells it from a loose-image series
   *      that keeps a cover.jpg, so it stays what it was: part of this series, never a series. What is below it is
   *      still walked.
   * Every other subfolder is walked exactly as a folder outside any series is: one that directly holds chapters is
   * a series of its own (`Marvel/The Amazing Spider-Man/`, an `Annuals/` or `Extras/` of archives), one that holds
   * none is a container whose children are walked. The parent keeps its own chapters as they were.
   *
   * ⚠️ Why this is safe for what is already indexed: the parent's row, id, folder, title and chapter list come from
   * its own listing, which nothing here touches, and a folder that was walked before is walked the same way. Only
   * folders that were never looked at can become series, under paths no row has (`folder` is the row's key), so
   * nothing is renamed, merged, moved or renumbered. Their only meeting point with existing rows is the one every
   * new folder has: the downloads overlay, when DL_ROOT holds the same relative folder (persistScan merges those on
   * purpose), and the rematch of a series whose own folder is gone from disk.
   *
   * ⚠️ A series at LIBRARY_MAX_DEPTH: its subfolders are not walked and not counted as "too deep". They never were,
   * and counting them would put a new depth warning on Health for installs where nothing changed.
   *
   * Reintroduce by returning before the loop: "a loose file at the top of a library no longer hides the series
   * below it" in scanMixedFolders.int.test.ts finds only `comics`.
   */
  const subSeries = async (
    abs: string, rel: string, depth: number, below: Array<{ key: string; rel: string; names: string }>,
    listing: Listing, chapters: string[],
  ): Promise<void> => {
    const folded: string[] = [];
    const walked: string[] = [];
    for (const e of listing.entries) {
      if (e.kind !== 'dir' || SKIP_DIR.test(e.name)) continue;
      if (chapters.includes(e.name) || await isArtworkDir(abs, e.name, fsx)) { folded.push(e.name); continue; }
      walked.push(e.name);
    }
    if (folded.length && scanLog.on) {
      console.log(`[scan] "${rel}": ${folded.length} subfolder${folded.length === 1 ? '' : 's'} read as part of the series (${folded.slice(0, 3).map((n) => `"${n}"`).join(', ')}${folded.length > 3 ? ', …' : ''})`);
    }
    if (!walked.length) return;
    if (depth >= MAX_DEPTH) {
      if (scanLog.on) console.log(`[scan] "${rel}": ${walked.length} subfolder${walked.length === 1 ? '' : 's'} not looked into (LIBRARY_MAX_DEPTH=${MAX_DEPTH})`);
      return;
    }
    for (const name of walked) await walk(join(abs, name), `${rel}/${name}`, depth + 1, below, rel);
  };

  await walk(root, '', 0, []);
  if (tooDeep) {
    issues.push({
      folder: '', reason: 'depth', params: { n: tooDeep, max: MAX_DEPTH },
      detail: `${tooDeep} folder${tooDeep === 1 ? ' is' : 's are'} more than ${MAX_DEPTH} levels deep and ${tooDeep === 1 ? 'was' : 'were'} not looked into (LIBRARY_MAX_DEPTH)`,
    });
  }
  if (capped) {
    issues.push({
      folder: '', reason: 'limit', params: { max: MAX_DIRS },
      detail: `the walk stopped after ${MAX_DIRS.toLocaleString('en-US')} folders; the rest were not looked into`,
    });
  }
  return { found, issues, sharedIds, ...(met !== undefined ? { met } : {}) };
}

export interface LibraryRow { id: string; path: string }

/**
 * Which declared library owns this folder, by longest path prefix.
 *
 * Membership is a property of folderRel, never of which root the file happens to sit under. That is what
 * keeps DL_ROOT a writable OVERLAY of the same namespace rather than a library of its own: persistScan
 * merges identical folderRel across both roots on purpose, so a series part-fetched by the engine and
 * part-downloaded here is one shelf, and both copies land in the same library by construction.
 *
 * Library zero has path '' and therefore prefixes everything, which is why an install that has never
 * declared a library behaves exactly as it did before this existed. It holds no folder of its own (libraryRows), so
 * it is also the answer when no row contains this folder.
 *
 * Longest path wins, which is also what makes NESTING unambiguous: a series under `Manga/Seinen` belongs to
 * that library rather than to `Manga`, and deleting the inner one returns it to `Manga` rather than to the
 * default. Nested libraries used to be refused out of caution even though this rule already handled them.
 *
 * A library may hold several folders (v0.55.1, #148): `libs` has one row per (library, folder), and the longest
 * folder wins across all of them, so `Comics/Marvel` held by one library beats `Comics` held by another however
 * many other folders either holds.
 *
 * Only consulted for a folder the scanner has not seen before: an existing row keeps the library it is in,
 * so an admin's hand-move is never recomputed away.
 */
export function libraryIdFor(folderRel: string, libs: LibraryRow[]): string {
  let best: LibraryRow | null = null;
  for (const l of libs) {
    if (l.path && !(folderRel === l.path || folderRel.startsWith(l.path + '/'))) continue;
    if (!best || l.path.length > best.path.length) best = l;
  }
  return best?.id ?? 'lib';
}

/**
 * Every folder a declared library holds, one row per (library, folder): what libraryIdFor reads (v0.55.1, #148).
 *
 * `libraries.path` is only a library's FIRST folder, kept for a rollback to v0.55.0, so reading it here would file
 * every series under a library's other folders into the default library. Every caller that assigns a library by
 * folder reads this: the scan, a "nothing yet" add (routes/sources.ts) and unpinning (routes/admin.ts).
 */
export function libraryRows(): Promise<LibraryRow[]> {
  return q<LibraryRow>('SELECT library_id AS id, path FROM library_paths');
}

/**
 * Decide whether this unknown folder is an existing series that moved. Returns the series to reuse, or null
 * to fall through to creating a new one — which is exactly what happens today.
 */
async function tryRematch(
  folderRel: string,
  folderAbs: string,
  files: string[],
  root: string,
  onDisk: string[],
  libraryId: string,
): Promise<{ id: string; oldFolder: string } | null> {
  if (files.length < MIN_BOOKS) return null;

  // Fingerprint this folder's chapters. Only happens for folders we have never seen, so it is not on the
  // common path of a rescan.
  const fps = await Promise.all(
    files.map(async (f) => ({
      rel: `${folderRel}/${f}`,
      root,
      fingerprint: (await fingerprintChapter(join(folderAbs, f))).fingerprint,
    })),
  );
  const list = fps.map((f) => f.fingerprint).filter((x): x is string => !!x);

  const { match, reason, candidates } = await findRematch(list, onDisk, libraryId);
  if (!match) {
    if (candidates.length) {
      await logRematch(env.LIBRARY_REMATCH === 'apply' ? 'apply' : 'report', {
        folder: folderRel, matched: false, reason,
        candidates: candidates.map((c) => ({ title: c.title, folder: c.oldFolder, overlap: Number(c.overlap.toFixed(2)) })),
      });
    }
    return null;
  }

  const detail = {
    folder: folderRel, matched: true, series: match.title, from: match.oldFolder,
    seriesId: match.seriesId, shared: match.shared, overlap: Number(match.overlap.toFixed(2)),
  };

  if (env.LIBRARY_REMATCH === 'report') {
    await logRematch('report', { ...detail, applied: false });
    return null; // report mode changes nothing
  }

  const moved = await tx((qq) => applyRematch(qq, match.seriesId, match.oldFolder, folderRel, fps));
  await logRematch('apply', { ...detail, applied: true, booksRepointed: moved.moved });
  return { id: match.seriesId, oldFolder: match.oldFolder };
}

/** A folder the last scan could not index, and why (#109). */
export interface ScanSkip { root: 'library' | 'downloads'; folder: string; error: string }
/** Something the walk left out or looked no further into, and why (#109). */
export interface ScanWalkIssue extends WalkIssue { root: 'library' | 'downloads' }
export interface ScanReport {
  /** When the scan finished, and when it began: a file newer than `startedAt` may simply not be scanned yet. */
  at: string;
  startedAt: string;
  series: number;
  books: number;
  ms: number;
  skipped: ScanSkip[];
  skippedTotal: number;
  /** What the walk left out, before any folder reached the database: problems first, then what is only noted. */
  walk: ScanWalkIssue[];
  walkTotal: number;
  /** Of `walkTotal`, the ones that leave chapters out: everything but a refused loop and the depth note. */
  walkProblems: number;
  /** Folders that shared a disk id with another folder and were scanned all the same (see `findSeriesDirs`). */
  sharedIds: number;
  /** Folders passed over because their series was removed: on purpose, and put back under Admin → Library. */
  removed: number;
  /**
   * v0.52.0 (#134): the other root, met inside one root's walk -- `root` is the walk that met it, `folder` where (''
   * for that root itself). Every chapter file in it was scanned twice. Absent when neither walk met the other.
   */
  nested?: { root: 'library' | 'downloads'; folder: string };
}
/** Walk findings that leave nothing out: a loop refused is the guard working, and the depth cap is a setting. */
export const QUIET_WALK: ReadonlySet<WalkReason> = new Set<WalkReason>(['loop', 'depth']);
/** How many skipped folders, and walk findings, a report names. The totals are always counted. */
/** Chapter rows a scan writes in one INSERT: 11 parameters each, under Postgres's 65,535 (#509). */
const BOOK_INSERT_ROWS = 2000;

const SKIPS_KEPT = 50;
let lastScan: ScanReport | null = null;
/**
 * The last completed scan, for the Health page: a folder the scanner cannot index is otherwise invisible --
 * its chapters are on disk, the series page says they are missing, and a Fetch finds the file there and does
 * nothing. Null until the first scan since the server started.
 */
export const lastScanReport = (): ScanReport | null => lastScan;
/**
 * The error the last pass threw on a downloads folder, by folderRel, until a pass indexes it. A restricted pass
 * (a download's own folder) writes no report, so the job card's reason and Health would otherwise have nothing
 * to name; the report's `skipped` says the same for a full pass.
 */
const refusals = new Map<string, string>();
export const scanRefusal = (folderRel: string): string | null => refusals.get(folderRel) ?? null;

export type ScanResult = { series: number; books: number; ms: number; skipped: number };
let scanning: Promise<ScanResult> | null = null;
let again: Promise<ScanResult> | null = null;
let scansStarted = 0;
/** How many scans this process has started: for the tests, which count them. */
export const scanCount = (): number => scansStarted;
/** A library scan is running right now: Rescan everything's Apply refuses to start beside one (lib/rescan.ts). */
export const scanRunning = (): boolean => scanning !== null;

/**
 * How far the scan running now has got (v0.55.6, #150): `waiting` for a renumber or Rescan everything's Apply to
 * let it start (withScansHeld), `walking` the roots, `indexing` folder `done` of `total`, `finishing` (the ledgers
 * after the folders). GET /api/refresh answers it, so a scan nobody's request waits for any more still says what
 * it is doing. Null when no scan runs.
 */
export interface ScanProgress { startedAt: string; phase: 'waiting' | 'walking' | 'indexing' | 'finishing'; done: number; total: number }
let progress: ScanProgress | null = null;
export const scanProgress = (): ScanProgress | null => progress;
/**
 * The last scan that failed outright, and why (v0.55.6): until now only the server log said, and the button said
 * "Scan failed" for that and for a request a proxy cut off alike. Kept until a scan completes.
 */
let lastFailure: { at: string; message: string } | null = null;
export const lastScanFailure = (): { at: string; message: string } | null => lastFailure;
/** A scan's own promise, its failure kept and its progress cleared however it ends. */
const tracked = (run: Promise<ScanResult>): Promise<ScanResult> => run
  .catch((e: unknown) => {
    lastFailure = { at: new Date().toISOString(), message: (e as Error)?.message || String(e) };
    throw e;
  })
  .finally(() => { progress = null; });

/**
 * A folder's chapter files without those set aside (lib/setAside.ts): a file that is still the one set aside is passed
 * over; a different file at its path -- a chapter downloaded there since, a file copied over it -- is indexed, and its
 * set-aside row goes.
 */
async function notSetAside(root: string, folderRel: string, folderAbs: string, files: readonly string[], aside: Map<string, SetAsideFile>): Promise<string[]> {
  const out: string[] = [];
  for (const f of files) {
    const rel = `${folderRel}/${f}`;
    const was = aside.get(rel);
    if (was && await stillSetAside(root, rel, was, await stat(join(folderAbs, f)).catch(() => null))) continue;
    out.push(f);
  }
  return out;
}

/**
 * Folders a download asked the NEXT pass to index (v0.108.2): a series added while a full pass is walking the
 * library has no row until another pass reaches it, and a pass is hours on a large library -- so Discover kept
 * offering it as addable and a second add found the file on disk and did nothing. `persistScan(folder)` takes
 * the next pass down to that folder alone; a full pass already walking lists it again and indexes it between two
 * of its own folders, and carries on -- stopping for it would let a download queue cut a full pass short all day,
 * and the folders added by hand would never be reached.
 *
 * Each folder is kept with the number of its latest request (`asks`), until a turn whose listing was taken after
 * that request has ended: a folder asked for twice before its turn is indexed once.
 */
const wanted = new Map<string, number>();
/**
 * Folder requests so far. A listing taken when this was n has seen every file a caller wrote before request n --
 * the caller writes, then asks -- and nothing about a file written for request n + 1.
 */
let asks = 0;
/** A full pass was asked for while a restricted one was queued: it still runs, once, after it. */
let fullWanted = false;
/** Callers waiting for one folder, each with its request's number (see `folderSeen`). */
const folderWaits = new Map<string, Array<{ ask: number; done: () => void; fail: (e: unknown) => void }>>();
/**
 * A turn of `folderRel` has ended -- indexed, refused (the refusal is in `refusals` for the job card), or nothing
 * there to index -- and its listing was taken when `asks` was `seen`: every caller that asked by then is answered.
 * One that asked after is not: the turn may have listed the folder before its file landed.
 */
function folderSeen(folderRel: string, seen: number): void {
  const waiting = folderWaits.get(folderRel) ?? [];
  const later = waiting.filter((w) => w.ask > seen);
  if (later.length) folderWaits.set(folderRel, later); else folderWaits.delete(folderRel);
  if ((wanted.get(folderRel) ?? Infinity) <= seen) wanted.delete(folderRel);
  for (const w of waiting) if (w.ask <= seen) w.done();
}

/**
 * Scan every root into lib_series/lib_books. One scan at a time.
 *
 * ⚠️ A caller that arrives while a scan is running waits for ONE more scan after it, never for the running
 * one: that scan may already have walked past the caller's folder before its chapter landed, and answering
 * with it would say "scanned" about a file it never saw. Every caller that arrives meanwhile shares the same
 * follow-up. Scans used to overlap freely -- `/api/refresh` alone started one per library, all at once -- and
 * two scans racing one folder is how a series gets minted twice.
 * Reintroduce by returning `scanOnce()` every time: "requests during a scan share one follow-up" in
 * scanResilience.int.test.ts finds three scans and a follow-up that is not the same promise.
 *
 * `only` is a folder the caller just wrote (lib_books.root, so relative to DL_ROOT): the next pass indexes that
 * folder instead of walking both roots, and a full pass in flight lists it again and indexes it between two of its
 * own folders, without stopping. A full request that arrived meanwhile is not lost -- it runs after (see `fullWanted`).
 * ⚠️ The same rule as above, for one folder: the caller is answered by a turn whose listing was taken AFTER it
 * asked, never by the running pass's own turn of that folder -- the walk listed it before the chapter landed, and
 * may have indexed it too. Reintroduce by answering a folder the pass has visited: "a folder the running pass
 * already indexed is listed again when a download asks" in scanResilience.int.test.ts finds chapter 2 missing.
 */
export function persistScan(): Promise<ScanResult>;
export function persistScan(only: string): Promise<void>;
export function persistScan(only?: string): Promise<ScanResult | void> {
  const ask = only ? ++asks : 0;
  if (only) wanted.set(only, ask); else fullWanted = true;
  if (!scanning) {
    let failed: { e: unknown } | null = null;
    scanning = tracked(scanOnce()).catch((e: unknown) => { failed = { e }; throw e; }).finally(() => {
      scanning = null;
      // ⚠️ A pass that failed outright answers every folder caller with its error, as it answers the caller that
      // started it, and queues nothing: a database that is down would otherwise start a pass for the folders still
      // waiting, fail, and start the next, for ever.
      if (failed) {
        const waiting = [...folderWaits.values()].flat();
        folderWaits.clear();
        wanted.clear();
        for (const w of waiting) w.fail(failed.e);
        return;
      }
      // A folder asked for after the pass's last folder: one more pass for it, unless a follow-up is already
      // queued -- that one takes it too.
      if (wanted.size && !again) void persistScan([...wanted.keys()][0]).catch(() => {});
    });
    return scanning;
  }
  // A folder the caller just wrote is answered when the running pass has indexed it, not when the pass ends:
  // a full pass is hours on a large library, and the job card asks right after its chapter landed.
  if (only) {
    return new Promise<void>((done, fail) => {
      folderWaits.set(only, [...(folderWaits.get(only) ?? []), { ask, done, fail }]);
    });
  }
  // `scanning ??`: by the time this runs the scan it waited for has ended, so a scan running NOW was started
  // after every caller sharing this follow-up made its call -- a caller that asked again the moment its own scan
  // ended starts one before this line runs, and chaining another behind that would be a third scan for nothing.
  again ??= scanning.catch(() => undefined).then(() => {
    again = null;
    return scanning ?? persistScan();
  });
  return again;
}

/** The hold withScansHeld has in place, while it has one: a scan that starts meanwhile waits for it. */
let hold: Promise<void> | null = null;

/**
 * Told after a scan that left chapter rows with no fingerprint attempt (v0.55.7, #150): files it met for the first
 * time, and files whose mtime moved -- the scan clears their old fingerprint. lib/fingerprintJob.ts arms a pass a few
 * minutes on, so a file is fingerprinted while it is still where it was found: a file moved before that cannot be told
 * from a gone one (Rescan everything, LIBRARY_REMATCH). A hook, because fingerprintJob.ts reads this module.
 */
const unprintedHooks: Array<(n: number) => void> = [];
export function onUnprintedFiles(fn: (n: number) => void): void { unprintedHooks.push(fn); }

/**
 * Run `fn` with no library scan in flight: wait out the one running, and keep the next from starting until
 * `fn` settles. A renumber (lib/numbering.ts) renames a series' files and then updates their rows in place;
 * a scan between the two would read `Chapter 20.cbz` as a new book -- a second row and a new id -- or meet
 * the (root, file) index on the row still being moved. persistScan's own promise is unchanged: a caller that
 * asks during the hold is answered by a scan that starts once the hold is over, which is what it asked for.
 *
 * ⚠️ The scan running now is taken in the same turn as the hold is set, and a scan waits for the hold it finds
 * once, not in a loop: two holders queued behind one scan would otherwise each wait for the other.
 * Reintroduce by not waiting in scanOnce: "a scan asked for during a renumber waits for it" in
 * numbering.int.test.ts sees the scan start inside the hold.
 */
export async function withScansHeld<T>(fn: () => Promise<T>): Promise<T> {
  while (hold) await hold.catch(() => undefined);
  const running = scanning;
  let release!: () => void;
  hold = new Promise<void>((r) => { release = r; });
  try {
    if (running) await running.catch(() => undefined);
    return await fn();
  } finally {
    hold = null;
    release();
  }
}

/** One folder's walk result, for a pass taken down to what a download just wrote (persistScan's `only`). */
async function walkOneFolder(folderRel: string): Promise<WalkResult> {
  const folderAbs = join(DL_ROOT, folderRel);
  const listing = await listDir(folderAbs);
  if (listing.error) return { found: [], issues: [], sharedIds: 0 };
  const chapters = await listChapters(folderAbs, { fsx: nodeFs, listing });
  if (!chapters.length) return { found: [], issues: [], sharedIds: 0 };
  return {
    found: [{ folderRel, folderAbs, source: folderRel.split('/').slice(-2, -1)[0] || 'Library', chapters }],
    issues: [], sharedIds: 0,
  };
}

async function scanOnce(): Promise<ScanResult> {
  // A full request outranks a folder one: a full pass indexes the folder too, the moment it is between two folders
  // (takeAsked below). Either way a folder leaves `wanted` when its turn ends (folderSeen), not here.
  const full = fullWanted || !wanted.size;
  fullWanted = false;
  const only = full ? [] : [...wanted.keys()];
  const held = hold;
  progress = { startedAt: new Date().toISOString(), phase: held ? 'waiting' : 'walking', done: 0, total: 0 };
  if (held) await held.catch(() => undefined);
  progress.phase = 'walking';
  scansStarted++;
  const t0 = Date.now();
  /**
   * A new row's created_at: when this SCAN began, not the moment its folder's turn came (v0.55.7 integration). Every row
   * a scan finds present gets its updated_at during the scan, so "first seen after the other was last seen" --
   * created_at > updated_at -- is then true only across two scans, never for two files one scan saw side by side. Rescan
   * everything's pairing of a row never fingerprinted rests on it (lib/rescan.ts nameTwins): a file that was there beside
   * the gone one is not where it went. Reintroduce now(): "a never-fingerprinted file is paired only when nothing else
   * could be its file" in rescan.int.test.ts pairs a file with one that was scanned beside it.
   */
  const firstSeen = new Date(t0);
  let nBooks = 0;
  /** Rows the folders' upserts left with no fingerprint attempt: the hook above. */
  let unprinted = 0;
  const skipped: ScanSkip[] = [];
  let skippedTotal = 0;
  let removed = 0;
  // folderRel -> series id, so the second root reuses the row the first root created. The same relative
  // folder legitimately exists under both roots (a series part-fetched by the engine, part downloaded here),
  // and merging them into one series is deliberate.
  const seenFolders = new Map<string, string>();
  // Both roots are walked once, up front (the rematch needs every folder on disk before the first is indexed).
  // The walk reports rather than throws; the catch is the last word: a walk that fails outright costs its root,
  // named, never the scan.
  const walks: Array<{ root: string; label: 'library' | 'downloads' } & WalkResult> = [];
  /** The requests the walk's listings have seen: every one made before it began (see `asks`). */
  const walkSeen = asks;
  if (only.length) {
    // A pass a download asked for: its folder, not the library. Downloads land under DL_ROOT (lib_books.root).
    // One walk, so the loop below finds a folder's turn where it finds every downloads folder's.
    const found: FoundSeries[] = [];
    for (const folderRel of only) {
      const one = (await walkOneFolder(folderRel)).found[0];
      // Nothing there to index: answered now -- it will have no turn, and left waiting it would start pass after pass.
      if (one) found.push(one); else folderSeen(folderRel, walkSeen);
    }
    walks.push({ root: DL_ROOT, label: 'downloads', found, issues: [], sharedIds: 0 });
  } else {
    // Each root watched for in the other's walk (v0.52.0, #134): Health says so when one is met inside the other.
    const marks = new Map([[LIBRARY_ROOT, await rootMark(DL_ROOT).catch(() => null)], [DL_ROOT, await rootMark(LIBRARY_ROOT).catch(() => null)]]);
    for (const root of [LIBRARY_ROOT, DL_ROOT]) {
      const label = root === DL_ROOT ? 'downloads' as const : 'library' as const;
      walks.push({
        root, label,
        ...(await findSeriesDirs(root, nodeFs, process.platform, marks.get(root) ?? null).catch((e): WalkResult => ({
          found: [], sharedIds: 0, issues: [{ folder: '', reason: 'unreadable', detail: `the walk failed: ${errCode(e)}`, params: { failed: errCode(e) } }],
        }))),
      });
    }
  }
  const walkIssues: ScanWalkIssue[] = walks.flatMap((w) => w.issues.map((i) => ({ ...i, root: w.label })));
  // Every folder that exists on disk this pass. A series still sitting at its own path has not moved, so it
  // must never be offered as the answer for a different folder.
  const onDisk = walks.flatMap((w) => w.found.map((f) => f.folderRel));
  const walked = new Set(onDisk);
  // Loaded once per scan. Longest prefix wins, so a declared subdirectory beats library zero.
  const libs = await libraryRows();
  progress = { ...progress!, phase: 'indexing', total: walks.reduce((n, w) => n + w.found.length, 0) };
  // v0.57.0: the files a merge took off the list and left on disk, because the server may not delete them there
  // (lib/setAside.ts, lib/extraCopies.ts). Indexed, each would be its chapter's second copy again, so they are passed
  // over -- each only while it is the file that was set aside. Reintroduce by indexing every file: "a set-aside copy
  // stays off the list through a scan" in extraCopies.int.test.ts finds it listed again.
  const setAside = await setAsideByRoot();
  /**
   * Turns a download asked for, taken out of their walk's order (takeAsked), by the request number their listing
   * has seen. Taken during the library root's walk too, so each is a downloads folder whichever walk holds it.
   */
  const outOfTurn = new Map<FoundSeries, number>();
  /** The request number a turn's listing has seen: the walk's, unless it was listed again for a download. */
  const listedAt = (turn: FoundSeries): number => outOfTurn.get(turn) ?? walkSeen;
  const dl = walks.find((w) => w.label === 'downloads');
  /**
   * Between two folders (v0.108.2): the first folder a download is waiting on becomes the turn at `turns[i]`, and
   * the pass carries on after it -- in either root's walk. The pass is not stopped for it: a server downloading all
   * day would never finish one, and the folders added by hand would never be indexed.
   * ⚠️ Its own turn still ahead is taken as it is only when the walk listed it after the request. Otherwise, and
   * when the pass has been through it already, the folder is listed again here and that turn replaces the walk's:
   * the walk's listing predates the chapter that just landed, so its turn would index the folder without it and
   * answer the caller -- "on disk but not in the library" on the job card until the next full pass (#469 review).
   * Reintroduce by taking the walk's listing for a fresh one (`asks` for `walkSeen` in listedAt): "a folder the walk
   * listed before the download asked is listed again" in scanResilience.int.test.ts finds chapter 2 missing.
   */
  const takeAsked = async (turns: FoundSeries[], i: number): Promise<void> => {
    for (const [folderRel, ask] of wanted) {
      const ahead = dl?.found ?? [];
      const k = ahead.findIndex((f, n) => (ahead !== turns || n >= i) && f.folderRel === folderRel);
      const listed = k < 0 ? -1 : listedAt(ahead[k]);
      let turn: FoundSeries | undefined;
      let seen: number;
      if (listed >= ask) {
        [turn] = ahead.splice(k, 1);
        seen = listed;
      } else {
        if (k >= 0) ahead.splice(k, 1);
        seen = asks;
        turn = (await walkOneFolder(folderRel)).found[0];
        if (!turn) {
          // Nothing there to index any more: answered, as a pass that met it so would answer.
          if (k >= 0) progress!.total--;
          folderSeen(folderRel, seen);
          continue;
        }
        if (k < 0) progress!.total++;
        if (!walked.has(folderRel)) { walked.add(folderRel); onDisk.push(folderRel); }
      }
      outOfTurn.set(turn, seen);
      turns.splice(i, 0, turn);
      return;
    }
  };
  /** The downloads folder whose turn is under way, and the report's counts when it began: see endTurn. */
  let dlTurn: { folderRel: string; seen: number; books: number; removed: number; skipped: number; kept: number } | null = null;
  /**
   * What each downloads folder's last turn added to the report. A folder a download asked for again is indexed
   * twice in one pass, and is still one folder: its last turn's counts stand, so Health neither lists a refused
   * folder twice nor counts its chapters twice.
   */
  const lastTurns = new Map<string, { books: number; removed: number; skipped: number; entry?: ScanSkip }>();
  /** A downloads folder's turn has ended, however it ended: its callers are answered (folderSeen). */
  const endTurn = (): void => {
    const t = dlTurn;
    if (!t) return;
    dlTurn = null;
    const before = lastTurns.get(t.folderRel);
    lastTurns.set(t.folderRel, {
      books: nBooks - t.books, removed: removed - t.removed, skipped: skippedTotal - t.skipped,
      entry: skipped.length > t.kept ? skipped[skipped.length - 1] : undefined,
    });
    if (before) {
      nBooks -= before.books;
      removed -= before.removed;
      skippedTotal -= before.skipped;
      const at = before.entry ? skipped.indexOf(before.entry) : -1;
      if (at >= 0) skipped.splice(at, 1);
    }
    folderSeen(t.folderRel, t.seen);
  };
  for (const [w, { root: walkRoot, found: foundInRoot }] of walks.entries()) {
    // The last walk goes on while a download is still waiting: a folder asked for during the pass's last folder is
    // taken by this pass, not by a pass of its own after the finishing below.
    const last = w === walks.length - 1;
    for (let i = 0; i < foundInRoot.length || (last && wanted.size); i++) {
      endTurn();
      if (wanted.size) await takeAsked(foundInRoot, i);
      // Past the walk's end, and nothing asked for is left to index.
      if (i >= foundInRoot.length) break;
      const found = foundInRoot[i];
      const root = outOfTurn.has(found) ? DL_ROOT : walkRoot;
      const aside = setAside.get(root);
      const { folderRel, folderAbs, source: srcName } = found;
      if (root === DL_ROOT) {
        dlTurn = { folderRel, seen: listedAt(found), books: nBooks, removed, skipped: skippedTotal, kept: skipped.length };
      }
      progress!.done++;
      const files = aside?.size ? await notSetAside(root, folderRel, folderAbs, found.chapters, aside) : found.chapters;
      if (!files.length) continue;
      // ⚠️ ONE FOLDER, NOT THE SCAN (#109). A folder the scanner cannot index -- a ComicInfo field Postgres
      // refuses, a constraint, anything -- used to throw out of the whole pass, and every caller swallowed it
      // (`persistScan().catch(() => {})`). The scan simply stopped there, on every run, and everything after
      // that folder -- the downloads root is walked second, so every chapter this server fetched -- stayed
      // unindexed with nothing in the log: files on disk, "missing" on the series page, and a Fetch that found
      // the file already there and did nothing. Its own transaction rolls back; the rest of the library goes on.
      // Reintroduce by removing the catch: "one folder that cannot be indexed does not stop the scan" in
      // scanResilience.int.test.ts finds the folders after it missing.
      try {

        // One folder per transaction: a half-applied folder is a corrupt library, not a stale one.
        // A folder can already be spoken for in ways the scanner must respect, or delete and merge both
        // undo themselves on the next pass: this runs on every add, every updater sweep and every manual scan.
        // A folder is unique per LIBRARY, not overall, so it can have a deleted twin beside a live row (a series
        // deleted in one library and the folder later assigned to another). The live one is the one its files
        // belong to: unordered, the deleted twin could come back first and the `continue` below skipped the
        // folder for good. Reintroduce by dropping the ORDER BY: "a deleted twin does not hide the live row"
        // in scanResilience.int.test.ts finds its books missing.
        const privateScope = await privateScopeForFolder(folderRel);
        const known = await one<{ id: string; deleted_at: string | null; merged_into: string | null; library_id: string; owner_user_id: string | null; is_private: boolean; renumbering: boolean; info_read: string | null }>(
          `SELECT id, deleted_at, merged_into, library_id, owner_user_id, is_private, renumber_plan IS NOT NULL AS renumbering, info_read FROM lib_series WHERE folder = $1
            ORDER BY (deleted_at IS NOT NULL), (merged_into IS NOT NULL), created_at LIMIT 1`,
          [folderRel],
        );
        // Deleted: leave it alone entirely. Reviving it would mint a new id and strand everything attached
        // to the old one -- favourites, ratings, notes, reading history.
        if (known?.deleted_at) { removed++; continue; }
        // Half-way through a renumber that a crash interrupted (lib/numbering.ts): its files carry their new
        // names while their rows still carry the old ones, and indexing it now would mint a second row -- a
        // new id, with none of the reading history -- for every file that moved. Its next check finishes the
        // journal; until then the folder is left exactly as it is.
        if (known?.renumbering) continue;
        if (privateScope && known && known.owner_user_id !== privateScope.ownerUserId) continue;
        // Merged away: its files belong to the survivor now. Without this the books get pulled back out by
        // `ON CONFLICT (root, file) DO UPDATE SET series_id = EXCLUDED.series_id` and the merge silently undoes.
        const mergeTarget = known?.merged_into || null;
        if(mergeTarget && known){
          const target=await one<{is_private:boolean;owner_user_id:string|null}>('SELECT is_private,owner_user_id FROM lib_series WHERE id=$1',[mergeTarget]);
          if(!target || target.is_private!==known.is_private || known.is_private && target.owner_user_id!==known.owner_user_id) continue;
        }

        // Only a folder with no row of its own can be a move. Anything already known is the normal path.
        // ⚠️ `!known`, the half of that rule the line below once lacked (v0.55.7, #150). A known folder that took in
        // another series' files (Zagor 1-100's chapters moved into Zagor) shares their fingerprints, and that series,
        // its own folder gone, is the one candidate: applyRematch moved it onto THIS folder, the unique index
        // (library_id, folder) refused it, and the catch below skipped the folder -- on every scan, so nothing new
        // in it was ever indexed again. Reintroduce by dropping `!known`: "a folder that has its own series is never
        // rematched onto another" in rematch.int.test.ts finds the folder skipped.
        let rematched: { id: string; oldFolder: string } | null = null;
        // Not for a one-folder pass: `onDisk` holds only the folder it was asked for, so every other folder
        // would look gone and a new one could be paired with it (lib/rescan.ts).
        if (!only.length && env.LIBRARY_REMATCH !== 'off' && !known && !seenFolders.has(folderRel)) {
          rematched = await tryRematch(folderRel, folderAbs, files, root, onDisk, privateScope?.libraryId ?? libraryIdFor(folderRel, libs));
        }

        // The first file's stat, when the series' info was looked at below: the chapter loop reuses it.
        let firstStat: Stats | null | undefined;
        const seriesId = await tx(async (qq) => {
          let id = seenFolders.get(folderRel) || mergeTarget || undefined;
          if (mergeTarget) seenFolders.set(folderRel, mergeTarget);
          if (!id && rematched) {
            id = rematched.id;
            seenFolders.set(folderRel, id);
          }
          const first = join(folderAbs, files[0]);
          if (!id) firstStat = await stat(first).catch(() => null);
          const infoRead = firstStat ? infoReadOf(first, firstStat) : null;
          // ⚠️ FASTER SCANS ON A SLOW DISK (v0.55.7, #150): a series whose first archive is the file the last scan read
          // (lib_series.info_read: the path, mtime and size, and how it was read) is not opened again. Every scan opened
          // the first archive of every folder -- and a .cbr whole -- to upsert the very same ComicInfo, on @Kedryn's
          // Unraid share one spun-up disk read per folder. Only the scan writes what that upsert writes (source, title,
          // summary, author, status, genres, web, age rating, reading direction: an admin's edit is series_overrides),
          // so reading the same file again would write the same values; a file that changed is read, and written, as
          // before -- cleanGenres and the type learning included. Reintroduce by always reading: "a rescan opens no
          // first archive it has read already" in scan.int.test.ts counts one per folder.
          if (!id && known && infoRead && known.info_read === infoRead) {
            id = known.id;
            seenFolders.set(folderRel, id);
            await qq('UPDATE lib_series SET scanned_at = now() WHERE id = $1', [id]);
          }
          if (!id) {
            infoReads++;
            // A read that failed stores no info_read: the next scan tries the file again, as every scan did.
            const read = await readArchive(first).then((r) => ({ xml: r.xml, ok: true }), () => ({ xml: '', ok: false }));
            const firstXml = read.xml;
            // Conflict on FOLDER, not id: the row keeps whatever id it already had, so ids survive a rescan
            // without being derived from the path. A brand-new folder mints one.
            const rows = await qq<{ id: string }>(
              // An EXISTING folder keeps the library it is already in: only a brand-new folder is assigned
              // one. Recomputing on every scan would mean that declaring a library, before its series were
              // reassigned, made the conflict target miss and mint a second row with a new id -- which is
              // the one thing that strands everyone's reading progress. Reassignment is a deliberate UPDATE.
              `INSERT INTO lib_series (id, source, title, summary, author, status, genres, web, folder, books_count, library_id, age_rating,
                                       reading_direction, reading_direction_from, scanned_at, info_read, owner_user_id, is_private)
               VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14, now(), $15,$16,$17)
               ON CONFLICT (library_id, folder) DO UPDATE SET source=EXCLUDED.source, title=EXCLUDED.title, summary=EXCLUDED.summary,
                 author=EXCLUDED.author, status=EXCLUDED.status, genres=EXCLUDED.genres, web=EXCLUDED.web,
                 -- Never overwrite a rating we have with one we do not: a chapter whose ComicInfo omits
                 -- AgeRating must not silently un-rate a series a previous scan or an admin rated.
                 age_rating=COALESCE(EXCLUDED.age_rating, lib_series.age_rating),
                 -- The same for the reading direction (lib/readingDirection.ts), and more so: a file that says
                 -- nothing must not erase what MangaDex or AniList said. When it DOES say, it is the most
                 -- trusted evidence there is and replaces theirs, provenance and all.
                 reading_direction=COALESCE(EXCLUDED.reading_direction, lib_series.reading_direction),
                 reading_direction_from=CASE WHEN EXCLUDED.reading_direction IS NOT NULL
                   THEN EXCLUDED.reading_direction_from ELSE lib_series.reading_direction_from END,
                 scanned_at=now(), info_read=EXCLUDED.info_read
               RETURNING id`,
              [
                newSeriesId(), privateScope ? (folderRel.split('/')[2] ?? srcName) : srcName, field(firstXml, 'Series') || folderRel.split('/').pop()!, cleanSummary(field(firstXml, 'Summary')),
                field(firstXml, 'Writer'), cleanStatus(field(firstXml, 'PublishingStatusTachiyomi') || field(firstXml, 'PublishingStatus')),
                // Without a site's genre menu (lib/genres.ts): files a page-wide read wrote before v0.55.5 still carry one.
                cleanGenres((field(firstXml, 'Genre') || '').split(',')),
                field(firstXml, 'Web'), folderRel, files.length,
                known?.library_id ?? privateScope?.libraryId ?? libraryIdFor(folderRel, libs),
                parseComicInfoAgeRating(field(firstXml, 'AgeRating')),
                directionFromComicInfo(field(firstXml, 'Manga')),
                directionFromComicInfo(field(firstXml, 'Manga')) ? 'comicinfo' : null,
                read.ok ? infoRead : null,
                known?.owner_user_id ?? privateScope?.ownerUserId ?? null, known?.is_private ?? !!privateScope,
              ],
            );
            id = rows[0].id;
            seenFolders.set(folderRel, id);
            // What kind of comic the file's genres say it is (lib/seriesType.ts), below nothing weaker and above
            // nothing stronger -- the rule learnSeriesType applies, in this transaction.
            const t = typeFromGenres(cleanGenres((field(firstXml, 'Genre') || '').split(',')));
            if (t) {
              await qq(
                `UPDATE lib_series SET series_type = $2, series_type_from = $3
                  WHERE id = $1
                    AND COALESCE(array_position($4::text[], series_type_from), 0) <= array_position($4::text[], $3::text)
                    AND (series_type IS DISTINCT FROM $2 OR series_type_from IS DISTINCT FROM $3)`,
                [id, t.type, t.from, SERIES_TYPE_FROM],
              );
            }
          }

          // NEW FILES ONLY (v0.55.2, #150). Every file is read by the rule its row was first scanned with
          // (lib_books.name_rule, lib/naming.ts numberByRule): a file already in the library by the first number in
          // its name, exactly as every scan before read it, and only a file this scan meets for the first time --
          // a new chapter, or a renamed one, which is a new row -- by the newer rule. A smarter parser over every
          // name would renumber chapters behind their readers' backs on the next scan, and a completed chapter's
          // number is what the trackers were told (the book_overrides note in lib/migrate.ts). Re-read rather than
          // kept: a row's file can change under it (a rematch repoints it, a renumber renames it), and its rule's
          // reading of the name it has now is what any earlier scan would have stored.
          // Reintroduce by reading every file with NAME_RULE: "a rescan never renumbers a chapter already in the
          // library" in nameRule.int.test.ts finds `Vol 2 Ch 5.cbz` moved from 2 to 5.
          const rules = new Map((await qq<{ file: string; name_rule: number }>(
            'SELECT file, name_rule FROM lib_books WHERE root = $1 AND file = ANY($2)',
            [root, files.map((f) => `${folderRel}/${f}`)],
          )).map((r) => [r.file, Number(r.name_rule)]));
          const rows: any[][] = [];
          for (const f of files) {
            const rel = `${folderRel}/${f}`;
            const st = f === files[0] && firstStat !== undefined ? firstStat : await stat(join(folderAbs, f)).catch(() => null);
            const rule = rules.get(rel) ?? NAME_RULE;
            // A range (`Batman 01-07`) is one file and seven chapters: its end rides in number_end, and rule 1 knows none.
            const read = numberByRule(f, rule);
            const stem = f.replace(/\.(cbz|cbr|zip|rar|pdf|epub)$/i, '');
            rows.push([newBookId(), id, srcName, rel, read.number, root === DL_ROOT ? ownFileTitle(stem) : stem,
              st ? Math.floor(st.mtimeMs) : 0, root, rule, read.end, firstSeen]);
            nBooks++;
          }
          // Conflict on (root, file) for the same reason: an existing book keeps its id, and the same
          // relative path under a different root is a different book rather than a collision.
          //
          // pruned_at is cleared here because this loop only ever runs for a file that IS on disk. The
          // read-chapter cleanup marks a row to say "the bytes are gone and we are not fetching them
          // again" (lib/chapterCleanup.ts); a file back under that path -- re-copied by hand, restored from
          // a backup, pulled down again -- makes that claim false, and a stale mark would leave the chapter
          // showing as removed while it sits there readable.
          //
          // short_confirmed_at survives a rescan that found the SAME file and is cleared when the mtime
          // moved. The stamp means "this one-or-two-page chapter has been proven to be what the sources
          // hold" (lib/repair.ts, and the column note in lib/migrate.ts), and a scan is the one thing that
          // runs over every chapter every time: clearing it unconditionally would un-confirm the whole
          // library on the next scan and hand the Health page back its fourteen findings. A file whose
          // mtime changed is a different file, though -- a refetch, a hand-copied replacement -- and the
          // proof was about the bytes that are no longer there.
          // Reintroduce by dropping the CASE (always NULL): "a scan that finds the same file leaves a
          // confirmed-short chapter confirmed" in repair.int.test.ts reads null.
          //
          // name_rule is written by the INSERT alone: a row keeps the rule it was born with (see NEW FILES ONLY above).
          //
          // The fingerprint goes with the mtime too (v0.55.7, #150), as restampBook (lib/partial.ts) clears it for a
          // file it rewrote: it is a hash of the bytes, and a file whose mtime moved is other bytes -- a chapter
          // replaced by hand, or one the backfill read while it was still being unpacked and stamped as unreadable
          // (fp_at is never retried) or as half a chapter. Kept, Rescan everything could never pair the file once it
          // moved. Cleared, the next pass reads it again; the count below arms that pass. Reintroduce by dropping the
          // four CASEs: "a file whose mtime moved is fingerprinted again" in scan.int.test.ts reads the old fingerprint.
          //
          // So does the page count's stamp (v0.72.0): `pages_checked_at` says the nightly count opened THIS file, and with
          // `pages = 0` it is what Health's Chapter files card lists (lib/healthFiles.ts). A file whose mtime moved -- a
          // Fetch again that landed, a copy replaced by hand -- is counted again the next night, and leaves the card now.
          // Only rows still at 0 pages are ever counted (lib/repair.ts stepCount), so clearing it on any other row changes
          // nothing. Reintroduce by dropping the CASE: "a file whose mtime moved is counted again" in scan.int.test.ts.
          // ⚠️ In batches (#509): Postgres takes at most 65,535 parameters in one statement, and 11 a chapter put a folder of
          // 5,958 chapters past it -- the whole folder was skipped on every scan. 2,000 rows is 22,000 parameters. Same
          // transaction, so a folder is still all or nothing. Reintroduce by sending every row in one statement:
          // "persistScan: a folder of 6,000 chapters is indexed" in scan.int.test.ts finds the folder skipped.
          for (let at = 0; at < rows.length; at += BOOK_INSERT_ROWS) {
            const batch = rows.slice(at, at + BOOK_INSERT_ROWS);
            const params = batch.flat();
            const tuples = batch.map((_, r) => `(${Array.from({ length: 11 }, (_, c) => `$${r * 11 + c + 1}`).join(',')})`);
            const [up] = await qq<{ unprinted: number }>(
              `WITH up AS (
                 INSERT INTO lib_books (id, series_id, source, file, number, title, mtime, root, name_rule, number_end, created_at) VALUES ${tuples.join(',')}
                 ON CONFLICT (root, file) DO UPDATE SET series_id=EXCLUDED.series_id, number=EXCLUDED.number, number_end=EXCLUDED.number_end,
                   title=EXCLUDED.title, mtime=EXCLUDED.mtime, updated_at=now(), pruned_at=NULL,
                   short_confirmed_at = CASE WHEN lib_books.mtime <> EXCLUDED.mtime THEN NULL ELSE lib_books.short_confirmed_at END,
                   fingerprint = CASE WHEN lib_books.mtime <> EXCLUDED.mtime THEN NULL ELSE lib_books.fingerprint END,
                   fp_kind = CASE WHEN lib_books.mtime <> EXCLUDED.mtime THEN NULL ELSE lib_books.fp_kind END,
                   fp_at = CASE WHEN lib_books.mtime <> EXCLUDED.mtime THEN NULL ELSE lib_books.fp_at END,
                   size = CASE WHEN lib_books.mtime <> EXCLUDED.mtime THEN NULL ELSE lib_books.size END,
                   pages_checked_at = CASE WHEN lib_books.mtime <> EXCLUDED.mtime THEN NULL ELSE lib_books.pages_checked_at END
                 RETURNING fp_at)
               SELECT count(*) FILTER (WHERE fp_at IS NULL)::int AS unprinted FROM up`,
              params,
            );
            unprinted += up?.unprinted ?? 0;
          }

          // Set the cover AFTER the books exist. It used to be computed by hashing the first chapter's path,
          // which only worked while ids were a pure function of the path -- now it would dangle, and a
          // dangling cover_book_id takes out every cover and backdrop in the product.
          //
          // The lowest LIVE chapter, not the lowest row: every thumbnail falls back to the cover chapter's
          // first page, and a tombstone (lib/chapterCleanup.ts) has no first page. The cleanup itself vetoes
          // the cover chapter, but an admin's manual delete does not, and mergeSeries picks the same way.
          await qq(
            `UPDATE lib_series SET cover_book_id = (
               SELECT id FROM lib_books WHERE series_id = $1 ORDER BY (pruned_at IS NOT NULL), number ASC, file ASC LIMIT 1
             ) WHERE id = $1`,
            [id],
          );
          return id;
        });
        // A local-art failure never loses an indexed chapter or changes provider artwork.
        await refreshLocalSeriesArt(seriesId, root, folderRel, root === DL_ROOT ? 1 : 0)
          .catch(e => console.warn('[scan] local artwork:', String((e as Error)?.message || e).slice(0, 120)));
        if (root === DL_ROOT) refusals.delete(folderRel);
      } catch (e) {
        skippedTotal++;
        const error = String((e as Error)?.message || e).slice(0, 300);
        if (skipped.length < SKIPS_KEPT) skipped.push({ root: root === DL_ROOT ? 'downloads' : 'library', folder: folderRel, error });
        if (root === DL_ROOT) refusals.set(folderRel, error);
        console.warn(`[scan] skipped ${root}/${folderRel}: ${error}`);
      }
    }
  }
  endTurn();
  progress!.phase = 'finishing';
  // Best effort, like everything after the folders: every folder is already committed, and one series row this
  // UPDATE cannot write (a lock, a constraint) must not throw the whole scan away at its last step -- the report
  // below would never be written, and the Health page would go on describing the scan before.
  await q(`UPDATE lib_series s SET books_count = c.n, latest_mtime = COALESCE(c.mt, 0)
           FROM (SELECT series_id, count(*) AS n, max(mtime) AS mt FROM lib_books GROUP BY series_id) c WHERE c.series_id = s.id`)
    .catch((e) => console.warn(`[scan] chapter counts not refreshed: ${(e as Error)?.message || e}`));
  // A chapter that has landed is no longer a failure. Cheap: the ledger only ever holds what is still missing. A file
  // holding a range (lib/chapterRanges.ts) lands every chapter in it. Reintroduce `b.number = f.number`: "a range
  // landing clears every failure it holds" in chapterRanges.int.test.ts finds 3 still on the ledger.
  await q(`DELETE FROM chapter_failures f USING lib_books b WHERE b.series_id = f.series_id AND ${holdsRaw('b', 'f.number')}`).catch(() => {});
  // The same "a chapter has landed" moment for a reader's marks (#69): a number somebody ticked read while
  // this server did not hold it becomes ordinary progress on the row that now exists, then the mark goes.
  // Here because this is the only place a lib_books row is ever minted, so the only place a number stops
  // being a ghost. ⚠️ lib/listingProgress stamps it strictly before the file's mtime -- now() would make the
  // read-chapter cleanup delete what the sweep just fetched. Best effort, like the ledger above: a scan must
  // never fail over it, and the marks keep until the next scan.
  await reconcileListingProgress().catch((e) => console.warn('[scan] listing marks not reconciled:', (e as Error).message));
  // Files with no fingerprint yet: read them while they are where the scan found them (the hook's note).
  if (unprinted) for (const fn of unprintedHooks) { try { fn(unprinted); } catch { /* a timer is not worth a scan */ } }
  const ms = Date.now() - t0;
  const loud = walkIssues.filter((i) => !QUIET_WALK.has(i.reason));
  const meeting = walks.find((w) => w.met !== undefined);
  // A restricted pass is not the library's report: the last full pass is what the Health page and the Tasks row
  // describe.
  if (!only.length) {
    lastFailure = null;
    lastScan = {
      at: new Date().toISOString(), startedAt: new Date(t0).toISOString(), series: seenFolders.size, books: nBooks, ms, skipped, skippedTotal,
      walk: [...loud, ...walkIssues.filter((i) => QUIET_WALK.has(i.reason))].slice(0, SKIPS_KEPT),
      walkTotal: walkIssues.length, walkProblems: loud.length,
      sharedIds: walks.reduce((n, w) => n + w.sharedIds, 0), removed,
      ...(meeting ? { nested: { root: meeting.label, folder: meeting.met! } } : {}),
    };
    if (loud.length) console.warn(`[scan] ${loud.length} folder(s) or file(s) were left out by the walk; Admin → Health → Library scan lists them`);
    if (skippedTotal) console.warn(`[scan] ${skippedTotal} folder(s) could not be indexed; Admin → Health → Library scan lists them`);
  }
  // A folder asked for after the last turn -- during the finishing above -- is still in `wanted`: the follow-up that
  // persistScan's finally starts takes it.
  return { series: seenFolders.size, books: nBooks, ms, skipped: skippedTotal };
}

/**
 * The number setBookDates and setBookMeta match a landing to, as SQL over `lib_books b` and `lib_series s`: the raw
 * lib_books.number (see setBookDates for why), except on a series numbered by posting order (#116) or by its chapter
 * titles (#379), where it is the override-aware one. There a book in a root the renumber could not rename keeps the SOURCE's number as its
 * raw number (another post's, now) and its own post's in book_overrides (lib/numbering.ts); matched raw, the
 * landing of post 2 re-stamped the read-only post 21 with post 2's chapter id, name, group and date -- and the
 * chapter id is the evidence every later remap trusts first (#116 review). Reintroduce the raw match: "a chapter in
 * a root the server cannot rename in moves by override" in numbering.int.test.ts finds post 21 stamped as post 2.
 * Both stamps also pass over a file holding a range (lib/chapterRanges.ts): one chapter landing is not the seven a
 * `Batman 01-07` file holds, and its start's date, group or name would mislabel the other six. Reintroduce by dropping
 * the range test: "a landing stamps the chapter it is, never a range file" in chapterRanges.int.test.ts finds the
 * file stamped with chapter 1's group.
 */
const BOOK_NUMBER = `(CASE WHEN s.numbering IN ('posting_order', 'titles')
  THEN COALESCE((SELECT o.number FROM book_overrides o WHERE o.book_id = b.id), b.number) ELSE b.number END)`;

/**
 * Stamp source release dates onto a series' books (matched by chapter number). Called after persistScan by the
 * add flow and the updater — the scanner itself never touches published_at, so stamps survive rescans.
 */
export async function setBookDates(folder: string, chapters: { number: number; publishedAt?: string }[]): Promise<void> {
  const dated = chapters.filter((c) => c.publishedAt && Number.isFinite(c.number));
  if (!dated.length) return;
  const values: string[] = [];
  const params: any[] = [folder];
  for (const c of dated) {
    params.push(c.number, c.publishedAt);
    values.push(`($${params.length - 1}::real, $${params.length}::timestamptz)`);
  }
  // Matches the RAW lib_books.number on purpose, never the override. These numbers came from the source's
  // own chapter list and line up with what was parsed out of the filename it gave us. A manual correction
  // is about how a chapter is presented to the reader, not about which remote chapter this file is, so
  // honouring it here would stop release dates matching at all.
  // ⚠️ Except under posting order (#116, BOOK_NUMBER): there the numbers are posts', and a book the renumber could
  // not rename keeps its raw number with its post's in the override.
  await q(
    `UPDATE lib_books b SET published_at = v.p
     FROM (VALUES ${values.join(',')}) AS v(n, p), lib_series s
     WHERE s.folder = $1 AND b.series_id = s.id AND ${BOOK_NUMBER} = v.n AND NOT ${isRange('b')} AND b.published_at IS DISTINCT FROM v.p`,
    params,
  );
}

// chapterName lives in lib/naming.ts, beside numFromName, so the pure numbering logic (lib/postingOrder.ts) can
// read a chapter's name without importing the database. Re-exported so its importers are unchanged.
export { chapterName };

/**
 * Stamp which group released the file on disk, and which adapter it came from, onto a series' books.
 *
 * Takes only the chapters that LANDED in this run, never the whole listing. The listing's chosen copy for
 * a number can change from one sweep to the next (a preferred group catches up, a block is added), and
 * stamping every listed number would relabel a file already on disk from group A as group B the moment
 * the choice moved -- while the file itself stayed A's. Same RAW-number match as setBookDates, for the
 * same reason: these numbers are the source's, not the override's -- and the same exception for a series numbered
 * by posting order (BOOK_NUMBER), whose numbers are its posts'.
 *
 * `missing` is the 1-based list of placeholder pages when the chapter was saved partial (lib/partial.ts),
 * and its absence writes NULL: a complete copy landing over a partial one -- a refetch, the completion
 * pass falling through to another source -- clears the mark in the same stamp that records who wrote it.
 *
 * `title` is what the source called the chapter. Its name (chapterName, lib/naming.ts) goes to `chapter_name`
 * -- never to `title`, which is the filename's -- and only when there is one, so a copy whose source says only
 * "Chapter 12" never replaces a name an earlier copy supplied.
 *
 * `chapterId` is the source chapter the file was written from (v0.49.0, #116): `source_chapter_id`, the one
 * piece of evidence that says exactly which post a file is when a source's numbers change under it (a
 * renumber by posting order, its undo, an extension setting flipped). Before it, every such remap had to
 * infer the post from the file's name or date. Absent leaves the stamp as it was.
 */
export async function setBookMeta(folder: string, landed: Array<{ number: number; scanlator?: string; source?: string; missing?: number[]; title?: string; chapterId?: string }>): Promise<void> {
  const rows = landed.filter((c) => Number.isFinite(c.number));
  if (!rows.length) return;
  const values: string[] = [];
  const params: any[] = [folder];
  for (const c of rows) {
    params.push(c.number, c.scanlator ?? null, c.source ?? null, c.missing?.length ? c.missing : null, chapterName(c.title, c.number), c.chapterId ?? null);
    values.push(`($${params.length - 5}::real, $${params.length - 4}::text, $${params.length - 3}::text, $${params.length - 2}::int[], $${params.length - 1}::text, $${params.length}::text)`);
  }
  await q(
    // An own name replaces a borrowed one (lib/borrowNames.ts), and takes its donor mark with it. A file that landed
    // is in its source's language (v0.62.0: every MangaDex adapter lists its own alone), so a language the row kept
    // for the file it replaces goes (migrate.ts, lib_books.lang).
    `UPDATE lib_books b SET scanlator = v.grp, source_id = v.src, missing_pages = v.miss,
            chapter_name = COALESCE(v.name, b.chapter_name),
            chapter_name_source = CASE WHEN v.name IS NOT NULL THEN NULL ELSE b.chapter_name_source END,
            source_chapter_id = COALESCE(v.cid, b.source_chapter_id),
            lang = NULL
     FROM (VALUES ${values.join(',')}) AS v(n, grp, src, miss, name, cid), lib_series s
     WHERE s.folder = $1 AND b.series_id = s.id AND ${BOOK_NUMBER} = v.n AND NOT ${isRange('b')}
       AND (b.scanlator IS DISTINCT FROM v.grp OR b.source_id IS DISTINCT FROM v.src
            OR b.missing_pages IS DISTINCT FROM v.miss
            OR (v.name IS NOT NULL AND b.chapter_name IS DISTINCT FROM v.name)
            OR (v.cid IS NOT NULL AND b.source_chapter_id IS DISTINCT FROM v.cid)
            OR b.lang IS NOT NULL)`,
    params,
  );
}

