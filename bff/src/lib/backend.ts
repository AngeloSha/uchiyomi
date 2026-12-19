// Selects the content backend: our owned CBZ-library backend (the default), or the legacy Komga client.
// Only LIBRARY_BACKEND=komga selects Komga. The old rule was `=== 'owned'`, which meant an unset or
// misspelled variable silently chose the backend whose visibility model is "Komga enforces it", i.e. no
// restriction at all on the path that governs page bytes and OPDS. The default must be the safe one.
import { komga } from './komga';
import { owned } from './ownedCatalog';
import type { ViewCtx } from './visibility';

export const OWNED = process.env.LIBRARY_BACKEND !== 'komga';

/**
 * v0.100.0 (#338): the Library's `authorName` leaf (lib/ownedCatalog.ts resolveAuthorNames) in the words Komga has for
 * it -- `author` with a `{name}` value, Komga's own match on one of a series' authors, any role. Every other leaf passes
 * as it is.
 */
export function komgaCondition(cond: any): any {
  if (!cond || typeof cond !== 'object') return cond;
  if (Array.isArray(cond.allOf)) return { ...cond, allOf: cond.allOf.map(komgaCondition) };
  if (Array.isArray(cond.anyOf)) return { ...cond, anyOf: cond.anyOf.map(komgaCondition) };
  if (cond.authorName && typeof cond.authorName === 'object') {
    return { author: { operator: cond.authorName.operator, value: { name: String(cond.authorName.value ?? '') } } };
  }
  return cond;
}

// When false (owned mode) there is no native Komga progress store, so every account — including admin —
// is tracked via read_progress (catalog.ts gates its admin-native-progress branches on this).
export const NATIVE_PROGRESS = !OWNED;

/**
 * Every read of series or chapter data goes through here, and every one of them takes a viewer first.
 *
 * This used to be `export const content: any`, "typed as any so the existing call sites compile unchanged".
 * That convenience is exactly what made a missed visibility filter undetectable: adding an optional trailing
 * ctx to eleven methods produced zero compile errors at roughly forty call sites, which is how
 * searchSeries ended up being the only ctx-aware call in the codebase while every rail, the reader, OPDS and
 * the image server quietly kept seeing everything.
 *
 * So ctx is FIRST and it is REQUIRED. A call site that forgets it is an arity error, and the wall of
 * compile errors IS the audit of what still needs a viewer.
 */
export interface ContentBackend {
  libraries(ctx: ViewCtx): Promise<Array<{ id: string; name: string }>>;
  genres(ctx: ViewCtx): Promise<string[]>;
  /**
   * Genres with a count and a few series ids each, for the browse page's cover mosaics. `series` is null
   * when the backend cannot count (Komga mode), so the UI can omit the number instead of printing zero.
   */
  genreOverview(ctx: ViewCtx, covers?: number): Promise<Array<{ key: string; label: string; series: number | null; covers: string[] }>>;
  series(ctx: ViewCtx, id: string): Promise<any>;
  /** By-id resolution for saved copies. Keep the Library's surfacing decision separate from access. */
  offlineSeries(ctx: ViewCtx, ids: string[]): Promise<Array<{
    id: string; metadata: {
      title?: string; readingDirection?: string; author?: string; status?: string; summary?: string;
      genres?: string[]; publisher?: string; ageRating?: number | null;
    };
    adult: boolean; adultConfigured: boolean;
  }>>;
  seriesNew(ctx: ViewCtx, page?: number, size?: number): Promise<any>;
  seriesUpdated(ctx: ViewCtx, page?: number, size?: number): Promise<any>;
  /** v0.58.0, Home's Most popular in your library: series with an outside popularity, most listed first. */
  seriesPopular(ctx: ViewCtx, page?: number, size?: number): Promise<any>;
  /**
   * v0.61.0, Home's Hidden gems: well-rated series (lib/ownedCatalog.ts GEM_MIN_SCORE) nobody in the household has
   * opened, in any language edition, one card per work, best first.
   */
  seriesGems(ctx: ViewCtx, page?: number, size?: number): Promise<any>;
  booksOnDeck(ctx: ViewCtx, page?: number, size?: number): Promise<any>;
  searchSeries(ctx: ViewCtx, body: any, page?: number, size?: number, sort?: string): Promise<any>;
  seriesBooks(ctx: ViewCtx, id: string, page?: number, size?: number, sort?: string): Promise<any>;
  book(ctx: ViewCtx, id: string): Promise<any>;
  bookPages(ctx: ViewCtx, id: string): Promise<any[]>;
  bookNext(ctx: ViewCtx, id: string): Promise<any>;
  bookPrevious(ctx: ViewCtx, id: string): Promise<any>;
  setReadProgress(ctx: ViewCtx, ...args: any[]): Promise<any>;
  scanLibrary(ctx: ViewCtx, ...args: any[]): Promise<any>;
  seriesThumbPath?(id: string): string;
}

/**
 * Komga has its own libraries and its own per-user restrictions, enforced by Komga itself. It accepts the
 * viewer and ignores it rather than pretending to enforce a model it does not have, and viewCtxFor()
 * returns an unrestricted ctx outside owned mode for the same reason.
 */
const komgaAdapter = (k: any): ContentBackend => ({
  libraries: (_c) => k.libraries(),
  genres: (_c) => k.genres(),
  // Komga owns its own catalogue and exposes no per-genre aggregate, so the names come back with no count
  // and no covers rather than with a fabricated zero.
  genreOverview: async (_c) => (await k.genres()).map((label: string) => ({ key: label.trim().toLowerCase(), label, series: null, covers: [] })),
  series: (_c, id) => k.series(id),
  // Komga enforces its own visibility and does not use the owned Library's 18+ switch.
  offlineSeries: async (_c, ids) => {
    const result = [];
    for (let i = 0; i < ids.length; i += 4) {
      const rows = await Promise.all(ids.slice(i, i + 4).map(id => k.series(id).catch(() => null)));
      for (const row of rows) {
        if (row?.metadata) result.push({ id: row.id, metadata: row.metadata, adult: false, adultConfigured: false });
      }
    }
    return result;
  },
  seriesNew: (_c, p, s) => k.seriesNew(p, s),
  seriesUpdated: (_c, p, s) => k.seriesUpdated(p, s),
  // Komga's series carry no AniList link of ours (series_trackers is keyed by owned series ids): no rail.
  seriesPopular: async () => ({ content: [] }),
  // Nor scores or the household's reading of them for Hidden gems (v0.61.0): no rail.
  seriesGems: async () => ({ content: [] }),
  booksOnDeck: (_c, p, s) => k.booksOnDeck(p, s),
  searchSeries: (_c, body, p, s, sort) => k.searchSeries(body?.condition ? { ...body, condition: komgaCondition(body.condition) } : body, p, s, sort),
  seriesBooks: (_c, id, p, s, sort) => k.seriesBooks(id, p, s, sort),
  book: (_c, id) => k.book(id),
  bookPages: (_c, id) => k.bookPages(id),
  bookNext: (_c, id) => k.bookNext(id),
  bookPrevious: (_c, id) => k.bookPrevious(id),
  setReadProgress: (_c, ...a) => k.setReadProgress(...a),
  scanLibrary: (_c, ...a) => k.scanLibrary(...a),
  seriesThumbPath: (id: string) => k.seriesThumbPath?.(id),
});

export const content: ContentBackend = OWNED ? (owned as unknown as ContentBackend) : komgaAdapter(komga);
