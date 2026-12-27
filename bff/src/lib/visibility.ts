// What a given viewer is allowed to see, in one place.
//
// The two invariants every series read has to satisfy -- not deleted, not merged away -- were hand-copied
// into 23 query strings across 10 files, and STILL never reached the route that serves actual bytes:
// GET /img/lib/books/:id/page/:n resolved a file path from a book id with no series join at all, so a
// hidden series' pages have always been readable by anyone holding the id. BOOKS_SRC likewise contained
// zero references to lib_series, so a book id bypassed every series-level rule and next/previous then
// walked the whole thing.
//
// That duplication is the measure of the risk. Per-library access does not get to become a 24th copy: it is
// one more clause on `visible()`, and every caller inherits it because they all go through here.
import { q, one } from './db';
import { noticeBook } from './noticeChapters';
import { genresByIdOf } from './autoDetailsSql';

export interface ViewCtx {
  /** Only trusted background code receives SYSTEM_CTX. Authentication never creates this capability. */
  readonly system?: boolean;
  /** null only for background work that legitimately sees everything: the scanner, the hero pre-warmer. */
  readonly userId: string | null;
  /**
   * null means every library. A list means exactly these.
   *
   * An empty list is a real (if unusual) admin choice meaning "nothing", so it must never be produced by a
   * `|| []` fallback -- that would turn a lookup failure into a silent lockout instead of an error.
   */
  readonly libraryIds: readonly string[] | null;
  /**
   * The highest age rating this viewer may see, or null for no cap.
   *
   * null means unrestricted, exactly as `libraryIds: null` means every library, so the two restrictions read
   * the same way and an account with neither set behaves as it always did.
   */
  readonly maxAgeRating: number | null;
  /**
   * Keep libraries rated 18+ off browsing surfaces for this request.
   *
   * A SURFACING filter, not a permission -- `maxAgeRating` is the permission and is unaffected. It answers
   * "do not put this on my home screen unasked", so it is applied by `browsable()` to things that LIST
   * series and never by `visible()`, which also gates page bytes, chapter navigation, the offline manifest
   * and reading-progress writes. Hiding those would lose data rather than tidy a screen.
   *
   * `false` emits no clause at all, which matters twice over: it is what `SYSTEM_CTX` uses, and it is what
   * an older ViewCtx literal degrades to, so nothing silently starts filtering.
   */
  readonly hideAdultLibraries: boolean;
  /**
   * Genres the 18+ switch treats as adult, as saved (see `sanitiseAdultList`). Only tells whether the genre
   * filter is configured (`adultFilterConfigured`): `browsable()` reads the list from the database itself.
   *
   * Only consulted while `hideAdultLibraries` is on, and only by `browsable()`. Empty means the switch
   * behaves exactly as it did when libraries were the only thing it knew about.
   */
  readonly adultGenres: readonly string[];
  /**
   * Source ids the admin rated Adult only (Sources → a source → Age rating), on top of whatever the extension itself
   * declares, as this request read them. Since v0.73.0 the rating is a permission as well, and the permission does not
   * read it from here (see `sourceRatedAdult`): this copy is the 18+ switch's, loaded only while it hides.
   */
  readonly adultSources: readonly string[];
  /**
   * Libraries the admin ticked in the 18+ filter (#535, `server_settings.adult_libraries`): every series in one is treated
   * as 18+ by the switch. Like `adultGenres`, only tells whether the filter is configured -- `browsable()` reads the list
   * in SQL -- and like it a surfacing rule, never a permission: `libraries.age_rating` is the permission. Optional, so a
   * ViewCtx literal that predates it degrades to "none ticked".
   */
  readonly adultLibraries?: readonly string[];
  /**
   * The genres the admin scoped to some libraries (#535, `server_settings.adult_genre_scopes`): genre, folded, to the
   * library ids it counts in. A genre on `adultGenres` with no entry here counts in every library, as before. Read by the
   * JS judges of things that are in NO library (an AniList entry, a source's search result, adultOk and ratingOf): a
   * genre scoped to libraries does not mark those. Optional for the same reason as above.
   */
  readonly adultGenreScopes?: Readonly<Record<string, readonly string[]>>;
}

/**
 * Positional parameters that no call site ever has to count.
 *
 * condSql() already pushes its own params as it walks a condition tree, so once visibility pushes too, a
 * hand-written `$1` is a silently-wrong-row bug rather than a syntax error. Handing out the placeholder at
 * push time makes that impossible.
 */
export class Params {
  readonly values: unknown[] = [];
  add(v: unknown): string {
    this.values.push(v);
    return `$${this.values.length}`;
  }
}

/** The predicate. `alias` is the lib_series alias in the query being built. */
export function visible(alias: string, ctx: ViewCtx, p: Params): string {
  const parts = [`${alias}.deleted_at IS NULL`, `${alias}.merged_into IS NULL`];
  const own = ctx.userId && (!ctx.system || ctx.libraryIds) ? `${alias}.owner_user_id=${p.add(ctx.userId)}::uuid` : 'FALSE';
  if (!ctx.system) {
    parts.push(`(NOT ${alias}.is_private OR ${own})`);
    parts.push(`NOT EXISTS (SELECT 1 FROM libraries private_lib WHERE private_lib.id=${alias}.library_id AND private_lib.managed_private
      AND private_lib.owner_user_id IS DISTINCT FROM ${ctx.userId ? p.add(ctx.userId) + '::uuid' : 'NULL::uuid'})`);
  }
  if (ctx.libraryIds) {
    const granted = `${alias}.library_id = ANY(${p.add([...ctx.libraryIds])})`;
    parts.push(!ctx.libraryIds.length || ctx.libraryIds.includes(NO_LIBRARIES) ? granted : `(${granted} OR (${alias}.is_private AND ${own}))`);
  }
  if (ctx.maxAgeRating !== null) {
    // The admin's override wins over what the scan read, like every other piece of series metadata. This is
    // a correlated subquery rather than a join because `visible()` is applied wherever `lib_series` appears
    // -- including booksSrc, which joins it with no access to series_overrides. Only a capped account pays
    // for it, and an unrestricted one adds no clause at all.
    // Series override beats what the scan read, which beats the library's own rating. That last step is
    // what makes ratings usable: marking one library 18+ covers everything in it, and a single title inside
    // it can still be let through by rating it lower.
    const eff = `COALESCE(
      (SELECT o2.age_rating FROM series_overrides o2 WHERE o2.series_id = ${alias}.id),
      ${alias}.age_rating,
      (SELECT l2.age_rating FROM libraries l2 WHERE l2.id = ${alias}.library_id))`;
    // Unrated stays visible on purpose. Treating NULL as adults-only would empty most libraries the first
    // time anyone set a cap, and a parent would reasonably read that as the app being broken.
    // ⚠️ Nothing lifts the cap but the rating itself. "Always show" (`series_overrides.adult_exempt`) is a shelf
    // switch, read by `browsable()` only: it decides what the 18+ switch tidies away, never who may open a
    // series, and an admin who wants a capped account to read one title rates that title lower. PR #130 let it
    // lift the cap here too; that part was left out of v0.50.0. Reintroduce by OR-ing the flag in: "a capped
    // account still cannot open an exempt 18+ series" in adultFilter.int.test.ts finds it visible.
    parts.push(`(${eff} IS NULL OR ${eff} <= ${p.add(ctx.maxAgeRating)})`);
  }
  return parts.join(' AND ');
}

/**
 * Sees everything. Named so it is obvious in a diff and greppable in review.
 *
 * Legitimate users are background work with no viewer: the scanner, the fingerprint backfill, the hero
 * pre-warmer (whose id list already came from a user-filtered endpoint), and health checks that are
 * reporting on the library as a whole. It must never be reachable from a request handler.
 */
/**
 * The grant row that means "no libraries at all".
 *
 * `user_libraries` having no rows means EVERY library. That is deliberate and load-bearing on upgrade -- it
 * is why nobody was locked out when per-library access shipped -- but it left "nothing" with no
 * representation, and every path that could remove a member's last grant therefore handed them the whole
 * collection instead: unticking their last library, revoking them from it in the library's own Access
 * dialog, or just deleting that library. Three different ways to widen access, all silent.
 *
 * No library can have this id (they are `lib` or `lib_<hex>`), so `library_id = ANY(...)` matches nothing
 * while the row count stays non-zero. That is exactly "restricted, to nothing", said in the existing shape.
 */
export const NO_LIBRARIES = '';

export const SYSTEM_CTX: ViewCtx = {
  system: true,
  userId: null, libraryIds: null, maxAgeRating: null,
  // Background work and admin reporting count what is there, not what someone wants on screen.
  hideAdultLibraries: false,
  adultGenres: [], adultSources: [],
};
/** Public egress/background notifications deliberately have no private-content capability. */
export const SHARED_CTX: ViewCtx = { ...SYSTEM_CTX, system: false };

/**
 * The configured genre list, tidied: trimmed, de-duplicated case-blind, at most 60 characters each, no control
 * characters. Anything that is not a string list is empty.
 *
 * Kept as the admin typed it, not lowercased: the comparison folds case in SQL, on BOTH sides, in one place
 * (`browsable()`), so a genre with letters JavaScript and the database's collation lowercase differently still
 * matches. Genres never reach a query string -- `browsable()` reads the list from `server_settings` itself --
 * so there is no character this has to refuse for safety: "Boys’ Love" and Thai or Devanagari genres are fine.
 */
export function sanitiseAdultList(values: unknown): string[] {
  if (!Array.isArray(values)) return [];
  const out = new Map<string, string>();
  for (const v of values) {
    if (typeof v !== 'string' && typeof v !== 'number') continue;
    const t = String(v).trim();
    if (!t || t.length > 60 || /[\p{Cc}]/u.test(t)) continue;
    if (!out.has(t.toLowerCase())) out.set(t.toLowerCase(), t);
  }
  return [...out.values()];
}

/**
 * The configured adult SOURCE list: source ids, not genre names, so held to what an id looks like (`aqua`,
 * `sw:8683375824843625513`, `my_site.v2`) and up to 120 characters -- the genre shape above dropped `_` and
 * capped at 60, so a real id was silently lost between saving and the next read. Lowercased: ids are compared
 * lowercased in `sourceBrowsableFor`.
 */
export function sanitiseSourceIds(values: unknown): string[] {
  if (!Array.isArray(values)) return [];
  const out = new Set<string>();
  for (const v of values) {
    if (typeof v !== 'string' && typeof v !== 'number') continue;
    const t = String(v).trim().toLowerCase();
    if (t && /^[\p{L}\p{N}_.:\-]{1,120}$/u.test(t)) out.add(t);
  }
  return [...out];
}

/**
 * The libraries ticked in the 18+ filter (#535): library ids, as stored (`lib`, `lib_<hex>`, `private_<uuid>`), de-duplicated.
 * Held to what an id looks like, so a hand edit of the column cannot store something no library could be. Never reaches a
 * query string either: `browsable()` reads the column itself.
 */
export function sanitiseLibraryIds(values: unknown): string[] {
  if (!Array.isArray(values)) return [];
  const out = new Set<string>();
  for (const v of values) {
    if (typeof v !== 'string') continue;
    const t = v.trim();
    if (/^[\w.:\-]{1,120}$/u.test(t)) out.add(t);
  }
  return [...out];
}

/** At most this many genres may be scoped, and each to at most this many libraries: the settings route's own limits. */
export const MAX_SCOPED_GENRES = 500;
export const MAX_SCOPE_LIBRARIES = 200;

/**
 * The genres scoped to some libraries (#535), tidied: `{ genre: [library id, ...] }`, the genre kept as typed and trimmed
 * (folded where it is matched, as `sanitiseAdultList` keeps it), de-duplicated case-blind, and a genre whose library list
 * comes out empty dropped. Empty means "every library", which is what a genre with no entry already means, so storing it
 * would be two spellings of one rule. Anything that is not an object is no scopes at all, so a stored value this does not
 * understand behaves exactly as an install that never set one.
 */
export function sanitiseGenreScopes(value: unknown): Record<string, string[]> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  const out = new Map<string, [string, string[]]>();
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    const t = k.trim();
    if (!t || t.length > 60 || /[\p{Cc}]/u.test(t) || out.has(t.toLowerCase())) continue;
    const libs = sanitiseLibraryIds(v).slice(0, MAX_SCOPE_LIBRARIES);
    if (libs.length) out.set(t.toLowerCase(), [t, libs]);
    if (out.size >= MAX_SCOPED_GENRES) break;
  }
  return Object.fromEntries([...out.values()]);
}

/**
 * The admin's 18+ genres that count everywhere, folded (trimmed, lower case): those with no library scope. What a JS judge
 * of something outside every library (an AniList entry, a source's search result) compares against -- a genre the admin
 * scoped to an R18 library says nothing about a title that is in no library at all. Reintroduce by comparing against the
 * whole list: "a scoped genre does not mark a Discover result" in adultFilter.int.test.ts finds the clean title 18+.
 */
export function everywhereGenres(genres: readonly string[] | undefined, scopes: Readonly<Record<string, readonly string[]>> | undefined): Set<string> {
  const scoped = new Set(Object.entries(scopes ?? {}).filter(([, v]) => (v ?? []).length).map(([k]) => k.trim().toLowerCase()));
  return new Set((genres ?? []).map((g) => String(g).trim().toLowerCase()).filter((g) => g && !scoped.has(g)));
}

/**
 * The configured lists, cached briefly.
 *
 * Read on every request that builds a view context, so it is cached for a few seconds and dropped
 * whenever the settings are written. A read that fails yields empty lists: this is a surfacing filter, and
 * the failure mode of showing something that would have been tidied away is the right one -- the
 * permission (`maxAgeRating`) is a different field and is never sourced from here.
 */
export interface AdultFilterLists {
  genres: string[];
  sources: string[];
  /** Libraries ticked in the 18+ filter (#535). */
  libraries: string[];
  /** Genres scoped to some libraries (#535), as sanitiseGenreScopes keeps them. */
  scopes: Record<string, string[]>;
}
let adultCache: (AdultFilterLists & { at: number }) | null = null;
const ADULT_CACHE_MS = 15_000;
export function invalidateAdultFilter(): void { adultCache = null; }
export async function adultFilter(): Promise<AdultFilterLists> {
  if (adultCache && Date.now() - adultCache.at < ADULT_CACHE_MS) return adultCache;
  // The two #535 columns are read apart: a database a step behind this build (a restore, a migration that has not run)
  // still answers the genres and sources, rather than the whole filter reading as empty.
  const row = await one<{ adult_genres: unknown; adult_sources: unknown; adult_hiding: unknown }>(
    'SELECT adult_genres, adult_sources, adult_hiding FROM server_settings WHERE id = 1').catch(() => null);
  const per = await one<{ adult_libraries: unknown; adult_genre_scopes: unknown }>(
    'SELECT adult_libraries, adult_genre_scopes FROM server_settings WHERE id = 1').catch(() => null);
  // The same column is the Adult only rating that `sourceAllowedFor` refuses by (v0.73.0): every read refreshes that
  // copy too, so it cannot drift from what is stored. A failed read leaves it as it was, never empty. So does the
  // server's own switch (#406).
  if (row) { applyAdultSources(row.adult_sources); applyAdultHiding(row.adult_hiding); }
  adultCache = {
    at: Date.now(),
    genres: sanitiseAdultList(row?.adult_genres),
    sources: sanitiseSourceIds(row?.adult_sources),
    libraries: sanitiseLibraryIds(per?.adult_libraries),
    scopes: sanitiseGenreScopes(per?.adult_genre_scopes),
  };
  return adultCache;
}

/**
 * The sources the admin rated Adult only (v0.73.0, #256 from @Squeaks72): `server_settings.adult_sources`, lowercased,
 * the list the 18+ filter's source chips used to tick.
 *
 * Until then the list only tidied listings ("nothing is refused"), so a source the admin knew to be adult but whose
 * extension declared nothing left Discover and still answered a capped account by id: its latest and popular pages,
 * a series' detail, an add. Now it is what an extension's own adult flag is, a permission, refused everywhere
 * `sourceAllowedFor` is asked. Held here, in memory, because that check is synchronous and called from some forty
 * places: loaded at boot (server.ts), replaced on every write and on every read of the 18+ lists (adultFilter), so a
 * copy that missed a write heals within the lists' cache time. There is no rating BELOW the extension's flag: the
 * contributor's "Mixed" would have let an age-capped account into a whole site because one admin judged it fine.
 */
let ratedAdult: ReadonlySet<string> = new Set();
/** Whether any read has filled the copy yet: until one has, a capped account's request reads it first (viewCtxFor). */
let ratedAdultRead = false;

/** Replace the in-memory copy from a stored value (boot, every read of the lists, every write). */
export function applyAdultSources(stored: unknown): void {
  ratedAdult = new Set(sanitiseSourceIds(stored));
  ratedAdultRead = true;
}

/** Read the stored list into the in-memory copy. Throws when the read fails, so boot can say so; the copy is then kept. */
export async function loadAdultSources(): Promise<void> {
  const row = await one<{ adult_sources: unknown; adult_hiding: unknown }>('SELECT adult_sources, adult_hiding FROM server_settings WHERE id = 1');
  applyAdultSources(row?.adult_sources);
  applyAdultHiding(row?.adult_hiding);
}

/**
 * Whether this server hides 18+ until someone shows it (#406, @StrayaJake): `server_settings.adult_hiding`, on unless an
 * admin turned it off. Off is for a server only adults use: every request is answered as though Show 18+ were on -- the
 * web app, OPDS readers and the Komga API alike -- and the web app drops the Show 18+ button. An age limit still holds,
 * because that is a permission (`maxAgeRating`, `sourceAllowedFor`) and never read from here. Held in memory, as the
 * Adult only rating beside it, because `hideAdult` is synchronous: loaded at boot, replaced on every write and on every
 * read of the 18+ lists. Anything but a stored `false` hides, so a boot that could not read it keeps hiding.
 */
let adultHiding = true;
export function applyAdultHiding(stored: unknown): void { adultHiding = stored !== false; }
export function adultHidingOn(): boolean { return adultHiding; }

/** Whether the admin rated this source Adult only. By id, lowercased, as the list is stored. */
export function sourceRatedAdult(src: { id?: string } | null | undefined): boolean {
  return !!src?.id && ratedAdult.has(String(src.id).trim().toLowerCase());
}

/** How many sources one list may hold: the settings route's own limit on `adultSources`. */
export const MAX_ADULT_SOURCES = 200;

/**
 * Rate one source Adult only (`adult`), or take the rating off. One statement either way, so two sheets saving at
 * once cannot undo each other the way a read-modify-write of the whole list would. Answers the stored list, or null
 * when adding would pass MAX_ADULT_SOURCES. The 18+ lists' cache is dropped and the in-memory copy replaced.
 */
export async function rateSourceAdult(id: string, adult: boolean): Promise<string[] | null> {
  const key = id.trim().toLowerCase();
  const row = adult
    ? await one<{ adult_sources: unknown }>(
      `UPDATE server_settings
          SET adult_sources = CASE WHEN adult_sources ? $1 THEN adult_sources ELSE adult_sources || to_jsonb($1::text) END,
              updated_at = now()
        WHERE id = 1 AND jsonb_typeof(adult_sources) = 'array' AND (adult_sources ? $1 OR jsonb_array_length(adult_sources) < $2)
        RETURNING adult_sources`, [key, MAX_ADULT_SOURCES])
    : await one<{ adult_sources: unknown }>(
      `UPDATE server_settings SET adult_sources = adult_sources - $1::text, updated_at = now()
        WHERE id = 1 AND jsonb_typeof(adult_sources) = 'array' RETURNING adult_sources`, [key]);
  invalidateAdultFilter();
  if (!row) return null;
  applyAdultSources(row.adult_sources);
  return sanitiseSourceIds(row.adult_sources);
}

/**
 * The predicate for anything that LISTS series: `visible()`, plus the 18+ hide.
 *
 * Deliberately separate from `visible()` rather than folded into it. `visible()` is also the gate on page
 * bytes, the chapter list, next/previous, the offline download manifest, OPDS file downloads and the
 * progress write path -- and none of those can see a browser session. The service worker flushes reading
 * progress with the app closed; an `<img>` cannot carry the signal; an OPDS reader has no button to press.
 * Hiding a series from a home rail is tidying. Refusing to record that someone read it is data loss.
 *
 * So: listings call this, by-id resolvers call `visible()`, and the split is the whole design.
 *
 * ⚠️ Every 18+ rule the switch applies to a library series lives here (or in the two SQL helpers below it calls): the
 * library's rating, a library ticked in the 18+ filter (#535), the series' rating, the admin's genres and their library
 * scopes (#535), and "Always show". Shelves, search, Home, OPDS and the Komga API all inherit them from this one call, so a
 * new rule added anywhere else is a rule some surface misses. None of them may move into `visible()`: an account's age
 * limit is `libraries.age_rating` and the ratings, and a tick or a scope is only ever tidying.
 */
export function browsable(alias: string, ctx: ViewCtx, p: Params): string {
  const base = visible(alias, ctx, p);
  if (!ctx.hideAdultLibraries) return base;
  // NO p.add() here, on purpose. `visibleToAll()` throws its Params away (see below) and 25 call sites
  // interpolate the result into queries whose parameter arrays are hand-written, so a bound parameter would
  // emit a `$N` nothing ever binds -- and `q()` would either throw or, worse, collide with the caller's own
  // $1. ADULT_RATING is a code constant, never user input, so interpolating it is safe.
  // "Always show" (`series_overrides.adult_exempt`) is one series' explicit answer, and it outranks every
  // 18+ rule below -- its library's rating, its own rating and its genres alike. It is display only: `base`
  // above is `visible()`, so an account whose age cap is below the series' rating still never lists it.
  const exempt = `COALESCE((SELECT o_ex0.adult_exempt FROM series_overrides o_ex0 WHERE o_ex0.series_id = ${alias}.id), false)`;
  const parts = [base, `(${exempt} OR NOT EXISTS (
    SELECT 1 FROM libraries l_ad WHERE l_ad.id = ${alias}.library_id AND l_ad.age_rating >= ${ADULT_RATING}))`];
  // A library the admin ticked in the 18+ filter (#535): everything in it is 18+ to the switch, exactly as a library rated
  // 18+ is -- and, unlike the rating, nothing more. `base` is `visible()`, which never reads the tick, so an account
  // limited below 18 may still open every series in it; it is only kept off what is listed unasked. "Always show" lets
  // one series through, as it does out of a rated library. Reintroduce by dropping this clause: "a ticked library hides
  // only its own series" in adultFilter.int.test.ts lists them.
  parts.push(`(${exempt} OR NOT ${adultLibrarySql(`${alias}.library_id`)})`);
  // The SERIES' own rating, as `visible()` resolves it (admin override, then what the scan read). Only the
  // library's rating was consulted above, so rating a single series 18+ in an ordinary library did nothing to
  // any listing: it stayed on Home's Continue Reading, in Library and in every rail while "Show 18+" was off.
  parts.push(`(${exempt} OR COALESCE(
    (SELECT o_ar.age_rating FROM series_overrides o_ar WHERE o_ar.series_id = ${alias}.id),
    ${alias}.age_rating, 0) < ${ADULT_RATING})`);
  // Genres the admin has named as adult, READ HERE, IN SQL, from server_settings -- never interpolated. This
  // function cannot bind (see above), and an admin-entered list is not a code constant, so the list stays
  // in the database and the query only names the column. That also makes the rule hold for EVERY context
  // that hides 18+, including one built without the lists (the notification digest's), and folds case once,
  // with `lower(btrim())` on both sides, the same fold the genre overview applies. The first branch is
  // uncorrelated, so Postgres evaluates it once per query: with no genre configured, no row pays for the rest.
  // An admin override of a series' genres wins over what the scan read, as the age rating does in `visible()`,
  // and an `adult_exempt` override lets one series through. The genres are the ones the series SHOWS
  // (lib/autoDetailsSql.ts): since v0.73.0 that includes genres the server filled in for a series with none of its
  // own, so a series whose filled-in genres name an adult genre is hidden like one that was scanned with it.
  // Reintroduce by reading the override and the scan alone: "filled-in genres are judged by the 18+ filter" in
  // autoDetails.int.test.ts lists the series while Show 18+ is off.
  parts.push(`(
    NOT EXISTS (SELECT 1 FROM server_settings s_ad
                 WHERE s_ad.id = 1 AND jsonb_typeof(s_ad.adult_genres) = 'array' AND jsonb_array_length(s_ad.adult_genres) > 0)
    OR NOT (
      EXISTS (
        SELECT 1 FROM unnest(${genresByIdOf(alias)}) AS g_ad
        WHERE ${adultGenreSql('g_ad', `${alias}.library_id`)}
      )
      AND NOT ${exempt}
    )
  )`);
  return parts.join(' AND ');
}

/**
 * SQL: the library `libraryId` (an expression) is ticked in the 18+ filter (#535). Interpolates only the expression it is
 * given, so it can be dropped into any query without renumbering its parameters, as `browsable()` needs.
 */
export function adultLibrarySql(libraryId: string): string {
  return `EXISTS (SELECT 1 FROM server_settings s_al WHERE s_al.id = 1 AND jsonb_typeof(s_al.adult_libraries) = 'array'
    AND s_al.adult_libraries ? ${libraryId})`;
}

/**
 * SQL: the genre `genre` (a text expression) is one of the admin's 18+ genres for a series in library `libraryId`.
 *
 * ⚠️ THE ONE PLACE A GENRE IS JUDGED 18+ FOR A LIBRARY SERIES. `browsable()` (every shelf, search, Home rail, OPDS feed and
 * Komga/Mihon listing goes through it) and the automatic banner rule (lib/autoHero.ts heroEligible) both call this; a
 * third copy of the rule would be the 24th hand-written predicate this file exists to prevent, and the first one to miss
 * the next change.
 *
 * A genre counts when it is on `adult_genres` and either has no library scope (`adult_genre_scopes`, #535) -- every
 * library, which is what every genre meant before scopes existed, so a stored list behaves identically after upgrade --
 * or has one that names this library. Two halves on purpose, for speed: the first is uncorrelated with the series, so
 * Postgres builds the set of everywhere-genres once per query, exactly as the single IN did before #535; only the second
 * names the series' library, and it sits behind an uncorrelated "any scope at all" test, so an install with no scopes
 * pays nothing per row for it. Folded with `lower(btrim())` on every side, as the genre list always was. Reintroduce a
 * plain IN over adult_genres: "a scoped genre hides only in the libraries it names" in adultFilter.int.test.ts finds the
 * other library's series hidden.
 */
export function adultGenreSql(genre: string, libraryId: string): string {
  const scopesOf = (s: string) => `CASE WHEN jsonb_typeof(${s}.adult_genre_scopes) = 'object' THEN ${s}.adult_genre_scopes ELSE '{}'::jsonb END`;
  return `(
    lower(btrim(${genre})) IN (
      SELECT lower(btrim(x_ag)) FROM server_settings s_ag, jsonb_array_elements_text(s_ag.adult_genres) AS x_ag
       WHERE s_ag.id = 1 AND jsonb_typeof(s_ag.adult_genres) = 'array'
         AND NOT EXISTS (SELECT 1 FROM jsonb_each(${scopesOf('s_ag')}) AS c_ag
                          WHERE lower(btrim(c_ag.key)) = lower(btrim(x_ag))
                            AND jsonb_typeof(c_ag.value) = 'array' AND jsonb_array_length(c_ag.value) > 0))
    OR (
      EXISTS (SELECT 1 FROM server_settings s_sg WHERE s_sg.id = 1 AND jsonb_typeof(s_sg.adult_genre_scopes) = 'object'
                 AND s_sg.adult_genre_scopes <> '{}'::jsonb)
      AND EXISTS (
        SELECT 1 FROM server_settings s_sc, jsonb_each(${scopesOf('s_sc')}) AS c_sc
         WHERE s_sc.id = 1 AND jsonb_typeof(s_sc.adult_genres) = 'array'
           AND lower(btrim(c_sc.key)) = lower(btrim(${genre}))
           AND jsonb_typeof(c_sc.value) = 'array' AND c_sc.value ? ${libraryId}
           AND EXISTS (SELECT 1 FROM jsonb_array_elements_text(s_sc.adult_genres) AS y_sc WHERE lower(btrim(y_sc)) = lower(btrim(c_sc.key))))
    )
  )`;
}

/**
 * Does this request want 18+ libraries kept off its listings?
 *
 * Carried as a query parameter rather than a header or a cookie, for one concrete reason: the service
 * worker caches `/api/` responses with `networkFirst`, and the Cache API keys by URL with NO `Vary`. A
 * header would leave a revealed `/api/home` stored under the same URL as an unrevealed one and replayed to
 * it the first time the network hiccups. A different URL is a different cache entry, for free.
 *
 * Absent means hidden. That is the default for anything that cannot ask -- an OPDS reader, a bare curl --
 * and it is the right default: a client that does not know about the filter should not defeat it.
 */
export const hideAdult = (req: { query?: unknown }): boolean => {
  // A server that does not hide 18+ (#406) answers every request as revealed. Reintroduce by reading the query alone:
  // "with the server's 18+ hiding off" in adultFilter.int.test.ts finds the adult source hidden.
  if (!adultHiding) return false;
  const adult = (req.query as { adult?: string | string[] } | undefined)?.adult;
  // A duplicate `?adult=1` parses as an array; an old client sends one because it wrapped the URL twice.
  return !(adult === '1' || (Array.isArray(adult) && adult.includes('1')));
};

/**
 * Which of these series ids may be listed to this viewer.
 *
 * Several rails do not build one query over `lib_series` -- they collect ids from somewhere else (reading
 * history, favourites, a collection, AniList) and then resolve each one. Those cannot inherit `browsable()`,
 * and resolving-then-filtering is also why some rails silently came back short: the LIMIT ran before the
 * filter did. One round trip, applied to the id list BEFORE the limit.
 */
export async function browsableIds(ids: readonly string[], ctx: ViewCtx): Promise<Set<string>> {
  const list = [...new Set(ids.filter(Boolean))];
  if (!list.length) return new Set();
  const p = new Params();
  const arr = p.add(list);
  const rows = await q<{ id: string }>(
    `SELECT s.id FROM lib_series s WHERE s.id = ANY(${arr}) AND ${browsable('s', ctx, p)}`,
    p.values as any[],
  ).catch(() => [] as Array<{ id: string }>);
  return new Set(rows.map((r) => r.id));
}

/**
 * Which of these series this viewer may see NAMED in a record of what was done to them (v0.55.1): Fix everything's lines
 * and its "Now:" (lib/autofix.ts). The listing rule, `browsable()`, judged on each series' row as it stands -- its
 * library, rating, genres and "Always show" -- with its own merged or deleted state set aside: a record of a merge names
 * the series that went, so `browsableIds` would hide every merge it reports, adult or not, where what the rule is asked
 * here is the viewer's reach (their libraries, age cap and 18+ switch). A series gone from the table altogether cannot be
 * judged, and is not named. Reintroduce `browsableIds` in its place: "a merge of a series that is not 18+ is still said"
 * in repairRoutes.int.test.ts finds the line gone.
 */
/**
 * Which of these series this viewer may OPEN: visible(), the permission, without the 18+ surfacing switch that
 * browsableIds also applies -- for an answer that links to a series rather than lists it (Discover's Open, v0.69.1).
 * A failed lookup is an empty answer: nothing named.
 */
export async function visibleIds(ids: readonly string[], ctx: ViewCtx): Promise<Set<string>> {
  const list = [...new Set(ids.filter(Boolean))];
  if (!list.length) return new Set();
  const p = new Params();
  const arr = p.add(list);
  const rows = await q<{ id: string }>(
    `SELECT s.id FROM lib_series s WHERE s.id = ANY(${arr}) AND ${visible('s', ctx, p)}`,
    p.values as any[],
  ).catch(() => [] as Array<{ id: string }>);
  return new Set(rows.map((r) => r.id));
}

export async function nameableIds(ids: readonly string[], ctx: ViewCtx): Promise<Set<string>> {
  const list = [...new Set(ids.filter(Boolean))];
  if (!list.length) return new Set();
  const p = new Params();
  const arr = p.add(list);
  const rows = await q<{ id: string }>(
    `SELECT s.id FROM (SELECT id, library_id, owner_user_id, is_private, age_rating, genres, NULL::timestamptz AS deleted_at, NULL::text AS merged_into
                         FROM lib_series WHERE id = ANY(${arr})) s
      WHERE ${browsable('s', ctx, p)}`,
    p.values as any[],
  ).catch(() => [] as Array<{ id: string }>);
  return new Set(rows.map((r) => r.id));
}

/**
 * The predicate for queries that legitimately span every library: the scanner, the updater sweep, health
 * checks, admin reporting. Still respects soft delete and merge, so it is NOT "no filter" -- it is "every
 * library, and nothing that was hidden".
 *
 * Adds no parameters, so converting an existing hand-written copy to this cannot renumber anything.
 */
export const visibleToAll = (alias: string): string => visible(alias, SYSTEM_CTX, new Params());


/**
 * The age at which adult content stops being withheld, and the top of the rating scale the admin UI offers
 * (`z.number().int().min(0).max(18)` in three places in admin.ts).
 */
export const ADULT_RATING = 18;

/**
 * May this viewer reach this source at all?
 *
 * `visible()` answers the same question for a series already in the library, using a rating on the row. A
 * source has no rows yet -- the whole point of Discover is that nothing has been added -- so the only signal
 * is the adult flag its extension declares, and the only sane reading of it is all-or-nothing: an adult
 * source's newest page is twenty-four adult covers.
 *
 * Structurally typed rather than taking a `SourceAdapter` so the visibility module keeps depending on
 * nothing, exactly as `visible()` does.
 *
 * Undefined `isNsfw` means allowed, matching `visible()`'s rule about unrated content: only Suwayomi tells
 * us anything, and treating every built-in and custom site as adult would empty Discover for a capped
 * account rather than filter it.
 *
 * Since v0.73.0 the admin can say it too: a source rated Adult only (`sourceRatedAdult`) is refused exactly as a
 * flagged one is, whatever its extension declares, built-in and added sites included. Reintroduce by reading the
 * flag alone: the latest, popular, detail and add steps of sourceAdultRating.int.test.ts answer the capped account
 * again.
 */
export function sourceAllowedFor(src: { id?: string; isNsfw?: boolean } | null | undefined, maxAgeRating: number | null): boolean {
  if (!src?.isNsfw && !sourceRatedAdult(src)) return true;
  return maxAgeRating === null || maxAgeRating >= ADULT_RATING;
}

/**
 * Whether the 18+ filter has anything configured beyond 18+ libraries, as this viewer would meet it.
 *
 * Only a yes/no, never the lists: the genre and source names are admin settings, and a member needs to
 * know that a reveal would change something, not what it would change. `ctx` must be built with
 * `hideAdult: true`, because `viewCtxFor` only loads the lists for a request that is hiding.
 *
 * False for an account capped below 18, for the same reason `/api/libraries` drops 18+ libraries for it:
 * the reveal is never offered to someone the lists are treating as too young, so their filter stays on.
 */
export function adultFilterConfigured(ctx: ViewCtx): boolean {
  if (ctx.maxAgeRating !== null && ctx.maxAgeRating < ADULT_RATING) return false;
  return (ctx.adultGenres ?? []).length > 0 || (ctx.adultSources ?? []).length > 0 || (ctx.adultLibraries ?? []).length > 0;
}

/**
 * Whether the switch hides a series from this viewer for its OWN 18+ rating (discussion #542). `browsable()` hides it
 * wherever its library stands, but nothing above counts it: on a server with no 18+ library, genre or source, rating one
 * series 18+ took it off every shelf and offered no Show 18+ to bring it back. A yes/no over series the viewer may open,
 * so an account capped below 18 is told nothing.
 */
export async function adultSeriesRated(ctx: ViewCtx): Promise<boolean> {
  if (ctx.maxAgeRating !== null && ctx.maxAgeRating < ADULT_RATING) return false;
  const p = new Params();
  const rows = await q<{ hit: number }>(
    `SELECT 1 AS hit FROM lib_series s LEFT JOIN series_overrides o ON o.series_id = s.id
      WHERE ${visible('s', ctx, p)} AND COALESCE(o.age_rating, s.age_rating, 0) >= ${ADULT_RATING}
        AND NOT COALESCE(o.adult_exempt, false) LIMIT 1`, p.values);
  return rows.length > 0;
}

/**
 * Whether a source belongs in a LISTING for this viewer: Discover's source list, the latest and popular
 * rails, and the cross-source search fan-out.
 *
 * This is to `sourceAllowedFor` what `browsable()` is to `visible()`. The permission is unchanged and still
 * lives in `sourceAllowedFor`; this adds the same 18+ SURFACING filter every library listing already
 * applies. Without it "Show 18+" was half a switch: 18+ libraries left the shelf while Discover went on
 * offering the adult sources they came from, so adult covers still turned up unasked -- which is the one
 * thing the switch exists to answer. An admin, or any member with no age cap, saw them whatever it was set
 * to, because the age cap was the only input.
 *
 * Deliberately NOT used by the by-id routes. A source asked for by name gets the same deal a hidden library
 * gets: a link, a bookmark and a download already running all keep working while the switch is off. Hiding
 * is tidying. Refusing something explicitly asked for is a permission, and the permission is the age cap.
 */
export function sourceBrowsableFor(src: { id?: string; isNsfw?: boolean } | null | undefined, ctx: ViewCtx): boolean {
  if (!sourceAllowedFor(src, ctx.maxAgeRating)) return false;
  if (!ctx.hideAdultLibraries) return true;
  if (src?.isNsfw || sourceRatedAdult(src)) return false;
  // Rated Adult only by the admin even though its extension does not say so, as this request read the list. The list is
  // lowercased on the way in, so the comparison is too.
  return !(src?.id && (ctx.adultSources ?? []).includes(String(src.id).toLowerCase()));
}

/**
 * The viewer for one request.
 *
 * Called once per handler. Everything downstream -- every SQL source, the image server, OPDS -- inherits
 * whatever this returns, which is the point: there is one decision, in one place, rather than a predicate
 * each route has to remember.
 *
 * Admins are unrestricted, always, and any grant rows for an admin are ignored. Otherwise the same class of
 * bug as "the last admin disables themselves" reappears here, with a worse recovery story.
 *
 * No grant rows means every library, NOT none. Seeding a row per user per library on migration has a worse
 * failure mode: a seed that half-runs locks people out of everything, whereas this one's failure mode is
 * "sees exactly what they saw yesterday". It is also why the empty list must never come from a `|| []`.
 */
export async function viewCtxFor(
  userId: string | null,
  role?: string,
  /**
   * Per-request browsing options. `hideAdult` is the 18+ surfacing filter and is deliberately OUTSIDE the
   * admin short-circuit below: an admin is exempt from the age CAP because that is a permission, but they
   * asked for a tidy home screen like everyone else.
   */
  opts?: { hideAdult?: boolean },
): Promise<ViewCtx> {
  // Through the server's switch too (#406), for the callers that decide without a request's query: OPDS's own
  // Show 18+, /api/adult-filter's question.
  const hideAdultLibraries = !!opts?.hideAdult && adultHiding;
  // Komga mode has its own libraries and its own restrictions, enforced by Komga. Do not pretend to enforce
  // a model this backend does not have. Only an EXPLICIT 'komga' takes this branch: with `!== 'owned'` an
  // unset or misspelled variable handed every account an unrestricted context on the path that governs page
  // bytes and OPDS downloads. Fail closed, into the restricted model below.
  if (process.env.LIBRARY_BACKEND === 'komga') {
    return { userId, libraryIds: null, maxAgeRating: null, hideAdultLibraries: false, adultGenres: [], adultSources: [] };
  }
  // Loaded even for an admin: the 18+ switch is a surfacing preference everyone has, not a restriction
  // only capped accounts carry, and an admin is exactly who turns it on to tidy their own home screen.
  const { genres: adultGenres, sources: adultSources, libraries: adultLibraries, scopes: adultGenreScopes } = hideAdultLibraries
    ? await adultFilter()
    : { genres: [] as string[], sources: [] as string[], libraries: [] as string[], scopes: {} as Record<string, string[]> };
  const lists = { adultGenres, adultSources, adultLibraries, adultGenreScopes };
  if (!userId) {
    return { userId, libraryIds: null, maxAgeRating: null, hideAdultLibraries, ...lists };
  }
  // Deliberately NOT caught. Both restrictions are expressed by a NON-null value, so any fallback here is a
  // fallback to "unrestricted": `.catch(() => [])` collapsed through `rows.length ? ... : null` into
  // `libraryIds: null`, and `.catch(() => null)` into `maxAgeRating: null`. A database hiccup therefore handed
  // a capped account a context field-identical to SYSTEM_CTX, on the same path that governs page bytes and
  // OPDS downloads (see visibleBookFile below).
  //
  // The contract at the top of this file already says an empty list "must never be produced by a `|| []`
  // fallback -- that would turn a lookup failure into a silent lockout instead of an error". Letting the
  // failure surface is that rule applied in the safe direction: an error the caller reports, not a widening
  // nobody sees.
  const [rows, cap] = await Promise.all([
    q<{ library_id: string }>('SELECT library_id FROM user_libraries WHERE user_id = $1', [userId]),
    one<{ max_age_rating: number | null; disabled: boolean }>('SELECT max_age_rating, disabled FROM users WHERE id = $1', [userId]),
  ]);
  // No account behind the id (deleted while a cookie or token signed for it still lives), or a disabled one: it
  // sees nothing. Without this a vanished row read as null for BOTH restrictions -- the same "fallback to
  // unrestricted" as above, with the deleted grants widening the viewer to every library and no age cap.
  if (!cap || cap.disabled) return { userId, libraryIds: [], maxAgeRating: 0, hideAdultLibraries, ...lists };
  if (role === 'admin') return {userId,libraryIds:null,maxAgeRating:null,hideAdultLibraries,...lists};
  // A capped account is refused the sources rated Adult only from the in-memory copy (sourceRatedAdult). A boot that
  // could not read it leaves it empty, which would let this account in: read it first, and fail as the reads above do.
  if (cap.max_age_rating !== null && cap.max_age_rating < ADULT_RATING && !ratedAdultRead) await loadAdultSources();
  return {
    userId,
    libraryIds: rows.length ? rows.map((r) => r.library_id) : null,
    maxAgeRating: cap?.max_age_rating ?? null,
    hideAdultLibraries,
    ...lists,
  };
}

/**
 * The absolute path of a chapter file, but only if this viewer may see its series.
 *
 * The image server's helper was `SELECT file, root FROM lib_books WHERE id = $1` with no series join and no
 * visibility check at all, so a book id alone yielded raw page bytes -- including for a series that had been
 * deleted. OPDS's file download had the same shape. One resolver now guards both.
 *
 * Returns null when the book does not exist OR the viewer may not see it. The caller must not distinguish
 * the two: "no such chapter" and "not yours" should look identical from outside. The page count and series come along
 * for OPDS page streaming, which records where a reader got to (routes/opds.ts).
 */
export async function visibleBookFile(bookId: string, ctx: ViewCtx): Promise<{ file: string; root: string; pages: number; series_id: string } | null> {
  const p = new Params();
  const id = p.add(bookId);
  return (await one<{ file: string; root: string; pages: number; series_id: string }>(
    `SELECT b.file, b.root, b.pages, b.series_id FROM lib_books b
       JOIN lib_series s ON s.id = b.series_id
      WHERE b.id = ${id} AND ${visible('s', ctx, p)}
        -- A notice chapter the admin hides (lib/noticeChapters.ts) has no pages to give, as booksSrc has no row.
        AND NOT ${noticeBook('b.id')}`,
    p.values as any[],
  )) ?? null;
}

/** The same question for a series id: may this viewer see it at all? */
export async function seriesVisible(seriesId: string, ctx: ViewCtx): Promise<boolean> {
  const p = new Params();
  const id = p.add(seriesId);
  const r = await one<{ id: string }>(
    `SELECT s.id FROM lib_series s WHERE s.id = ${id} AND ${visible('s', ctx, p)}`,
    p.values as any[],
  );
  return !!r;
}
