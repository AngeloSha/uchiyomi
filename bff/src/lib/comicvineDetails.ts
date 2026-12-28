// ComicVine for the libraries that chose it (#508): the automatic look that links a series to its ComicVine volume, and
// the link an admin makes by hand in Edit details. The client is lib/comicvine.ts; the description it brings is filled in
// by Fill in missing details (lib/autoDetails.ts fillDetailsFromComicVine), from what is stored here, without asking again.
//
// WHO IS ASKED ABOUT. Only series filed in a library whose automatic metadata provider is ComicVine
// (libraries.comicvine_lookup) -- and only with a key set (lib/comicvine.ts comicVineKey). Every other library, and
// every install that never set a key, sends ComicVine nothing. The choice is re-read right before each request and
// again in the write, as lib/anilistPolicy.ts does for AniList: a series moved to another library, or a library switched
// back to AniList, while the request was out stores nothing.
//
// WHAT IT WRITES, and what it never touches:
//   - series_comicvine, the link: the volume's id and what ComicVine said about it (name, year, publisher, issue count,
//     its page, cover, description). A look that found nothing is a row with no volume, asked again after RETRY_MS;
//   - series_art.cover, the automatic cover, as AniList's art lookup fills it: only where it is empty, so a source's
//     cover, an earlier find and anything an admin chose (series_overrides, above series_art) all stay as they are. Not
//     for a series an admin set to Use the first page, for which nothing online is shown (lib/seriesArt.ts FIRST_PAGE).
//   Nothing else: no title, no author, no genres. ComicVine's volumes name no genres, and its credits are per issue.
//
// HOW MANY. COMICVINE_LOOKUP_MAX series a run (default 150): one search each, a little over a second apart, well inside
// the 200 an hour ComicVine allows a resource -- and the client refuses past its own cap, so a run that meets an admin's
// searches in the same hour stops early rather than spending the key's hour.
import { q, one } from './db';
import { visibleToAll } from './visibility';
import { namesOf } from './altTitles';
import { FIRST_PAGE } from './seriesArt';
import { runtime } from './runtime';
import {
  ComicVineError, comicVineKey, pickVolume, searchComicVineVolumes, searchName, yearOf, type ComicVineVolume,
} from './comicvine';

type Log = { info: (m: string) => void; warn: (m: string) => void };

/** A look that found nothing is tried again after this: ComicVine gains volumes, and titles get corrected. */
export const COMICVINE_RETRY_MS = 30 * 24 * 3600_000;
/** Series one run looks up. An integer knob, clamped; anything unparseable is the default. */
export const COMICVINE_LOOKUP_MAX = (() => {
  const n = Number(process.env.COMICVINE_LOOKUP_MAX);
  return Number.isFinite(n) && n > 0 ? Math.min(150, Math.max(1, Math.floor(n))) : 150;
})();

/** A series' link as the routes answer it. */
export interface ComicVineLink {
  volumeId: string | null;
  name: string | null;
  startYear: number | null;
  publisher: string | null;
  issueCount: number | null;
  siteUrl: string | null;
  cover: string | null;
  /** True when an admin chose it (or chose none) in Edit details: the automatic look leaves it alone. */
  manual: boolean;
  lookedAt: string;
}

/** Is this series, right now, in a library that chose ComicVine? A failed read is no. */
export async function comicVineAllowed(seriesId: string): Promise<boolean> {
  const r = await one<{ ok: boolean }>(
    `SELECT l.comicvine_lookup AS ok FROM lib_series s JOIN libraries l ON l.id = s.library_id WHERE s.id = $1`, [seriesId],
  ).catch(() => null);
  return r?.ok === true;
}

export async function comicVineLinkOf(seriesId: string): Promise<ComicVineLink | null> {
  const r = await one<{ volume_id: string | null; name: string | null; start_year: number | null; publisher: string | null;
    issue_count: number | null; site_url: string | null; cover: string | null; linked_by: string | null; looked_at: Date }>(
    'SELECT * FROM series_comicvine WHERE series_id = $1', [seriesId]);
  if (!r) return null;
  return {
    volumeId: r.volume_id, name: r.name, startYear: r.start_year, publisher: r.publisher, issueCount: r.issue_count,
    siteUrl: r.site_url, cover: r.cover, manual: r.linked_by != null, lookedAt: new Date(r.looked_at).toISOString(),
  };
}

/**
 * Store series `seriesId`'s link to `v` (null: no volume), made by `by` (an admin's id) or by the automatic look (null),
 * and give the series the volume's cover where it has none. `automatic`: only while the series is still in a library
 * that chose ComicVine, and never over a link an admin made -- both checked in the statement that writes, so a toggle
 * or a hand-made link that landed while the request was out wins. Answers whether the link was written.
 */
export async function storeComicVineLink(seriesId: string, v: ComicVineVolume | null, by: string | null): Promise<boolean> {
  const automatic = by == null;
  // The cover the old link gave, if any: a new link replaces it (and no link takes it back), where it is still the one
  // the series shows from series_art -- a cover found or set otherwise since is left alone.
  const before = await one<{ cover: string | null }>('SELECT cover FROM series_comicvine WHERE series_id = $1', [seriesId]);
  const rows = await q<{ series_id: string }>(
    `INSERT INTO series_comicvine (series_id, volume_id, name, start_year, publisher, issue_count, site_url, cover, description, linked_by, looked_at)
     SELECT s.id, $2, $3, $4, $5, $6, $7, $8, $9, $10, now()
       FROM lib_series s JOIN libraries l ON l.id = s.library_id
      WHERE s.id = $1 AND (NOT $11::boolean OR l.comicvine_lookup)
     ON CONFLICT (series_id) DO UPDATE SET
       volume_id = EXCLUDED.volume_id, name = EXCLUDED.name, start_year = EXCLUDED.start_year, publisher = EXCLUDED.publisher,
       issue_count = EXCLUDED.issue_count, site_url = EXCLUDED.site_url, cover = EXCLUDED.cover,
       description = EXCLUDED.description, linked_by = EXCLUDED.linked_by, looked_at = now()
     WHERE NOT $11::boolean OR series_comicvine.linked_by IS NULL
     RETURNING series_id`,
    [seriesId, v?.id ?? null, v?.name ?? null, v?.startYear ?? null, v?.publisher ?? null, v?.issueCount ?? null,
      v?.siteUrl ?? null, v?.cover ?? null, v?.description || null, by, automatic],
  );
  if (!rows.length) return false;
  const was = before?.cover ?? null;
  if (v?.cover) {
    // The automatic cover, as AniList's art fills it (routes/images.ts): only an empty slot (or the one the old link put
    // there), never past an admin's Use the first page. checked_at stays as it was -- it is AniList's match check's mark,
    // and ComicVine's address is nothing it judges (lib/matchCheck.ts reads only AniList and MangaDex pictures).
    await q(
      `INSERT INTO series_art (series_id, cover, checked_at)
       SELECT $1, $2, NULL WHERE NOT EXISTS (SELECT 1 FROM series_overrides o WHERE o.series_id = $1 AND o.cover = $3)
       ON CONFLICT (series_id) DO UPDATE SET cover = EXCLUDED.cover, fetched_at = now()
        WHERE COALESCE(series_art.cover, '') = '' OR series_art.cover = $4`,
      [seriesId, v.cover, FIRST_PAGE, was],
    );
  } else if (was) {
    await q(`UPDATE series_art SET cover = NULL WHERE series_id = $1 AND cover = $2`, [seriesId, was]);
  }
  return true;
}

/** What one run did: series asked about, of which linked to a volume; `stopped` when the client refused to go on. */
export interface ComicVineLookupOutcome { asked: number; linked: number; stopped?: 'no_key' | 'rate_limited' | 'bad_key' }

/**
 * The series a run looks up: visible, in a library that chose ComicVine (`libraryId`: in that one only), never linked by
 * an admin, and either never looked at or looked at in vain more than COMICVINE_RETRY_MS ago -- never looked at first.
 */
async function lookupTargets(max: number, libraryId?: string): Promise<Array<{ id: string; title: string; folder: string }>> {
  return q(
    `SELECT s.id, s.title, s.folder FROM lib_series s
       JOIN libraries l ON l.id = s.library_id AND l.comicvine_lookup
       LEFT JOIN series_comicvine c ON c.series_id = s.id
      WHERE ${visibleToAll('s')} AND ($3::text IS NULL OR s.library_id = $3)
        AND (c.series_id IS NULL
             OR (c.linked_by IS NULL AND c.volume_id IS NULL AND c.looked_at < now() - ($1::bigint * interval '1 millisecond')))
      ORDER BY c.looked_at NULLS FIRST, s.id
      LIMIT $2`,
    [COMICVINE_RETRY_MS, max, libraryId ?? null],
  );
}

let running = false;

/**
 * The automatic look: each target searched by its name (bracketed asides out, the year they carried kept to choose
 * by), the answer held to lib/comicvine.ts pickVolume, and stored -- a miss too, so it waits a month. Never throws for
 * ComicVine's sake: a key refused, or the hour's requests spent, ends the run with `stopped` and stores nothing for
 * the series it was on. One run at a time; a second answers at once with nothing asked.
 */
export async function comicVineLookups(opts: { max?: number; libraryId?: string; log?: Log } = {}): Promise<ComicVineLookupOutcome> {
  const out: ComicVineLookupOutcome = { asked: 0, linked: 0 };
  if (running) return out;
  if (!(await comicVineKey())) { out.stopped = 'no_key'; return out; }
  running = true;
  try {
    const targets = await lookupTargets(opts.max ?? COMICVINE_LOOKUP_MAX, opts.libraryId);
    for (const t of targets) {
      if (runtime.stopping) break;
      // ⚠️ The choice again, right before the title leaves: the target list is a snapshot, and a library switched back
      // to AniList (or a series moved out) since must not send a title to ComicVine.
      if (!(await comicVineAllowed(t.id))) continue;
      const names = await namesOf({ id: t.id }).catch(() => [] as string[]);
      if (!names.length) names.push(t.title);
      const folderName = t.folder.split('/').pop() ?? '';
      const year = yearOf([...names, folderName]);
      const query = searchName(names[0]) || searchName(t.title);
      if (!query) continue;
      let found: ComicVineVolume[];
      try {
        found = await searchComicVineVolumes(query, year);
      } catch (e) {
        if (e instanceof ComicVineError && (e.reason === 'rate_limited' || e.reason === 'bad_key' || e.reason === 'no_key')) {
          out.stopped = e.reason;
          break;
        }
        // Down or slow: this one waits for the next run, with nothing stored.
        opts.log?.warn(`comicvine: "${t.title}": ${(e as Error)?.message || e}`);
        continue;
      }
      out.asked++;
      const pick = pickVolume([...names, folderName], year, found);
      if (await storeComicVineLink(t.id, pick, null) && pick) {
        out.linked++;
        opts.log?.info(`comicvine: "${t.title}" is ${pick.name}${pick.startYear ? ` (${pick.startYear})` : ''}, volume ${pick.id}`);
      }
    }
  } finally {
    running = false;
  }
  return out;
}
