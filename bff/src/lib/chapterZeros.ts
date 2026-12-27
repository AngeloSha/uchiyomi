// "Leading zeros in chapter files" (Admin -> Settings, off by default; v0.116.0, #492): e-readers and other apps sort by
// the letters of a name, so `Chapter 10` came before `Chapter 2`. On, chapters are saved as `Chapter 0002.cbz`, and the
// ones already downloaded are renamed to match; off, they get their plain names back.
//
// ⚠️ Only the downloader's own names, only in the download folder. A file of the owner's is never renamed: /library is
// not touched, and neither is any name that is not exactly one of ours (lib/chapterFile.ts).
//
// The file and its row move together, because reading progress hangs on the row and a scan that met the new name first
// would make a second one. So, for each series: no scan runs (withScansHeld), nobody else writes in the folder
// (claimWriterFolders, the mark every writer honours), and the rows change in one transaction that puts the files back if
// it fails. A crash in between leaves files at their new names and rows at the old: the pass is still marked unfinished,
// runs again at the next start -- before any scan, the first sweep is minutes away -- and moves those rows alone.
import { readdir } from 'fs/promises';
import { posix } from 'path';
import { q, one, tx } from './db';
import { DL_ROOT, withScansHeld } from './library';
import { containedPath } from './fsGuard';
import { REFETCH_BAK, renameRetry } from './fsAtomic';
import { claimWriterFolders } from './bulkNewest';
import { folderBusy, onRenumbered } from './numbering';
import { runsInside } from './updater';
import { runtime } from './runtime';
import { renamedTo } from './chapterFile';

type Log = { info(m: string): void; warn(m: string): void };
const RETRY_MS = 60_000;

interface Row { id: string; file: string; pruned: boolean }
interface Move { id: string; from: string; to: string; disk: boolean }

/** Test seam: throws after the files moved and before the rows commit. */
export const chapterZeroHooks: { beforeCommit?: () => void } = {};

/**
 * What can be renamed among one folder's rows, given the names on its disk (`null` when the folder is not there).
 *
 * Skipped: a name already on disk or in the library (never overwritten); a live chapter whose file is at neither name --
 * a drive that is not mounted looks exactly like that, and its files come back under their old names; a deleted chapter
 * with a set-aside copy waiting to be put back at its old name. Reintroduce by moving a live row without its file: "a
 * chapter whose file is not there keeps its name" in chapterZeros.int.test.ts.
 */
export function planNames(rows: readonly Row[], onDisk: ReadonlySet<string> | null, zeros: boolean): Move[] {
  const taken = new Set(rows.map((r) => r.file));
  const moves: Move[] = [];
  for (const r of rows) {
    const base = posix.basename(r.file);
    const next = renamedTo(base, zeros);
    if (!next) continue;
    const to = posix.join(posix.dirname(r.file), next);
    if (taken.has(to)) continue;
    const old = !!onDisk?.has(base);
    const done = !!onDisk?.has(next);
    if (old && done) continue;
    if (!old && !done && (!r.pruned || onDisk?.has(base + REFETCH_BAK))) continue;
    taken.add(to);
    moves.push({ id: r.id, from: r.file, to, disk: old });
  }
  return moves;
}

async function namesIn(folder: string): Promise<Set<string> | null | 'unreadable'> {
  const abs = containedPath(DL_ROOT, folder);
  if (!abs) return 'unreadable';
  try { return new Set(await readdir(abs)); } catch (e) {
    return (e as NodeJS.ErrnoException)?.code === 'ENOENT' ? null : 'unreadable';
  }
}

/** One series. Its files and rows move together or not at all. */
async function renameSeries(seriesId: string, zeros: boolean): Promise<number> {
  return withScansHeld(async () => {
    const done: Array<{ from: string; to: string }> = [];
    try {
      return await tx(async (qq) => {
        const rows = await qq<Row>(
          'SELECT id, file, pruned_at IS NOT NULL AS pruned FROM lib_books WHERE series_id = $1 AND root = $2 ORDER BY file FOR UPDATE', [seriesId, DL_ROOT]);
        const byFolder = new Map<string, Row[]>();
        for (const r of rows) {
          const dir = posix.dirname(r.file);
          byFolder.set(dir, [...(byFolder.get(dir) ?? []), r]);
        }
        const moves: Move[] = [];
        for (const [dir, list] of byFolder) {
          const names = await namesIn(dir);
          if (names !== 'unreadable') moves.push(...planNames(list, names, zeros));
        }
        // A row of another series can hold the name too: (root, file) is unique across the library.
        const held = new Set((await qq<{ file: string }>('SELECT file FROM lib_books WHERE root = $1 AND file = ANY($2)', [DL_ROOT, moves.map((m) => m.to)])).map((r) => r.file));
        const free = moves.filter((m) => !held.has(m.to));
        if (!free.length) return 0;
        for (const m of free) {
          if (!m.disk) continue;
          const from = containedPath(DL_ROOT, m.from);
          const to = containedPath(DL_ROOT, m.to);
          if (!from || !to) throw new Error(`"${m.from}" is not inside the download folder`);
          await renameRetry(from, to);
          done.push({ from, to });
        }
        chapterZeroHooks.beforeCommit?.();
        // The title stays: it never carries the zeros (lib/library.ts reads it through ownFileTitle).
        await qq(`UPDATE lib_books b SET file = v.f FROM (SELECT unnest($1::text[]) AS id, unnest($2::text[]) AS f) v WHERE b.id = v.id`,
          [free.map((m) => m.id), free.map((m) => m.to)]);
        return free.length;
      });
    } catch (e) {
      for (const d of done.reverse()) {
        await renameRetry(d.to, d.from).catch((x) => console.warn(`[names] could not put back "${d.from}": ${(x as Error)?.message || x}`));
      }
      throw e;
    }
  });
}

/** Series holding a file whose name does not read the way the switch says. The cheap half of planNames, in SQL. */
const waiting = (zeros: boolean) => q<{ id: string; folder: string }>(
  `SELECT DISTINCT s.id, s.folder FROM lib_books b JOIN lib_series s ON s.id = b.series_id
    WHERE b.root = $1 AND s.renumber_plan IS NULL AND b.file ~ $2 ORDER BY s.folder`,
  [DL_ROOT, zeros ? '/Chapter (0|[1-9][0-9]{0,2})([.][0-9]+)?[.]cbz$' : '/Chapter 0[0-9]{3}([.][0-9]+)?[.]cbz$']);

const occupied = () => runtime.updating || runtime.repairing || runtime.stopping;

/**
 * Rename what the switch asks for. `busy` series are left for the next try; a series that fails (a read-only disk) is
 * said in the log and left as it was, readable under the name it has.
 */
export async function alignChapterZeros(log?: Log): Promise<{ renamed: number; busy: number; failed: number }> {
  const out = { renamed: 0, busy: 0, failed: 0 };
  const want = await one<{ zeros: boolean; pending: boolean }>('SELECT chapter_zeros AS zeros, chapter_zeros_pending AS pending FROM server_settings WHERE id = 1');
  // ⚠️ Off and never on: nothing here is ours to change. A `Chapter 0005.cbz` somebody put there keeps its name.
  if (!want || (!want.zeros && !want.pending)) return out;
  for (const s of await waiting(want.zeros)) {
    if (occupied()) { out.busy++; continue; }
    const claim = claimWriterFolders([s.folder], folderBusy, () => runsInside(s.id) > 0);
    if (!claim) { out.busy++; continue; }
    try { out.renamed += await renameSeries(s.id, want.zeros); } catch (e) {
      out.failed++;
      log?.warn(`chapter names: ${s.folder}: ${(e as Error)?.message || e}`);
    } finally { claim.release(); }
  }
  // Finished for THIS answer only: a switch flipped back while it ran has its own pass to do.
  if (!out.busy && !out.failed) {
    await q('UPDATE server_settings SET chapter_zeros_pending = false WHERE id = 1 AND chapter_zeros = $1', [want.zeros]);
  }
  if (out.renamed) log?.info(`chapter names: ${out.renamed} files renamed${out.busy ? `, ${out.busy} series busy` : ''}`);
  return out;
}

let running = false;
let again = false;
let timer: NodeJS.Timeout | null = null;

/** Start a pass in the background, one at a time; asked for during one, another follows it. Busy series are tried again. */
export function kickChapterZeros(log?: Log): void {
  if (running) { again = true; return; }
  if (timer) { clearTimeout(timer); timer = null; }
  running = true;
  void alignChapterZeros(log)
    .then((r) => r.busy > 0, (e) => { log?.warn(`chapter names: ${(e as Error)?.message || e}`); return false; })
    .then((retry) => {
      running = false;
      if (again) { again = false; kickChapterZeros(log); } else if (retry && !runtime.stopping) {
        timer = setTimeout(() => { timer = null; kickChapterZeros(log); }, RETRY_MS);
        timer.unref();
      }
    });
}

/** At start: finish a pass a restart cut short, and follow every renumber, which writes plain names (lib/postingOrder.ts). */
export function startChapterZeros(log?: Log): void {
  onRenumbered(() => kickChapterZeros(log));
  kickChapterZeros(log);
}
