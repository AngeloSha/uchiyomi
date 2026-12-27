// Loose shapes for the Komga DTOs we consume (only the fields Uchiyomi uses).
import type { LiveVerdict, StageLine } from './sourceEvidence';
import type { Said } from './said';

export interface UchiyomiFlags {
  favorite: boolean;
  /** The viewer's own stars, 1–5, or null when they have not rated it. */
  rating: number | null;
  unread?: number;
  newCount?: number;
  /**
   * v0.58.0: what AniList says of the series, beside the viewer's own stars -- `score` its average score, 0–100 (shown
   * "84%"), and `popularity` how many AniList users have it on a list (shown compact, "312K"); each null when AniList has
   * none. Null when the series has no checked AniList link or nothing was fetched yet, absent from an older server.
   */
  anilist?: AniListNumbers | null;
  /** v0.58.0: when this viewer last read a chapter of it (ISO); null for never, absent from an older server. */
  lastReadAt?: string | null;
  /**
   * v0.61.0: the release radar -- the server's estimate of when the next chapter comes (bff lib/releaseRadar.ts). Null
   * while nothing dates the series or it has no source; absent from an older server. lib/radar.ts says it in words.
   */
  radar?: SeriesRadar | null;
}

/**
 * The release radar (v0.61.0, `yomi.radar`), ISO times. `nextAt`/`dueUntil` bound the estimate, null when the rhythm is
 * too uneven or too short or the series ended or is on hiatus; from `quietAfter` on the series is quiet. `every` is the
 * median gap in days, `steady` whether it keeps one weekday. Always shown as an estimate ("~Friday", "usually Fridays").
 */
export interface SeriesRadar {
  nextAt: string | null;
  dueUntil: string | null;
  quietAfter: string | null;
  lastAt: string | null;
  every: number | null;
  kind: CadenceKind;
  steady: boolean;
  ended: boolean;
  basis: 'source' | 'arrival' | null;
}

/** AniList's average score (0–100) and popularity for a series (v0.58.0, `yomi.anilist`). */
export interface AniListNumbers {
  /**
   * v0.60.0: the AniList entry's id -- the series page's AniList tile links to `https://anilist.co/manga/<id>`. Absent
   * from an older server, and the tile is then not a link.
   */
  id?: string | null;
  score: number | null;
  popularity: number | null;
}

export interface SeriesMetadata {
  title?: string;
  status?: string;
  summary?: string;
  readingDirection?: 'LEFT_TO_RIGHT' | 'RIGHT_TO_LEFT' | 'VERTICAL' | 'WEBTOON';
  author?: string;
  publisher?: string;
  genres?: string[];
  tags?: string[];
  ageRating?: number | null;
  language?: string;
}

/**
 * One place the updater asks about a series. The row it was added from is `primary`; the rest were followed
 * later from Find missing chapters, or by the add itself (`auto`, v0.36.0: the dialog's "Also check the
 * other sources" switch, judged server-side by the same 90 % rule). `registered` is false when the adapter
 * is no longer installed -- the row is kept so the choice survives a reinstall, but nothing can be fetched
 * from it meanwhile.
 */
export interface SeriesSource {
  sourceId: string;
  name: string;
  sourceSeriesId: string;
  primary: boolean;
  checkedAt: string | null;
  chapters: number | null;
  registered: boolean;
  /** Followed by the add, not by a person (`added_by IS NULL`). Absent from an older server. */
  auto?: boolean;
  /**
   * v0.54.0: whether updates can use it (bff lib/sourceStanding.ts): working, cooling down, failing, switched off, or not
   * loaded. A follower that works is what the Sources sheet offers Make main for. Absent from an older server.
   */
  standing?: 'usable' | 'cooling' | 'failing' | 'off' | 'not_loaded';
  /**
   * v0.81.0, an automatic follow only: when it was followed, and what found it (bff lib/seriesSources.ts): the scout
   * (its other sources could not get its chapters), the sweep's hunt for a failed or short chapter, the repair's search
   * for a gap, or the add itself. Null or absent otherwise, and from an older server.
   */
  followedAt?: string | null;
  foundFor?: 'scout' | 'failed_chapter' | 'short_chapter' | 'gap' | 'add' | null;
  /**
   * v0.82.0: a backup extension's source (bff lib/backupExtensions.ts): one Uchiyomi installed by itself to finish
   * downloads, and removes again once nothing needs it. Absent from an older server.
   */
  backup?: boolean;
}

/**
 * One row of `GET /api/trackers` (bff/src/lib/trackers.ts `statusFor`): every provider the server knows,
 * connected or not, for the requesting person. `label` / `tokenHelp` come from the server so the UI never
 * hardcodes the provider list. The import page reads this to offer a tracker list; app/profile/page.tsx
 * keeps its own local copy of the same shape (its card predates this file's) -- left as it is rather than
 * widen the v0.36.0 change, and worth folding into this one when that page is next edited.
 */
export interface TrackerStatus {
  label?: string;
  tokenHelp?: string;
  provider: string;
  connected: boolean;
  accountName: string | null;
  expiresAt: string | null;
  expiringSoon: boolean;
  lastSyncAt: string | null;
  lastError: string | null;
  /** Only a new token mends it (#246, bff lib/trackers.ts needsReconnect); a rate limit or an outage never sets it. */
  needsReconnect?: boolean;
  /** v0.73.0: the service asked us to wait (a rate limit), so pushes go slowly; never an error. */
  slowedDown?: boolean;
}

/**
 * Why a candidate source was or was not followed at add time. `followed` is the one good answer; the rest
 * are the server's reasons, each of which the dialog turns into a sentence (`autoFollowWhy` in
 * AddSeriesDialog.tsx) -- a code this list does not know is printed as-is so it is at least visible.
 */
export type FollowWhy = 'followed' | 'numbering_differs' | 'title_differs' | 'unreachable' | 'too_few_listed' | 'not_tried' | 'cap' | 'unavailable'
  // v0.52.0 (#123): the source is in another language than the series (bff lib/autoFollow.ts, the language guard).
  | 'language_differs'
  // #116: the series is numbered by posting order, and no other source's numbers line up with it (bff lib/autoFollow.ts).
  | 'posting_order';

export interface AutoFollowResult {
  source: string;
  name: string;
  /** How the candidate source titles it, so a person can see the two sides of the match. */
  theirTitle: string | null;
  followed: boolean;
  /** Share of the primary listing's numbers the candidate also lists, 0..1; null when it was never compared. */
  coverage: number | null;
  why: FollowWhy;
}

/**
 * The add-time auto-follow, as it lands on the download job card (`GET /api/sources/jobs`). `done` flips once
 * every candidate has an answer; the dialog polls the card every 2 s anyway, and a closed dialog loses
 * nothing because the Sources & translations sheet shows whatever was followed.
 */
export interface AutoFollow {
  done: boolean;
  results: AutoFollowResult[];
}

/**
 * Which scanlation groups to prefer, which to refuse, and how long to hold a chapter for a preferred group.
 * `patienceDays: null` means "whatever the server default is"; 0 means take the best copy available now.
 * Stored per series as an override, or on the server as the default; the same shape in both places.
 */
export interface StoredPrefs {
  priority: string[];
  blocked: string[];
  patienceDays: number | null;
}

/** One language edition of a work, as GET /api/series/:id lists them (v0.52.0, #72). */
export interface EditionRow {
  seriesId: string;
  /** BCP-47: en, es-419, pt-BR. */
  lang: string;
  title: string;
  booksCount: number;
  /** The edition the page is showing. */
  current: boolean;
  /** This viewer's highest finished chapter there, or null. */
  lastRead: number | null;
}

/**
 * The work a series is a language edition of (v0.52.0). The lists send `langs` -- the work's languages this viewer may
 * browse, oldest edition first -- and GET /api/series/:id sends `workId` and `editions` instead. Null on a series on
 * its own, or one whose every sibling is out of the viewer's sight.
 */
export interface SeriesEdition {
  langs?: string[];
  workId?: string;
  editions?: EditionRow[];
}

export type TitleArtStyle = 'auto' | 'action' | 'fantasy' | 'scifi' | 'soft' | 'noir' | 'plain';
export interface SeriesTitleArt {
  mode: 'automatic' | 'custom' | 'text';
  style: TitleArtStyle;
  status: 'ready' | 'pending' | 'missing' | 'error' | 'disabled';
  version: number;
  logoUrl: string | null;
  language: 'en' | 'original' | null;
  showReadableTitle: boolean;
  attribution: null | { source: 'Uchiyomi logo library' | 'Wikimedia Commons' | 'Cover lettering'; sourceUrl: string | null; artist: string | null; license: string | null; licenseUrl: string | null };
}

export interface Series {
  /** Account-owned copy; authorization is always enforced by the server. */
  isPrivate?: boolean;
  /** Admins only: the library it is in. */
  library?: { id: string; name: string };
  /** The reading defaults of the library the series is in (#235): the content's look, never a theme; null when it has none. */
  libraryReader?: { mode?: 'vertical' | 'paged'; spread?: boolean; pagedDirection?: 'ltr' | 'rtl' | 'series' } | null;
  /** Whether the scheduled updater fetches new chapters for this series. */
  autoUpdate?: boolean;
  /** The folder on disk, relative to the library root. Only sent to admins, for the rename control. */
  folder?: string;
  /** Admins only (v0.52.0, #136): the folder as full paths on the server, one per root its chapters are under. */
  paths?: string[];
  /** The language the series is in (v0.52.0): its own, else its main source's, else the server's unstated one. */
  lang?: string;
  /** Admins only (v0.52.0): whether `lang` is the series' own rather than inferred -- Edit details' "Automatic". */
  langStated?: boolean;
  /** Admins only (v0.52.0): the language "Automatic" means -- what the main source declares, else the unstated one. */
  langAuto?: string;
  /** The work this series is a language edition of, or null on its own (v0.52.0). */
  workId?: string | null;
  edition?: SeriesEdition | null;
  id: string;
  libraryId: string;
  /** Whether an admin filed this series into that library by hand, rather than the folder rule doing it. */
  libraryPinned?: boolean;
  name: string;
  created?: string | null; // when the series entered the library
  booksCount: number;
  booksReadCount: number;
  booksUnreadCount: number;
  booksInProgressCount: number;
  metadata: SeriesMetadata;
  booksMetadata?: { summary?: string; genres?: string[]; tags?: string[] };
  color?: string | null;
  /**
   * What the updater's source said when it last asked. `null` means never asked, which is a different
   * thing from asked-and-nothing-new -- and `missing: null` inside it means asked and the source did not
   * answer, which is a third. The UI has to tell all three apart or it invents news.
   */
  source?: { missing: number | null; chapters: number | null; checkedAt: string } | null;
  yomi?: UchiyomiFlags;
  artVersion?: number; // bumps when an admin edits the cover/banner → cache-busts the image URLs
  /** Cached title artwork; absent on older servers, which retain the styled readable title. */
  titleArt?: SeriesTitleArt;
  /**
   * v0.51.0: the banner the server makes from the series' own pages, for a series with no banner of its own --
   * `{seed}` once one is made (lib/art.ts autoHeroUrl), null when it has a banner, is 18+, or none is made (yet).
   * Absent on older servers.
   */
  autoHero?: { seed: number } | null;
  /**
   * A list's items only (GET /api/collections/:id, v0.55.7, #164), for its sorts: when this reader last read in the
   * series, and when its newest chapter arrived. null for never / no chapter; absent everywhere else.
   */
  lastReadAt?: string | null;
  latestChapterAt?: string | null;
  overrides?: {
    title: string | null; summary: string | null; cover: string | null; banner: string | null;
    author: string | null; status: string | null; genres: string[] | null; ageRating: number | null;
    /** "Always show": exempt from the 18+ filter (a shelf switch, not an age limit). Absent on older servers. */
    adultExempt?: boolean;
    /** The admin's reading direction for this series; null follows `detectedDirection`. Absent before v0.48.0. */
    readingDirection?: SeriesMetadata['readingDirection'] | null;
    /** The admin's series type (notice chapters); null follows `detectedType`. Absent on older servers. */
    seriesType?: Exclude<SeriesType, 'unknown'> | null;
  };
  /**
   * Admins only (v0.48.0): what the evidence alone says about the reading direction, and which evidence --
   * the chapter's ComicInfo, the followed source, or AniList. null when nothing has said.
   */
  detectedDirection?: { direction: NonNullable<SeriesMetadata['readingDirection']>; from: 'comicinfo' | 'source' | 'anilist' | null } | null;
  /** Every source the updater asks for this series, primary first. Sent to every viewer. */
  sources?: SeriesSource[];
  /** This series' own scanlator overrides, or null when it follows the server defaults. Admins only. */
  scanlatorPrefs?: StoredPrefs | null;
  /** This series' own source order, most preferred first; null when the server-wide order applies. Admins only. */
  sourcePrefs?: { priority?: string[] } | null;
  /** Admins only: this series' own chapter-name borrowing switch; null follows the server setting. */
  borrowNames?: boolean | null;
  /** Admins only: whether names are borrowed for this series once the server setting is applied. */
  borrowNamesEffective?: boolean;
  /**
   * The type the notice-chapter switches go by -- the override, else the evidence's, else unknown. Every viewer since
   * v0.61.0 (the reader's automatic mode reads it); admins only before, so an older server sends members nothing.
   */
  seriesType?: SeriesType;
  /** Admins only: what the evidence alone says the series is, and which evidence. null when nothing has said. */
  detectedType?: { type: Exclude<SeriesType, 'unknown'>; from: 'genre' | 'source' | 'anilist' | 'webtoon' | null } | null;
  /** Admins only: this series' own notice-chapter switch; null follows its type's. */
  hideNotices?: boolean | null;
  /** Admins only: whether its notice chapters (numbered N.x) are hidden once its type's switch is applied. */
  hideNoticesEffective?: boolean;
  /** Admins only: how many of its chapters that hides right now. */
  hiddenNotices?: number;
  /** Admins only (#240): how many chapter numbers an admin hid from it, for More's Show hidden chapters. */
  hiddenChapters?: number;
  /**
   * Admins only (v0.55.3, #147): the rule the notice switches hide by -- true, chapters numbered like 12.5 with 3 pages
   * or fewer; false, every chapter numbered like 12.5. Settings' "Only hide short ones".
   */
  hideNoticeShortOnly?: boolean;
}

/** What kind of comic a series is (bff lib/seriesTypeSignals.ts), as the notice-chapter switches go by it. */
export type SeriesType = 'manga' | 'manhwa' | 'manhua' | 'webtoon' | 'comic' | 'unknown';

export interface ReadProgress {
  page: number;
  completed: boolean;
  readDate?: string;
  lastModified?: string;
}

export interface BookMetadata {
  title?: string;
  number?: string;
  numberSort?: number;
  summary?: string;
  releaseDate?: string;
}

export interface Book {
  id: string;
  /** where this book was last read, when that was another device (see /api/home) */
  lastDevice?: { id: string; name: string | null; at: string } | null;
  /** v0.61.0, Home's Pick back up: when the reader last read in the series (see /api/home `pickUp`). */
  stoppedAt?: string | null;
  seriesId: string;
  seriesTitle: string;
  name: string;
  number: number;
  /**
   * The last chapter of a file holding several (v0.55.2, #150): `Batman 01-07` is `number` 1 and `numberEnd` 7, and
   * `metadata.number` reads "1–7". Null or absent for one chapter. `number` stays the start: the book's place.
   */
  numberEnd?: number | null;
  media: { pagesCount: number; mediaType?: string; status?: string };
  metadata: BookMetadata;
  readProgress?: ReadProgress | null;
  /** The group that released the copy on disk, as the source showed it. Null when the source did not say. */
  scanlator?: string | null;
  /** The adapter this copy was fetched from. Null for files that arrived any other way. */
  sourceId?: string | null;
  /**
   * The chapter's own name, as its source gave it ("The Return"), or null when it gave none. Never derived from
   * the filename: `name` and `metadata.title` are that, and on a library built by hand they are the file.
   */
  chapterName?: string | null;
  /**
   * The file is absent but the chapter remains as a tombstone carrying its identity and everyone's progress.
   * `prunedReason` distinguishes deliberate deletion from a file that Verify or Rescan found missing.
   */
  pruned?: boolean;
  /**
   * Why a pruned chapter's file is gone: 'deleted' by a deliberate delete, 'missing' by Verify chapter files,
   * 'rescan_missing' when Rescan found somebody's own file absent, and null for the read cleanup, a chapter's own
   * delete or an older mark. Null or absent while the chapter has its file. The row's chip is worded by it.
   */
  prunedReason?: 'deleted' | 'missing' | 'rescan_missing' | null;
  /**
   * The file lives under the downloads root, i.e. Uchiyomi fetched it and can fetch it again. Only these
   * may be deleted from the server or fetched again: a chapter in a library somebody assembled by hand is
   * theirs, not the updater's, and no button here may touch it.
   */
  owned?: boolean;
  /**
   * The 1-based numbers of the pages the source never served, when the chapter was saved short (v0.40.0:
   * at least 80 % of its pages arrived, so the file holds a flat placeholder at each of these). Null or
   * absent means the chapter is whole. The page COUNT is unchanged by construction -- a placeholder is a
   * real page in the archive -- so progress and bookmarks keep meaning what they meant; the sweep refills
   * the holes and clears this when the last one lands.
   */
  missingPages?: number[] | null;
  /** Admins only (v0.52.0, #136): the chapter file's full path on the server, for its menu's Copy file path. */
  path?: string;
}

/**
 * Why a chapter the sources list is not on this server.
 *   missing  nobody has asked for it yet (or the updater has not reached it)
 *   held     a preferred group has not released it and the patience window is still open
 *   blocked  every copy on offer is from a blocked group -- unblock first, it cannot be fetched
 *   failed   the downloader gave up on it (`attempts` says how many times)
 *   floor    below the series' Latest-N floor; Find missing chapters is the way to reach it
 *   archive  an active slow archive will fetch it (#117): available, under the retry cap, below its boundary
 *   covered  another site's split of a chapter this server holds (v0.50.0): never fetched by itself, still fetchable
 *   deleted  never sent by the server: a chapter whose file was deleted on purpose, drawn as a ghost on the series
 *            page under the admin's "Show deleted chapters as ghosts" (lib/chapterRows.ts ghostOfDeleted)
 */
export type GhostWhy = 'missing' | 'held' | 'blocked' | 'failed' | 'floor' | 'archive' | 'covered' | 'deleted';

/** A chapter the sources list that has no row in the library: what the updater knows about it, as of its last check. */
export interface Ghost {
  /** A deliberate tombstone keeps its original identity; absent for a source-only listing row. */
  bookId?: string;
  number: number;
  /** End of a deleted range chapter. Source-only listing rows are one number. */
  numberEnd?: number | null;
  title: string | null;
  publishedAt: string | null;
  /** The group of the copy the scanlator rules would take. Null when the source did not say. */
  scanlator: string | null;
  /** Every group that released this number, across every followed source. */
  groups: string[];
  sourceId: string;
  sourceName: string;
  why: GhostWhy;
  /** True only for an existing lib_books tombstone rendered with the ghost treatment. */
  deleted?: true;
  attempts?: number;
  /** The downloader's last error text. Admins only; absent for everyone else. */
  reason?: string;
  /**
   * Only on `held`: the preferred group the chapter is waiting for, and whole days of patience left. Absent
   * when no preferred group survives the blocklist (the caption then says "a preferred group") and on a
   * server older than v0.34.0.
   */
  waitingFor?: string;
  waitDaysLeft?: number;
  /**
   * The viewer marked this number read although the server does not hold it (#69). Only ever `true`; absent
   * for everyone with no mark on it, and on a server older than v0.43.0.
   */
  read?: boolean;
}

export interface Listing {
  /** Deleted single-chapter rows whose every known source copy is blocked. The progress/history row is retained. */
  blockedDeletedBookIds?: string[];
  /** When the updater last wrote this list, or null when it never has. Stale beats empty, so the age is shown. */
  checkedAt: string | null;
  content: Ghost[];
  /** This series' slow archive (#117), or null; absent from a server older than v0.49.0. */
  archive?: import('./archive').ListingArchive | null;
  /** How the series is numbered and what waits for an admin (v0.49.0, #116; lib/numbering.ts). Absent from an older server. */
  numbering?: import('./numbering').NumberingSummary | null;
  /**
   * The admin's "Show deleted chapters as ghosts" (bff lib/deletedGhosts.ts): a chapter whose file was deleted on
   * purpose is drawn as a ghost row rather than as a deleted chapter. Absent from an older server, which reads as off.
   */
  deletedAsGhosts?: boolean;
}

/** How often a group ships, read off the median gap of its last dated releases. `unknown` with fewer than two dates. */
export type CadenceKind = 'daily' | 'weekly' | 'monthly' | 'irregular' | 'unknown';
export interface Cadence {
  kind: CadenceKind;
  /** The median gap in days, or null when there were not enough dates to take one. */
  intervalDays: number | null;
  /** Days since the newest dated release, or null when none was dated. */
  daysSince: number | null;
  /** The group has gone quiet by its own standard: longer than three intervals (at least a fortnight), or 45 days. */
  quiet: boolean;
}

/**
 * One scanlation group's record on a series: what it released, how fast, and how much of it this server
 * holds. `chapters` is the group's numbers ascending; `first`/`last` are null when it released nothing dated
 * or numbered. Served by `GET /api/series/:id/groups` to any viewer, and by the admin scanlators route with
 * the prefs alongside.
 */
export interface GroupStat {
  name: string;
  releases: number;
  first: number | null;
  last: number | null;
  lastReleaseAt: string | null;
  cadence: Cadence;
  onDisk: number;
  chapters: number[];
  langs: string[];
  /**
   * Twelve flags, oldest week first, newest (this week) last: true when the group released in that week.
   * The activity strip is drawn from it. Absent from a server older than v0.34.0, in which case no strip.
   */
  weeks?: boolean[];
}

export interface SeriesGroups {
  checkedAt: string | null;
  content: GroupStat[];
}

/**
 * One copy of a chapter number as a source lists it. ⚠️ There is no `sourceId` field: `key` is
 * `${source}:${sourceId}` and a source id can itself contain `:` (`ext:fake`), so the id is recovered by
 * stripping the known `source` prefix (`copySourceId` in lib/groupFilter.ts), never by splitting on `:`.
 */
export interface VersionCopy {
  key: string;
  source: string;
  sourceName: string;
  groups: string[];
  scanlator: string | null;
  lang: string | null;
  pages: number | null;
  publishedAt: string | null;
  /** The copy the scanlator rules would take. */
  chosen: boolean;
  /** Every group of this copy is blocked by the effective prefs. Still fetchable by an explicit pick. */
  blocked: boolean;
  /** The file on this server for the number came from this copy. */
  onDisk: boolean;
  /** The copy's own title (v0.49.0): posts that share a number are told apart by it (lib/versions.ts). */
  title?: string | null;
  /**
   * v0.62.0: the copy's language when it is known to be another than the series' -- a copy the server never takes.
   * Absent from an older server.
   */
  otherLanguage?: string | null;
}

/**
 * v0.62.0: the chapters on the server known to be in another language than the series', each of which a copy in the
 * series' language can replace -- the notice above the chapter list (components/LanguageNotice.tsx).
 */
export interface OtherLanguage {
  /** The series' language: the one they are fetched again in. */
  series: string;
  /** The languages they are in, most chapters first. */
  langs: string[];
  /** The chapters, for Fetch again (POST /api/admin/series/:id/chapters/refetch). */
  bookIds: string[];
}

export interface Versions {
  checkedAt: string | null;
  /** v0.62.0; absent from an older server. */
  otherLanguage?: OtherLanguage | null;
  content: { number: number; copies: VersionCopy[] }[];
}

/** A group name the server has seen anywhere, with how busy it is: chapters on disk and numbers listed by the sources. */
export interface KnownGroup {
  name: string;
  onDisk: number;
  listed: number;
  series: number;
}

/** GET /api/admin/settings, the languages Admin → Providers sets (v0.52.0, #123). Codes are the app's (BCP-47). */
export interface LanguageSettings {
  /** The MangaDex languages besides English that are on. */
  mangadex_langs: string[];
  /** Every language MangaDex is offered in, English first. English is always on. */
  mangadex_available: string[];
  /** The language of sources and series that do not say which they are in. */
  unstated_lang: string;
}

export interface PageInfo {
  number: number;
  /** A stable page slot removed by an admin; never shown as a reading page. */
  removed?: true;
  restorable?: boolean;
  /** Archive revision used to invalidate immutable image URLs after an edit. */
  contentVersion?: string;
  /** Set by the server when this page recurs across chapters of the series -- a credit page, an advert. */
  junk?: boolean;
  /**
   * Set by the server when this page is a placeholder: the source never served it and the chapter was
   * saved short (`Book.missingPages`). The bytes behind it are a flat panel, so the reader draws the
   * explanation over it rather than letting a blank page read as a broken image.
   */
  missing?: true;
  /**
   * #229, with ?spreads=1 only: this page and the next are one double-page spread a source served as two files, and which
   * side of the spread the next page is on (bff lib/spreadJoin.ts joinDirection).
   */
  join?: 'rtl' | 'ltr';
  /**
   * v0.89.0 (#262): this account's own word on this page and the next (lib/spreadMarks.ts): `join` shows them as one
   * spread, `split` takes the detector's join apart. Sent whether or not ?spreads=1 was asked.
   */
  mark?: 'join' | 'split';
  fileName: string;
  mediaType: string;
  width?: number;
  height?: number;
  sizeBytes?: number;
}

export interface Page<T> {
  content: T[];
  totalElements: number;
  totalPages: number;
  number: number;
  size: number;
  first: boolean;
  last: boolean;
}

/**
 * Admin -> Health (`GET /api/admin/health`), mirroring `bff/src/lib/health.ts`.
 *
 * These live here rather than in app/admin/page.tsx because HealthActions.tsx renders the chips and the
 * page mounts them: with the shapes declared in the page, the component would have had to import from a
 * Next route file that imports the component back, which is a cycle.
 */
export type HealthAction =
  | 'fix_short' | 'confirm_short' | 'delete' | 'fill' | 'retry'
  | 'test' | 'unblock' | 'disable' | 'merge' | 'solver_reset'
  | 'ignore' | 'unignore'
  // #72: point the extension engine's own Cloudflare helper at Uchiyomi's (POST /api/admin/extensions/solver).
  | 'engine_solver'
  // #116, the chapter numbering check: review the plan of a renumbering and confirm it, or keep the numbers the
  // source gives (GET/POST /api/admin/series/:id/numbering).
  | 'renumber' | 'keep_numbers'
  // v0.49.1: look for other sources for every series whose main source is `sourceId` (POST /api/admin/sources/find).
  | 'find_sources'
  // v0.52.0 (#72): a duplicate pair in two languages, linked as editions of one work (POST /api/admin/series/:id/editions).
  | 'link_editions'
  // v0.54.0: move every series whose main source is `sourceId` -- off or failing -- to a working source, in one Replace
  // run (POST /api/admin/sources/find in its replace mode); the source and the frozen-series rows offer it.
  | 'replace_source'
  // v0.55.0: a frozen series whose source is over the extension engine's source limit. Opens Admin → Sources on that
  // source, where one nothing uses can be switched off to make room (no server action).
  | 'free_slot'
  // v0.72.0, Chapter files: Fetch again for the row's `bookIds` (POST /api/admin/series/:id/chapters/refetch), the
  // series page's own route: each old file is kept until its new copy lands.
  | 'refetch'
  // The same chapter saved twice, two files of one chapter in one series: Keep one of each for the row's series
  // (POST /api/admin/series/:id/chapters/keep-once), confirmed first.
  | 'keep_one';

/** One step of the nightly repair (`bff/src/lib/repair.ts`), as `POST /api/admin/tasks/repair/run` takes it. */
export type RepairStep = 'solver' | 'count' | 'failures' | 'short' | 'gaps' | 'groups' | 'names' | 'directions' | 'details';

export interface HealthItem {
  seriesId?: string;
  /** Every series this item is about. The duplicates check needs both, so a merge can act on them. */
  seriesIds?: string[];
  titles?: string[];
  title: string;
  detail: string;
  /**
   * v0.49.1: `detail`, and `title` where the server wrote it in English ("Cloudflare helper", a folder), as codes
   * lib/said.ts words in the reader's language. Absent: shown as sent (a folder's own error, an older server).
   */
  detailSaid?: Said[];
  titleSaid?: Said;
  /**
   * Listed for reference, never a reason to warn -- a source switched off, a short chapter the admin has
   * already confirmed. A check's status is decided by the items WITHOUT this flag, and they render dimmed.
   */
  info?: boolean;
  /** What an action acts ON: one chapter (short), several (impossible numbers), a source, a gap run. */
  bookId?: string;
  bookIds?: string[];
  number?: number;
  numbers?: number[];
  /** A `keep_one` row: how many chapters the series holds twice (bookIds and numbers are capped). */
  pairs?: number;
  sourceId?: string;
  /**
   * The duplicate pair's suggested survivor: the id inside `seriesIds` a merge should keep. Since v0.57.0 the copy whose
   * main source still works (`usable` or `cooling`), then the one with more chapters.
   */
  keep?: string;
  /**
   * v0.57.0, on a duplicates row: what each of `seriesIds` holds, in the same order -- its chapters, and its main source
   * with whether updates can use it (`null`: no main source, files only). The merge confirmations say it under each
   * title. Absent from an older server: the titles alone.
   */
  copies?: DuplicateCopy[];
  /** v0.52.0, on a duplicates row: the language of each of `seriesIds`, for Link as editions' confirmation. */
  langs?: string[];
  /** Which chips this item offers. Absent or empty means the item is a statement, not a task. */
  actions?: HealthAction[];
  /** Already dealt with, and when -- a confirmed-short chapter, a gap nobody lists. */
  fixed?: { at: string; what: string };
  /** What an Ignore of this finding is recorded under (bff lib/healthIgnore.ts). Absent: it cannot be ignored. */
  key?: string;
  /** An admin chose to stop being told about this, and when. The item is then `info`. */
  ignored?: { at: string; by: string | null };
  /**
   * v0.49.0: what the last attempt at this finding found, from rows the repair stored, so it survives a
   * reload -- rendered in the reader's language by lib/healthCopy.ts `outcomeLine`.
   */
  outcome?: HealthOutcome;
  /** v0.49.0: what an action on this row will not be able to do, said before it is pressed (`caveatLine`). */
  caveats?: HealthCaveat[];

  // ---- #115 (v0.49.0), Source health rows only, as bff lib/health.ts sends them. Kept together and apart from
  // the fields other workstreams add; components/SourceEvidence.tsx reads them.
  /** What each stage was last seen doing (search, chapters, pages, images). */
  evidence?: StageLine[];
  /** The last deliberate live check: the Test button ('test') or the daily check ('sweep'). */
  tested?: LiveVerdict;
  /** The verdict behind the row, admin half included. `reason` is worded by `code`, `fix` by `fixSaid` (lib/said.ts). */
  diagnosis?: { code: string; reason: string; fix: string; fixSaid?: Said };
  /** How many series use the source (primaries and followers). */
  series?: number;
  /**
   * v0.49.1, on a row offering 'find_sources': how many series a run would search for -- the visible series whose MAIN
   * source is `sourceId`. The key's words say the number when it is here.
   */
  findSeries?: number;

  // ---- v0.53.0, Source health rows only (bff lib/health.ts): the card's group, and what the row's one line and its
  // one key are chosen by. components/SourceHealthBody.tsx reads them; lib/sourceHealth.ts words them.
  /** `affected` and `unused` are the findings; `quiet` and `off` are listed for reference, folded away. */
  group?: SourceGroup;
  state?: SourceState;
  /** The stage a `failing`, `inconclusive` or `untested` row is about. */
  stage?: StageLine['stage'];
  /** A `blocked` row's status and when its cooldown ends (null: none is set). */
  cooldown?: { status: string; until: string | null };
  /** Where an `off` row was switched off, which is where it comes back on: Providers, Extensions, or a hidden language. */
  offBy?: 'admin' | 'extension' | 'language';
  /** The source has an extension's logo, which /img/sources/icon/:id serves. */
  icon?: boolean;
  /**
   * v0.55.3: the source downloads at a raised pace -- one chapter at a time, longer gaps -- because its site, or an image
   * server it shares with another source, answered 429. On a row of any state; the whole of a `slowed` row.
   */
  slowed?: boolean;
}

/** v0.57.0: one copy of a duplicate pair (HealthItem.copies), as the merge confirmations show it. */
export interface DuplicateCopy {
  /** The series, one of the row's `seriesIds`. */
  id: string;
  chapters: number;
  /** Its main source and that source's standing (bff lib/sourceStanding.ts); `null` for a series with none. */
  source: { id: string; name: string; standing: NonNullable<SeriesSource['standing']> } | null;
}

/** v0.53.0: the Source health card's groups, in the server's order. */
export type SourceGroup = 'affected' | 'unused' | 'quiet' | 'off';
/** v0.53.0: a source row's one state (bff lib/health.ts SourceState). */
export type SourceState = 'blocked' | 'failing' | 'slow' | 'empty' | 'inconclusive' | 'untested' | 'off' | 'slowed';

/** The last attempt at a finding, per check (bff lib/health.ts `HealthOutcome`). */
export type HealthOutcome =
  | {
    kind: 'gaps'; at: string | null; why: string | null; followed: string | null; coverage: number | null;
    fetched: number; landed: number; sweep: number; capped: number; unfillable: string[]; scanned: number;
  }
  | {
    kind: 'short'; at: string | null; why: string; asked?: number; answered?: number; best?: number; hunt?: string;
    missing?: number; by?: string | null;
  }
  | { kind: 'failures'; firstAt: string; lastAt: string; attempts: number; resetPending: boolean };

export interface HealthCaveat {
  action: HealthAction;
  /**
   * `archiving` (#117): the gaps lie below an active slow archive's boundary, which fetches them at its own pace --
   * not a problem, and Fill now still fetches them now, at the normal pace.
   */
  code: 'updates_paused' | 'source_cooling_down' | 'source_off' | 'archiving';
  until?: string;
}

export interface HealthCheck {
  id: string;
  title: string;
  status: 'ok' | 'warn' | 'problem';
  /** one-line human summary, already pluralised */
  summary: string;
  /** what this check cannot see -- shown so nobody reads more into a green result than it deserves */
  note?: string;
  /** v0.49.1: `summary` and `note` as codes lib/said.ts words in the reader's language. */
  summarySaid?: Said[];
  noteSaid?: Said[];
  items: HealthItem[];
  /** #115, 'sources' only: how long one Test may take, for the Test key's running clock. */
  testMs?: number;
}

/**
 * v0.72.0, Health's By series view (GET /api/admin/health?view=series, bff lib/health.ts groupBySeries): one series and
 * every finding about it, each with its card's id, grouped on the server from each card's whole list.
 */
export interface SeriesFindings {
  seriesId: string;
  title: string;
  /** Its worst card's. */
  status: 'warn' | 'problem';
  findings: Array<{ check: string; item: HealthItem }>;
}

export interface HealthReport {
  generatedAt: string;
  checks: HealthCheck[];
  /** Only with `?view=series`. */
  bySeries?: SeriesFindings[];
}

export interface HomePayload {
  onDeck: Book[];
  updated: Series[];
  new: Series[];
  favorites: Series[];
  updatesCount?: number;
  /**
   * v0.58.0: up to 20 of the viewer's series that have an AniList popularity, most popular first -- Home's "Most popular
   * in your library". Absent from an older server, and then the rail is not drawn.
   */
  popular?: Series[];
  /**
   * v0.61.0: Pick back up -- the chapter to resume each series put down 90 days to two years ago, with `stoppedAt` --
   * and Hidden gems -- well-rated series nobody on the server has read. Absent from an older server: no rail.
   */
  pickUp?: Book[];
  gems?: Series[];
  /** How many series the reader removed from Keep reading and has not read since (see /api/keep-reading/hidden). */
  keepReadingHidden?: number;
}

/** A saved series needs no server-side source configuration, paths or account details. */
export interface OfflineSeriesMetadata {
  author?: string;
  status?: string;
  summary?: string;
  genres?: string[];
  publisher?: string;
  ageRating?: number | null;
  /** The server's browsing decision, independent of this session's Show 18+ switch. */
  adult?: boolean;
  adultHiding?: boolean;
  adultConfigured?: boolean;
}

export interface DownloadManifest {
  seriesMetadata?: OfflineSeriesMetadata;
  scanlator?: string;
  releaseDate?: string;
  chapterTitle?: string;
  bookId: string;
  numberSort?: number;
  readProgress?: ReadProgress;
  seriesId: string;
  seriesTitle: string;
  title: string;
  number: string;
  pageCount: number;
  readingDirection: SeriesMetadata['readingDirection'];
  mediaType: string | null;
  coverUrl: string;
  totalBytes: number;
  /** `missing` rides along like `junk`: the placeholder bytes download like any page, and the caption is drawn offline too. */
  pages: { number: number; url: string; width: number | null; height: number | null; bytes: number | null; junk?: boolean; missing?: true; removed?: true; restorable?: boolean; contentVersion?: string; join?: 'rtl' | 'ltr'; mark?: 'join' | 'split' }[];
}

export function isWebtoon(dir?: string): boolean {
  return dir === 'WEBTOON' || dir === 'VERTICAL';
}
