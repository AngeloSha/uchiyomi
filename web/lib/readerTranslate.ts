/**
 * Translated pages (v0.85.0): what the reader needs from the server's translations, kept pure for the tests.
 *
 * The server translates a chapter one page at a time once the reader asks (POST /api/books/:id/translations) and keeps
 * each page's translation; the reader asks which pages are done (their stamps) and shows a done page by adding `tl` and
 * `tv` to its address. A page not done yet is the original, so nothing waits for the engine.
 */

/** A chapter's translations into the reader's language, as GET /api/books/:id/translations answers. */
export interface TranslateStatus {
  available: boolean;
  /** Why the server stopped translating (not enough free memory, say), or null. */
  problem: string | null;
  /** Each translated page (1-based) and its stamp. */
  pages: Record<string, string>;
  failed: number[];
  /** Pages of this chapter the server still has to do. */
  pending: number;
}

/**
 * The page's address with its translation, when the server has one; the address as it was otherwise. `all` (#519):
 * the translation made with "Also translate text outside speech bubbles", which the server keeps apart (`tx=all`).
 */
export function translatedSrc(src: string, lang: string, stamp: string | undefined, all = false): string {
  if (!stamp) return src;
  return `${src}${src.includes('?') ? '&' : '?'}tl=${encodeURIComponent(lang)}${all ? '&tx=all' : ''}&tv=${encodeURIComponent(stamp)}`;
}

/** The `text` the translation routes take (#519): `all` with the opt-in, nothing otherwise, so the default asks as before. */
export const textMode = (all: boolean): { text?: 'all' } => (all ? { text: 'all' } : {});
export const textQuery = (all: boolean): string => (all ? '&text=all' : '');

/** How many of a chapter's pages are translated, while the server is still at it; null once it has finished or stopped. */
export function translating(s: TranslateStatus | undefined, total: number): { done: number; total: number } | null {
  if (!s?.available || s.pending <= 0 || total <= 0) return null;
  const done = Object.keys(s.pages).length;
  return done >= total ? null : { done, total };
}

// ---- Translate ahead (#519): from the series page, before the chapter is opened ----

/** A series' chapters waiting to be translated ahead, as GET /api/series/:id/translations answers. */
export interface AheadStatus {
  available: boolean;
  problem: string | null;
  chapters: { id: string; number: number | null; pages: number; done: number; waiting: number; mine: boolean }[];
}

/** How many chapters "Translate the next unread chapters" offers to queue at once. */
export const AHEAD_CHOICES = [1, 3, 5, 10] as const;

/**
 * The next `n` unread chapters to translate ahead, in reading order: the unread ones after the last chapter read (so a
 * chapter skipped long ago does not come first), or from the start when none after it is unread. A chapter whose file is
 * gone (`pruned`) has no pages to translate, and is left out.
 */
export function nextUnread<B extends { id: string; number: number; pruned?: boolean; readProgress?: { completed: boolean } | null }>(books: B[], n: number): B[] {
  const sorted = [...books].filter((b) => !b.pruned).sort((a, b) => a.number - b.number);
  const lastRead = sorted.reduce((m, b) => (b.readProgress?.completed ? Math.max(m, b.number) : m), -Infinity);
  const unread = sorted.filter((b) => !b.readProgress?.completed);
  const after = unread.filter((b) => b.number > lastRead);
  return (after.length ? after : unread).slice(0, Math.max(0, n));
}

/** The band's numbers: chapters still waiting, and their pages done of all. Null when nothing waits. */
export function aheadProgress(s: AheadStatus | undefined): { chapters: number; done: number; total: number; mine: boolean } | null {
  if (!s?.available || !s.chapters.length) return null;
  return {
    chapters: s.chapters.length,
    done: s.chapters.reduce((t, c) => t + Math.min(c.done, c.pages), 0),
    total: s.chapters.reduce((t, c) => t + c.pages, 0),
    mine: s.chapters.some((c) => c.mine),
  };
}
