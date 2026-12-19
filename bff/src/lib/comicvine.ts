// ComicVine (comicvine.gamespot.com) -- the comics answer to AniList (#508, Kedryn's idea). Western comics are mostly not on
// AniList at all, so a comics library had nowhere to get a description or a cover from. ComicVine has the volumes
// (a "volume" is a run: *Saga* (2012), *Batman* (2016)), and its API is free with a key every account gets.
//
// This file is the client and nothing else: no database writes, no policy. What may be asked about, and where the
// answer goes, is lib/comicvineDetails.ts (the per-library choice, libraries.comicvine_lookup) and the admin routes.
//
// THE RULES OF THE ROAD, all of them ComicVine's own (https://comicvine.gamespot.com/api/documentation):
//   - a key, as a query parameter: comicVineKey() reads the admin's (server_settings.comicvine_api_key), else
//     COMICVINE_API_KEY. Without one nothing here sends anything;
//   - a User-Agent of our own: requests with a library's default agent are refused. A generic name, so the agent says
//     nothing about whose server this is;
//   - 200 requests per resource per hour, and a "velocity" check that blocks a burst well under that. So: one request at
//     a time, at least MIN_GAP_MS apart, at most HOURLY_CAP per resource in any hour (a margin under 200 for the requests
//     an admin's manual searches make in the same hour), and an hour's pause for a resource ComicVine says is over its
//     limit (HTTP 420, status_code 107);
//   - answers are cached (CACHE_TTL_MS, CACHE_MAX entries): a volume's description does not change from one night to the
//     next, and a person typing the same search twice should not spend two of the hour's requests.
import { cleanDescription } from './htmlText';
import { namesMatch } from './onlineMatch';
import { one } from './db';

const API = (process.env.COMICVINE_API_URL || 'https://comicvine.gamespot.com/api').replace(/\/+$/, '');
/** What every request says it is. Generic on purpose: nothing about this install. */
export const COMICVINE_USER_AGENT = 'Uchiyomi';
/** One request's budget. ComicVine is usually quick; a hung socket must not hold the nightly. */
const TIMEOUT_MS = 15_000;
/** The least time between two requests, any resource. */
const MIN_GAP_MS = 1_100;
/** Requests one resource may make in any rolling hour. ComicVine's own limit is 200. */
export const HOURLY_CAP = 180;
const HOUR_MS = 3600_000;
const CACHE_TTL_MS = 24 * HOUR_MS;
const CACHE_MAX = 500;
/** The longest description kept: Edit details takes 8000. */
const DESCRIPTION_MAX = 8000;
/** The fields asked for, so an answer carries no credits list nobody reads. */
const VOLUME_FIELDS = 'id,name,aliases,start_year,publisher,image,count_of_issues,site_detail_url,deck,description';

/** A volume, as the rest of the server reads it: plain text, numbers as numbers, nothing ComicVine-shaped. */
export interface ComicVineVolume {
  id: string;
  name: string;
  aliases: string[];
  startYear: number | null;
  publisher: string | null;
  /** The volume's cover (its first issue's), full size. Null for ComicVine's "no image" placeholder. */
  cover: string | null;
  /** A small one, for a list of results. */
  thumb: string | null;
  issueCount: number | null;
  siteUrl: string | null;
  /** Plain text: ComicVine writes HTML. The short `deck` when the description is empty. */
  description: string;
}

/** Why a request did not answer. `no_key`: nothing was sent. */
export type ComicVineFailure = 'no_key' | 'bad_key' | 'rate_limited' | 'not_found' | 'unavailable';
export class ComicVineError extends Error {
  constructor(readonly reason: ComicVineFailure, message?: string) {
    super(message ?? `ComicVine: ${reason}`);
  }
}

type Fetch = typeof fetch;
let fetchImpl: Fetch | null = null;
/** A key the tests hand in, so the client's tests open no database. */
let keyOverride: string | null | undefined;
let gapMs = MIN_GAP_MS;
let lastAt = 0;
/** Requests one at a time: each waits for the one before it, then for the gap. */
let chain: Promise<unknown> = Promise.resolve();
const windows = new Map<string, number[]>();
const blockedUntil = new Map<string, number>();
const cache = new Map<string, { at: number; value: unknown }>();

/**
 * Test seam: a fetch to use instead of the global one, and the gap between requests (tests run with 0). Pass nothing to
 * put both back. Every call also forgets the cache, the hour's counts and any pause, so each test starts clean.
 */
export function configureComicVine(opts: { fetch?: Fetch | null; gapMs?: number; key?: string | null } = {}): void {
  fetchImpl = opts.fetch ?? null;
  keyOverride = opts.key;
  gapMs = opts.gapMs ?? MIN_GAP_MS;
  lastAt = 0;
  chain = Promise.resolve();
  windows.clear();
  blockedUntil.clear();
  cache.clear();
}

/** Where the key in use comes from, for Admin -> Settings. The key itself never leaves the server. */
export interface ComicVineKeyStatus { set: boolean; from: 'settings' | 'env' | null }

async function storedKey(): Promise<string> {
  if (keyOverride !== undefined) return (keyOverride ?? '').trim();
  const row = await one<{ k: string | null }>('SELECT comicvine_api_key AS k FROM server_settings WHERE id = 1').catch(() => null);
  return (row?.k ?? '').trim();
}
const envKey = () => (process.env.COMICVINE_API_KEY ?? '').trim();

/** The key requests use: the admin's, else COMICVINE_API_KEY, else null -- and then nothing is ever sent. */
export async function comicVineKey(): Promise<string | null> {
  return (await storedKey()) || envKey() || null;
}

export async function comicVineKeyStatus(): Promise<ComicVineKeyStatus> {
  if (await storedKey()) return { set: true, from: 'settings' };
  if (envKey()) return { set: true, from: 'env' };
  return { set: false, from: null };
}

/** The hour's requests for one resource, oldest first, with the ones over an hour old dropped. */
function windowOf(resource: string, now: number): number[] {
  const w = (windows.get(resource) ?? []).filter((t) => now - t < HOUR_MS);
  windows.set(resource, w);
  return w;
}

/**
 * One GET of `path` with `params`, through the queue. Cached by the URL WITHOUT the key, so a key changed in Settings
 * does not need the cache thrown away to be used (an answer is the same whoever's key asked for it).
 */
async function get(resource: string, path: string, params: Record<string, string>): Promise<any> {
  const key = await comicVineKey();
  if (!key) throw new ComicVineError('no_key');
  const qs = new URLSearchParams({ ...params, format: 'json' });
  const cacheKey = `${path}?${qs}`;
  const hit = cache.get(cacheKey);
  if (hit && Date.now() - hit.at < CACHE_TTL_MS) return hit.value;

  const run = async () => {
    const until = blockedUntil.get(resource) ?? 0;
    if (Date.now() < until) throw new ComicVineError('rate_limited');
    // ⚠️ The hour's count is taken BEFORE the request goes, and counts a request that failed: ComicVine counts it too.
    if (windowOf(resource, Date.now()).length >= HOURLY_CAP) throw new ComicVineError('rate_limited');
    const wait = lastAt + gapMs - Date.now();
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    lastAt = Date.now();
    windowOf(resource, lastAt).push(lastAt);
    qs.set('api_key', key);
    let res: Response;
    try {
      res = await (fetchImpl ?? fetch)(`${API}${path}?${qs}`, {
        headers: { accept: 'application/json', 'user-agent': COMICVINE_USER_AGENT },
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch (e) {
      throw new ComicVineError('unavailable', `ComicVine: ${(e as Error)?.message || e}`);
    }
    const body: any = await res.json().catch(() => null);
    // 420 is ComicVine's "over the limit"; 107 says the same inside a 200. Either way the resource rests for an hour.
    if (res.status === 420 || res.status === 429 || body?.status_code === 107) {
      blockedUntil.set(resource, Date.now() + HOUR_MS);
      throw new ComicVineError('rate_limited');
    }
    if (body?.status_code === 100 || res.status === 401) throw new ComicVineError('bad_key');
    if (body?.status_code === 101 || res.status === 404) throw new ComicVineError('not_found');
    if (!res.ok || body?.status_code !== 1) throw new ComicVineError('unavailable', `ComicVine: HTTP ${res.status} ${body?.error ?? ''}`.trim());
    cache.set(cacheKey, { at: Date.now(), value: body });
    while (cache.size > CACHE_MAX) cache.delete(cache.keys().next().value as string);
    return body;
  };
  const p = chain.then(run, run);
  chain = p.catch(() => {});
  return p;
}

const str = (v: unknown): string => (typeof v === 'string' ? v.trim() : '');
const url = (v: unknown): string | null => {
  const u = str(v);
  // ComicVine's stand-in for "no picture" is a real image called …-blank.png: a cover of nothing is no cover.
  return /^https?:\/\//i.test(u) && !/blank\.(?:png|jpe?g|gif)$/i.test(u) ? u : null;
};

/**
 * ComicVine's description HTML as text. Its descriptions are wiki pages: headings, lists, tables of issues and figures
 * with captions. A figure and a table are pictures and lists of issues, not prose, so they go whole; every other block
 * ends in a break, so "Collected</h4><ul><li>Vol 1" does not read "CollectedVol 1". Then the house's cleaning.
 */
function comicVineText(html: string): string {
  const t = html
    .replace(/<(figure|table)\b[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<\/?(?:h[1-6]|li|ul|ol|div|blockquote|tr)\b[^>]*>/gi, '\n');
  return cleanDescription(t);
}

/** One volume from ComicVine's JSON, or null when it has no id or no name. Exported for the tests. */
export function volumeOf(raw: any): ComicVineVolume | null {
  const id = raw?.id;
  const name = str(raw?.name);
  if ((typeof id !== 'number' && typeof id !== 'string') || !String(id).match(/^\d{1,12}$/) || !name) return null;
  const year = Number.parseInt(str(raw?.start_year) || String(raw?.start_year ?? ''), 10);
  const issues = Number(raw?.count_of_issues);
  const description = (comicVineText(str(raw?.description)) || cleanDescription(str(raw?.deck))).slice(0, DESCRIPTION_MAX);
  const img = raw?.image ?? {};
  return {
    id: String(id),
    name,
    aliases: str(raw?.aliases).split(/\r?\n/).map((a) => a.trim()).filter(Boolean),
    startYear: Number.isInteger(year) && year > 1800 && year < 3000 ? year : null,
    publisher: str(raw?.publisher?.name) || null,
    cover: url(img.original_url) ?? url(img.super_url) ?? url(img.medium_url),
    thumb: url(img.small_url) ?? url(img.thumb_url) ?? url(img.medium_url),
    issueCount: Number.isInteger(issues) && issues >= 0 ? issues : null,
    siteUrl: url(raw?.site_detail_url),
    description,
  };
}

/**
 * Volumes ComicVine finds for `name` -- the search, so "Saga" finds *Saga* whatever else is called so. `year`, when
 * known, puts the volumes that started that year first; nothing is dropped, a person picks from these.
 */
export async function searchComicVineVolumes(name: string, year?: number | null): Promise<ComicVineVolume[]> {
  const query = name.trim().slice(0, 200);
  if (!query) return [];
  const body = await get('search', '/search/', { query, resources: 'volume', field_list: VOLUME_FIELDS, limit: '20' });
  const list = (Array.isArray(body?.results) ? body.results : []).map(volumeOf).filter(Boolean) as ComicVineVolume[];
  if (!year) return list;
  return [...list.filter((v) => v.startYear === year), ...list.filter((v) => v.startYear !== year)];
}

/** One volume by its ComicVine id (the number in its 4050-… address). */
export async function fetchComicVineVolume(id: string): Promise<ComicVineVolume> {
  if (!/^\d{1,12}$/.test(id)) throw new ComicVineError('not_found');
  const body = await get('volume', `/volume/4050-${id}/`, { field_list: VOLUME_FIELDS });
  const v = volumeOf(body?.results);
  if (!v) throw new ComicVineError('not_found');
  return v;
}

/** A year a series' name carries in brackets, as comic folders are named: "Batman (2016)". */
export function yearOf(names: readonly string[]): number | null {
  for (const n of names) {
    const m = /\((\d{4})\)/.exec(n ?? '');
    if (m) {
      const y = Number(m[1]);
      if (y > 1800 && y < 3000) return y;
    }
  }
  return null;
}

/** What a search is asked with: the name without its bracketed asides -- the year, "(Digital)", "[Group]". */
export function searchName(title: string): string {
  return title.replace(/\([^)]*\)|\[[^\]]*\]/g, ' ').replace(/\s+/g, ' ').trim();
}

/**
 * The volume that IS this series, or null. Named as the series is (lib/onlineMatch.ts namesMatch: exact folded names,
 * never containment -- "Batman Beyond" is not "Batman"), and then:
 *   - the series' name carries a year: the one volume of that name that started that year;
 *   - it carries none: the one volume of that name there is.
 * Two candidates left is no answer. Comics reuse names more than manga do -- there are dozens of volumes called
 * *Batman* -- and a wrong volume's cover on the shelf is worse than none; Edit details picks by hand.
 * ⚠️ Reintroduce "take the first" and comicvine.test.ts's "two volumes of one name and no year is no match" fails.
 */
export function pickVolume(names: readonly string[], year: number | null, found: readonly ComicVineVolume[]): ComicVineVolume | null {
  const named = found.filter((v) => namesMatch(names, [v.name, ...v.aliases]));
  const pool = year ? named.filter((v) => v.startYear === year) : named;
  return pool.length === 1 ? pool[0] : null;
}
