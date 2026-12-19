import { one } from '../db';
import { installedSize, stopEngine } from './engine';
import { PIPELINE_VERSION, recordFailure, translatePage } from './pages';

/**
 * The pages waiting to be translated, one at a time: a page is a CPU's worth of work for several seconds, and two at
 * once would only make both slower. The reader asks for a chapter from the page it is on (POST
 * /api/books/:id/translations); the newest ask goes first, so whatever is open now is what gets done.
 *
 * #519: a chapter can also be translated ahead of time, from the series page (POST /api/series/:id/translations). Those
 * asks wait BEHIND every reader's, oldest first (the chapters in the order they were asked for), through the same one
 * page at a time and the same stored translations, so a chapter opened later shows its pages translated at once. They
 * can be cancelled; a reader's ask for the same chapter takes it over.
 *
 * `all` (#519, opt-in): "Also translate text outside speech bubbles". Its translations are stored under their own
 * engine key (`<key>-all`), never mixed with the default ones: the same page reads differently in the two modes.
 */

/** A translate-ahead ask: who asked (the one who may cancel it, with an admin), for which series, and its page count. */
export interface Ahead { by: string; seriesId: string; total: number }
interface Want { bookId: string; lang: string; all: boolean; pages: number[]; at: number; ahead?: Ahead }
const wants = new Map<string, Want>();
/** At most this many chapters wait to be translated ahead, server-wide: a household's asks, not a whole library's. */
export const AHEAD_MAX = 60;
const wantKey = (bookId: string, lang: string, all = false) => `${bookId}:${lang}${all ? ':all' : ''}`;
/** The worker, while it runs: one at a time. */
let loop: Promise<void> | null = null;
/** Asks in order: the newest goes first. */
let seq = 0;
/** The chapter (book:lang) whose page is being translated right now. */
let working: string | null = null;
/** Why the queue stopped short of its pages (no free memory, engine missing): shown in the reader and in Settings. */
let problem: string | null = null;

export async function translateOn(): Promise<boolean> {
  const r = await one<{ on: boolean }>('SELECT translate_pages AS "on" FROM server_settings WHERE id = 1').catch(() => null);
  return !!r?.on;
}

/** What each stored translation is keyed by: the model it was made with and the pipeline's version. */
export async function engineKey(all = false): Promise<string | null> {
  const size = await installedSize();
  if (size === undefined) return null;
  return `${size ?? 'ext'}-v${PIPELINE_VERSION}${all ? '-all' : ''}`;
}

export const queueProblem = () => problem;
/** The pages of a chapter still to come, the one being translated now included (the reader keeps asking until it is in). */
export const pagesWanted = (bookId: string, lang: string, all = false) =>
  (wants.get(wantKey(bookId, lang, all))?.pages.length ?? 0) + (working === wantKey(bookId, lang, all) ? 1 : 0);

function kick(): void {
  problem = null;
  // Never an unhandled rejection (the process would exit): a failure the loop did not expect (the database gone, say)
  // stops it, and says so where an admin looks.
  loop ??= run().catch((e: unknown) => { problem = (e as Error).message; wants.clear(); }).finally(() => { loop = null; });
}

/** Asks for a chapter's pages (in the order given), ahead of anything asked before. A reader's ask: it goes first. */
export function requestPages(bookId: string, lang: string, pages: number[], all = false): void {
  const k = wantKey(bookId, lang, all);
  const cur = wants.get(k);
  // A chapter waiting to be translated ahead (#519) that its reader opens now: the reader's pages first, and the
  // earlier pages the ahead ask still had after them, so opening it in the middle loses none of them.
  const rest = cur?.ahead ? cur.pages.filter((p) => !pages.includes(p)) : [];
  if (!pages.length && !rest.length) { wants.delete(k); return; }
  wants.set(k, { bookId, lang, all, pages: [...pages, ...rest], at: ++seq });
  kick();
}

/**
 * Translate ahead (#519): chapters queued behind every reader's ask, in the order given. A chapter a reader is already
 * translating is left to the reader's ask; one already waiting ahead keeps its place. Answers how many were queued and
 * how many did not fit under AHEAD_MAX.
 */
export function queueAhead(items: { bookId: string; pages: number[] }[], lang: string, all: boolean, ahead: Omit<Ahead, 'total'>):
  { queued: number; full: number } {
  let queued = 0, full = 0;
  let waiting = [...wants.values()].filter((w) => w.ahead).length;
  for (const it of items) {
    if (!it.pages.length) continue;
    const k = wantKey(it.bookId, lang, all);
    const cur = wants.get(k);
    if (cur) { queued++; continue; }
    if (waiting >= AHEAD_MAX) { full++; continue; }
    wants.set(k, { bookId: it.bookId, lang, all, pages: [...it.pages], at: ++seq, ahead: { ...ahead, total: it.pages.length } });
    waiting++; queued++;
  }
  if (queued) kick();
  return { queued, full };
}

/** The translate-ahead asks of a series in `lang` (and mode), each with the pages still to come (the one in work counted). */
export function aheadOf(seriesId: string, lang: string, all: boolean): { bookId: string; by: string; total: number; waiting: number }[] {
  const out: { bookId: string; by: string; total: number; waiting: number }[] = [];
  for (const [k, w] of wants) {
    if (!w.ahead || w.ahead.seriesId !== seriesId || w.lang !== lang || w.all !== all) continue;
    out.push({ bookId: w.bookId, by: w.ahead.by, total: w.ahead.total, waiting: w.pages.length + (working === k ? 1 : 0) });
  }
  return out;
}

/**
 * Cancels a series' translate-ahead asks in `lang` (and mode): `by`'s own, or everyone's for null (an admin). The page
 * being translated right now is finished and kept; nothing after it starts. Answers how many chapters were cancelled.
 */
export function cancelAhead(seriesId: string, lang: string, all: boolean, by: string | null): number {
  let n = 0;
  for (const [k, w] of wants) {
    if (!w.ahead || w.ahead.seriesId !== seriesId || w.lang !== lang || w.all !== all) continue;
    if (by !== null && w.ahead.by !== by) continue;
    wants.delete(k); n++;
  }
  return n;
}

/**
 * The next ask to work on: a reader's first, the newest of them (whatever is open now); else the oldest
 * translate-ahead ask, so a series' chapters come in the order they were queued.
 */
function nextWant(): Want | undefined {
  let best: Want | undefined;
  for (const w of wants.values()) {
    if (!best) { best = w; continue; }
    if (!w.ahead !== !best.ahead) { if (!w.ahead) best = w; continue; }
    if (w.ahead ? w.at < best.at : w.at > best.at) best = w;
  }
  return best;
}

/** Tests: resolves once the worker has nothing left to do. */
export async function _queueSettled(): Promise<void> {
  while (loop) await loop;
}

/** Forgets every request (the switch was turned off, the engine removed). */
export function clearQueue(): void { wants.clear(); }

/** An error that no other page would avoid: stop here and say so, rather than failing every page in turn. */
const engineWide = (m: string) => /not installed|not enough free memory|stopped while loading|took too long to load|OCR worker/i.test(m);

async function run(): Promise<void> {
  for (;;) {
    if (!(await translateOn())) { wants.clear(); stopEngine(); break; }
    const w = nextWant();
    if (!w) break;
    const key = await engineKey(w.all);
    if (!key) { wants.clear(); break; }
    const k = wantKey(w.bookId, w.lang, w.all);
    // ⚠️ The ask can have been replaced (a reader took a translate-ahead chapter over) or cancelled while the key was
    // read: work on what the map holds now, never on a stale copy.
    if (wants.get(k) !== w) continue;
    const page = w.pages.shift();
    if (page == null) { wants.delete(k); continue; }
    // Counted as waiting from the moment it leaves the list, the check below included: a reader asking in between was
    // told "nothing waits" and stopped asking with this page still to come.
    working = k;
    try {
      const have = await one(`SELECT 1 FROM page_translations WHERE book_id = $1 AND page = $2 AND lang = $3 AND engine = $4 AND status = 'done'`,
        [w.bookId, page, w.lang, key]);
      if (have) continue;
      await translatePage(w.bookId, page, w.lang, key, w.all);
    } catch (e) {
      const msg = (e as Error).message;
      if (engineWide(msg)) { problem = msg; wants.clear(); stopEngine(); break; }
      await recordFailure(w.bookId, page, w.lang, key, msg).catch(() => {});
    } finally {
      working = null;
    }
  }
}
