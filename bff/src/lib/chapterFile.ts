// The two names a chapter this server downloaded can have: `Chapter 5.cbz`, and `Chapter 0005.cbz` with "Leading zeros in
// chapter files" on (v0.116.0, #492). Pure, so the downloader and everything that asks "is this file ours?" share one rule.
//
// ⚠️ Whatever the switch says, BOTH names are ours. The switch only decides what a new file is called and what
// lib/chapterZeros.ts renames to: a file still waiting for its rename must stay repairable, and a chapter fetched again
// must land on the row that carries its reading progress.
import { posix } from 'path';

/** Four digits: a library here has series past chapter 3,000, and three would sort 1000 before 999 again. */
export const ZEROS = 4;

/** `5` -> `0005`, `84.3` -> `0084.3`. A negative number, or one already that long, is left as it is. */
export function padNumber(spelled: string): string {
  const m = /^(\d+)(\.\d+)?$/.exec(spelled);
  return m ? m[1].padStart(ZEROS, '0') + (m[2] ?? '') : spelled;
}

/** Both names chapter `number` can have in `folder`: the plain one first. The same string twice when they agree. */
export const chapterFileNames = (folder: string, number: number): [plain: string, zeros: string] =>
  [posix.join(folder, `Chapter ${number}.cbz`), posix.join(folder, `Chapter ${padNumber(String(number))}.cbz`)];

/** Is `file` (as lib_books stores it) the downloader's own file for chapter `number` of `folder`, under either name? */
export const isOwnChapterFile = (file: string, folder: string, number: number): boolean =>
  chapterFileNames(folder, number).includes(file);

/** Does this base name carry our zeros: `Chapter 0005.cbz`, never `Chapter 005.cbz` or `Chapter 1000.cbz`. */
const PADDED = new RegExp(String.raw`^Chapter (0\d{${ZEROS - 1}})(\.\d+)?(\.cbz)?$`);
const PLAIN = new RegExp(String.raw`^Chapter (0|[1-9]\d{0,${ZEROS - 2}})(\.\d+)?\.cbz$`);

/** The base name with or without its zeros, or null when it already reads that way or is not a name of ours. */
export function renamedTo(base: string, zeros: boolean): string | null {
  const m = (zeros ? PLAIN : PADDED).exec(base);
  if (!m) return null;
  return `Chapter ${zeros ? m[1].padStart(ZEROS, '0') : String(Number(m[1]))}${m[2] ?? ''}.cbz`;
}

/** A file's title in the download folder: the zeros are for sorting files, and readers go on seeing `Chapter 5`. */
export function ownFileTitle(stem: string): string {
  const m = PADDED.exec(stem);
  return m && !m[3] ? `Chapter ${Number(m[1])}${m[2] ?? ''}` : stem;
}
