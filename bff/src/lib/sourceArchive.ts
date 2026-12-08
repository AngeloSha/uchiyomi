// A chapter a source serves as one finished archive (SourceAdapter.archive): the one archive this server downloads from
// the internet and stores as a chapter, so the one that is read as hostile.
//
// ⚠️ The first version handed the downloaded buffer to adm-zip and listed its entries, and the project keeps adm-zip
// only on the premise that it never reads an archive it did not write (zipExtractionGuard.test.ts:
// CVE-2026-77301 allocates whatever uncompressed size a header declares). It also held the whole download in memory,
// and stored whatever the archive named: a `../` path, a symlink, any number of entries. The archive is now read the
// way library.ts reads every other one, with node-stream-zip from a file on disk, and refused before anything is copied
// unless it is a plain zip of regular files within the caps in archiveCaps.ts. A refusal is the chapter's failure: the
// source answered, with an archive this server will not store (lib/downloader.ts fetchArchive).
// Reintroduce by dropping a check below: "an archive entry that is not a plain relative file is refused" in
// archiveChapter.int.test.ts finds that entry stored.
import { close, open } from 'node:fs';
import { promisify } from 'node:util';
import { MAX_ARCHIVE_BYTES, MAX_ARCHIVE_ENTRIES, MAX_PAGE_BYTES, EntryTooLarge, zipEntryCapped } from './archiveCaps';
import { zipPageNames } from './library';
import { PARTIAL_MANIFEST } from './partial';
// eslint-disable-next-line @typescript-eslint/no-require-imports
const StreamZip = require('node-stream-zip');

const openFd = promisify(open);
const closeFd = promisify(close);

/** The archive is not one this server stores. The chapter failed; the source is not to blame. */
export class ArchiveRefused extends Error {}

/** The part of a node-stream-zip entry this reads. */
interface ZipEntry {
  name: string;
  isDirectory: boolean;
  size: number;
  method: number;
  attr: number;
  encrypted: boolean;
}

const S_IFMT = 0o170000;
const S_IFREG = 0o100000;
const S_IFDIR = 0o040000;
/** What the scan reads as a chapter's ComicInfo (library.ts): every one of them is the downloader's to write. */
const COMICINFO = /comicinfo\.xml$/i;
const MIB = (n: number) => `${Math.round(n / 2 ** 20)} MiB`;
/** An entry name as a log or the failure ledger may show it: quoted, control characters escaped, clipped. */
const shown = (name: string) => JSON.stringify(String(name).slice(0, 80));

/**
 * Can `name` be stored inside the CBZ as it is: relative, `/` only, every segment a real name. No `..` or `.`
 * segment, no empty one, no leading `/`, no drive letter, no backslash (a separator to a Windows reader) and no NUL or
 * other control character. A directory's one trailing `/` is its own.
 */
export function safeEntryName(name: string, directory = false): boolean {
  if (typeof name !== 'string' || !name || name.length > 1024) return false;
  // eslint-disable-next-line no-control-regex
  if (/[\x00-\x1f\x7f\\]/.test(name) || name.startsWith('/') || /^[a-z]:/i.test(name)) return false;
  const path = directory ? name.replace(/\/$/, '') : name;
  return path.split('/').every((part) => part !== '' && part !== '.' && part !== '..');
}

/** A sidecar's name: one plain file at the archive's root, `api.json`. Not hidden, not a path. */
const SIDECAR_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;

/**
 * May a pack add a sidecar under `name`. One plain file name, and not one the library reads for itself: a page
 * (counted, and served as one), a ComicInfo or the partial-chapter manifest (lib/partial.ts).
 */
export function safeSidecarName(name: unknown): name is string {
  return typeof name === 'string' && SIDECAR_NAME.test(name)
    && !COMICINFO.test(name) && name !== PARTIAL_MANIFEST
    && zipPageNames({ [name]: { isDirectory: false } }).length === 0;
}

/** Refuse one entry as the central directory names it, before its data is anything but a claim. */
function checkEntry(e: ZipEntry): void {
  if (!safeEntryName(e.name, e.isDirectory)) throw new ArchiveRefused(`archive entry ${shown(e.name)} is not a plain relative path`);
  // The high half of the external attributes is a Unix mode when the archive was made on Unix. A file type there that
  // is not a regular file (or a directory, for a directory entry) is a symlink, a device or a FIFO: never a page, and
  // a symlink is what an extracting reader follows out of its folder. No type at all is a DOS-made archive.
  const type = ((e.attr >>> 16) & S_IFMT) >>> 0;
  if (type && type !== (e.isDirectory ? S_IFDIR : S_IFREG)) throw new ArchiveRefused(`archive entry ${shown(e.name)} is a link or other special file`);
  if (e.encrypted) throw new ArchiveRefused(`archive entry ${shown(e.name)} is encrypted`);
  if (e.method !== 0 && e.method !== 8) throw new ArchiveRefused(`archive entry ${shown(e.name)} uses compression method ${e.method}`);
  if (!(Number(e.size) <= MAX_PAGE_BYTES)) throw new ArchiveRefused(`archive entry ${shown(e.name)} is over ${MIB(MAX_PAGE_BYTES)}`);
}

export interface SourceArchive {
  /** The entries to store, in the archive's order: every file but a ComicInfo and a partial manifest. */
  names: string[];
  /** The pages among them, counted the way the scan counts them. */
  pages: number;
  /** One entry, inflated, refused (ArchiveRefused) past `cap` bytes; never past MAX_PAGE_BYTES. */
  read(name: string, cap: number): Promise<Buffer>;
  /** Closes the downloaded file: the caller's to call however the copy ends. A second call does nothing. */
  close(): Promise<void>;
}

/**
 * Open the downloaded archive at `file` and refuse it (ArchiveRefused) unless it is one to store: at most
 * MAX_ARCHIVE_ENTRIES entries, each a regular file or directory under a safe name, no name twice, each within
 * MAX_PAGE_BYTES and all of them within MAX_ARCHIVE_BYTES as declared. Nothing is inflated here; `read` counts the
 * bytes as they inflate, because a declared size is the archive's own claim.
 */
export async function openSourceArchive(file: string): Promise<SourceArchive> {
  // ⚠️ Our own descriptor, closed by us. node-stream-zip's close() waits for an open that succeeded, so an archive it
  // refused (a bad header, one of the refusals below) would leave its descriptor open: a leak per bad download, and on
  // Windows a temp file that cannot be deleted. For the same reason zip.close() is never called: it would close this
  // descriptor a second time.
  const fd = await openFd(file, 'r');
  let closed = false;
  const done = async () => { if (!closed) { closed = true; await closeFd(fd); } };
  try {
    const zip = new StreamZip.async({ fd });
    let seen = 0;
    // Checked as each central directory record is read, and thrown from here, which node-stream-zip turns into the
    // open's own failure: the parse stops at the first bad entry, and at MAX_ARCHIVE_ENTRIES + 1 rather than after a
    // crafted directory has become millions of objects.
    zip.on('entry', (e: ZipEntry) => {
      if (++seen > MAX_ARCHIVE_ENTRIES) throw new ArchiveRefused(`archive has more than ${MAX_ARCHIVE_ENTRIES} entries`);
      checkEntry(e);
    });
    let entries: Record<string, ZipEntry>;
    try {
      entries = await zip.entries();
    } catch (e) {
      if (e instanceof ArchiveRefused) throw e;
      throw new ArchiveRefused(`not a readable zip archive (${String((e as Error)?.message || e).slice(0, 120)})`);
    }
    // One record per name: a second `001.png` (or a `__proto__`) is not in the map, and which copy a reader would
    // serve is anybody's guess.
    if (Object.keys(entries).length !== seen) throw new ArchiveRefused('archive names an entry twice');
    let declared = 0;
    for (const e of Object.values(entries)) declared += Number(e.size);
    if (!(declared <= MAX_ARCHIVE_BYTES)) throw new ArchiveRefused(`archive is over ${MIB(MAX_ARCHIVE_BYTES)} uncompressed`);
    // Directories are left out (a file's path carries its folder), and so is every name the downloader writes itself:
    // the ComicInfo, whatever its case, and a partial manifest, which would have the library fill "holes" in a chapter
    // that arrived whole.
    const names = Object.keys(entries).filter((n) => !entries[n].isDirectory && !COMICINFO.test(n) && n !== PARTIAL_MANIFEST);
    return {
      names,
      pages: zipPageNames(entries).length,
      read: async (name, cap) => {
        try {
          return await zipEntryCapped(zip, name, Math.min(cap, MAX_PAGE_BYTES));
        } catch (e) {
          // Past the declared size it claimed (an entry whose sizes are left to a data descriptor goes unverified).
          if (e instanceof EntryTooLarge) {
            throw new ArchiveRefused(cap < MAX_PAGE_BYTES ? `archive is over ${MIB(MAX_ARCHIVE_BYTES)} uncompressed` : `archive entry ${shown(name)} is over ${MIB(MAX_PAGE_BYTES)}`);
          }
          throw new ArchiveRefused(`archive entry ${shown(name)} could not be read (${String((e as Error)?.message || e).slice(0, 120)})`);
        }
      },
      close: done,
    };
  } catch (e) {
    await done().catch(() => {});
    throw e;
  }
}
