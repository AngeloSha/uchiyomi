// Admin -> Settings "Finish downloads on their own" (server_settings.finish_downloads, ON by default).
//
// The owner, adding series from Discover: they "are getting rate limited and being blocked and not continuing
// automatically and even not trying to continue from other sources automatically -- I expect to come back and see it
// downloaded in any way possible". Measured live (2026-10-17): 20 series with 748 chapters their source lists and the
// server lacks, the newest adds among them -- one added on 10-09 holding 8 of 121 -- while the only thing that ever went
// back for them was the scheduled sweep: five chapters per series every six hours, a sweep that never waits for a site's
// cooldown to end, and a three-tries cap that counted a site's "slow down" as one of the three.
//
// With the switch on:
//   - a series its source lists chapters for that it does not have yet and the sweep would still fetch ("behind",
//     lib_series.finish_missing > 0, or a row no sweep has checked yet) is gone back to every FINISH_MINUTES by a sweep
//     of the behind series alone, and again right after the earliest cooldown of their sources ends (server.ts),
//     FINISH_PER_SERIES chapters a visit;
//   - a refusal (`rate_limited`, `blocked` in chapter_failures) is a later, not a never: it is capped at
//     REFUSAL_RETRY_CAP tries, not CHAPTER_RETRY_CAP, so a site that is busy for a day is waited out, the cooldowns
//     (lib/sourceHealth.ts) spacing the tries, while the second refusal of a number still sends the sweep to other
//     sources for it (lib/chapterFallback.ts, its `persistent` set) -- a broken chapter is capped at three as before;
//   - an add from Discover whose first chapter a site refused keeps the series (routes/sources.ts), behind and never
//     checked, so the next of these sweeps picks it up;
//   - a series whose auto-update is off is gone back to for the chapters somebody asked for and did not get, and for
//     nothing else (`owed_numbers`, below): off means nothing new is looked for, not that an add is left half done.
// Off, every one of these behaves as it did in v0.77.x.
import { one, q } from './db';
import { visibleToAll } from './visibility';
import { runtime } from './runtime';
import { numKey } from './postingOrder';

const envInt = (name: string, fallback: number, min: number, max: number): number => {
  const v = Number(process.env[name]);
  return Number.isFinite(v) && v >= min ? Math.min(max, Math.floor(v)) : fallback;
};

/** Minutes between the sweeps of the behind series. */
export const FINISH_MINUTES = envInt('FINISH_DOWNLOADS_MINUTES', 15, 5, 24 * 60);
/** Chapters one of those sweeps fetches for a series per visit (the scheduled sweep takes 5). */
export const FINISH_PER_SERIES = envInt('FINISH_DOWNLOADS_PER_SERIES', 10, 1, 200);
/** Download attempts one of those sweeps makes in all, landed and failed (UPDATER_SWEEP_MAX is the full sweep's). */
export const FINISH_SWEEP_MAX = envInt('FINISH_DOWNLOADS_SWEEP_MAX', 60, 1, 2000);
/**
 * v0.81.0: series one of those sweeps works on at once, each on its own image server (lib/updater.ts runUpdateAll), and
 * never two through the extension engine or two behind the Cloudflare solver. 1 is the old one-at-a-time sweep.
 */
export const FINISH_LANES = envInt('FINISH_DOWNLOADS_LANES', 3, 1, 6);
/** Tries a refused chapter gets before the sweep leaves it alone, with the switch on (a broken one gets three). */
export const REFUSAL_RETRY_CAP = envInt('FINISH_DOWNLOADS_REFUSAL_CAP', 12, 1, 1000);

/** Whether the switch is on. A read that fails is off: the old behaviour, never a surprise. */
export async function finishDownloadsOn(): Promise<boolean> {
  const r = await one<{ on: boolean }>('SELECT finish_downloads AS "on" FROM server_settings WHERE id = 1').catch(() => null);
  return r?.on === true;
}

/** A ledger status that is a site saying "not now" -- a rate limit or a block -- rather than a chapter that broke. */
export const isRefusal = (status: string | null | undefined): boolean => status === 'rate_limited' || status === 'blocked';

/**
 * How many tries a chapter's ledger row allows before the unattended sweep leaves it alone: REFUSAL_RETRY_CAP for a
 * refusal while the switch is on, `base` (CHAPTER_RETRY_CAP) for everything else. One rule for the sweep, the series
 * page's "failed" and the repair's gap counts, so the three agree on which chapters are still being tried.
 */
export const retryCapFor = (status: string | null | undefined, finish: boolean, base: number): number =>
  finish && isRefusal(status) ? Math.max(base, REFUSAL_RETRY_CAP) : base;

/**
 * The SQL predicate for "this monitored series is behind": chapters its sources list that the sweep would still fetch
 * (`finish_missing`, the sweep's own stamp beside source_missing, which a row stamped before it existed stands in for),
 * a row no sweep has checked yet, or (v0.79.0) one whose remaining chapters wait on a source that could not answer,
 * once that source can (`finish_after`, lib/updater.ts staleUntil).
 */
export const BEHIND_SQL = '(s.source_checked_at IS NULL OR COALESCE(s.finish_missing, s.source_missing) > 0 OR s.finish_after <= now())';

/**
 * The series the finishing sweep may visit at all: the monitored ones, and one whose auto-update is off while it is owed
 * chapters. `lib_series.owed_numbers` is what somebody asked for while auto-update was off and did not get -- an add's
 * chapters the site refused or served broken, a Fetch every source refused -- under a card that says they will download
 * on their own. Live: eight series added with auto-update off sat at 0 chapters for fifteen hours under that sentence,
 * because every sweep reads the monitored series alone.
 * Reintroduce by going back to `s.auto_update`: "an add with auto-update off gets the chapters it was asked for, and no
 * others" in finishDownloads.int.test.ts finds nothing behind.
 */
export const FINISHES_SQL = '(s.auto_update OR COALESCE(cardinality(s.owed_numbers), 0) > 0)';

/**
 * How long until an owed series is asked again when a visit could fetch nothing of it and no cooldown says when: its
 * sources did not answer, are switched off, or hold the chapter back for its group. A monitored series is left to the
 * six-hourly sweep then; an owed one has no other sweep, and one source error would have been the end of it.
 */
export const OWED_AGAIN_MS = 6 * 3600_000;

/** What a series row is owed, by the numbers' keys (lib/postingOrder.ts numKey). Empty for a monitored one. */
export const owedOf = (s: { auto_update?: boolean | null; owed_numbers?: readonly (number | string)[] | null }): Set<number> =>
  new Set(s.auto_update === false ? (s.owed_numbers ?? []).map((n) => numKey(Number(n))) : []);

/** What an add leaves owed: this list, in place of any an earlier add left. A monitored series is never owed. */
export async function setOwed(seriesId: string, numbers: readonly number[]): Promise<void> {
  await q(
    numbers.length
      ? `UPDATE lib_series SET owed_numbers = ARRAY(SELECT DISTINCT n FROM unnest($2::real[]) AS n ORDER BY n) WHERE id = $1 AND NOT auto_update`
      : 'UPDATE lib_series SET owed_numbers = NULL WHERE id = $1 AND $2::real[] IS NOT NULL AND owed_numbers IS NOT NULL',
    [seriesId, [...numbers]],
  ).catch(() => {});
}

/** These chapters are owed as well: a Fetch of three must not forget the seventy an add still waits for. */
export async function owe(seriesId: string, numbers: readonly number[]): Promise<void> {
  if (!numbers.length) return;
  await q(
    `UPDATE lib_series SET owed_numbers = ARRAY(SELECT DISTINCT n FROM unnest(COALESCE(owed_numbers, '{}'::real[]) || $2::real[]) AS n ORDER BY n)
      WHERE id = $1 AND NOT auto_update`, [seriesId, [...numbers]],
  ).catch(() => {});
}

/** These are owed no longer: they are here, or somebody stopped the download that was bringing them. */
export async function disown(seriesId: string, numbers: readonly number[]): Promise<void> {
  if (!numbers.length) return;
  await q(
    `UPDATE lib_series SET owed_numbers = NULLIF(ARRAY(SELECT n FROM unnest(owed_numbers) AS n WHERE NOT (n = ANY($2::real[])) ORDER BY n), '{}'::real[])
      WHERE id = $1 AND owed_numbers IS NOT NULL`, [seriesId, [...numbers]],
  ).catch(() => {});
}

/** Inside a renumber's commit (lib/numbering.ts): owed chapters follow their posts, as the hidden numbers do. */
export async function moveOwed(
  qq: (sql: string, params?: any[]) => Promise<any[]>, seriesId: string, map: ReadonlyMap<number, number>,
): Promise<void> {
  const [s] = await qq('SELECT owed_numbers AS owed FROM lib_series WHERE id = $1 FOR UPDATE', [seriesId]);
  const had: number[] = (s?.owed ?? []).map(Number);
  if (!had.length) return;
  const moved = [...new Set(had.map((n) => map.get(numKey(n))).filter((n): n is number => n !== undefined))].sort((a, b) => a - b);
  await qq('UPDATE lib_series SET owed_numbers = $2::real[] WHERE id = $1', [seriesId, moved.length ? moved : null]);
}

/**
 * When the earliest cooldown of a source a behind series is asked through ends, or null when none of them is cooling.
 * The finishing sweep is armed for then, so a series waiting on a site's "slow down" is gone back to the minute the
 * site said, not a quarter of an hour, let alone six hours, later.
 */
export async function nextCooldownEnd(): Promise<Date | null> {
  const r = await one<{ at: Date | null }>(
    `SELECT min(h.blocked_until) AS at
       FROM source_health h
      WHERE h.blocked_until > now() AND NOT h.disabled
        AND h.source_id IN (SELECT s.source_id FROM lib_series s
                             WHERE ${FINISHES_SQL} AND ${visibleToAll('s')} AND ${BEHIND_SQL}
                            UNION
                            SELECT ss.source_id FROM series_sources ss JOIN lib_series s ON s.id = ss.series_id
                             WHERE ${FINISHES_SQL} AND ${visibleToAll('s')} AND ${BEHIND_SQL})`,
  ).catch(() => null);
  // v0.79.0: and the first series waiting on a source that could not answer comes due (`finish_after`).
  const w = await one<{ at: Date | null }>(
    `SELECT min(s.finish_after) AS at FROM lib_series s WHERE ${FINISHES_SQL} AND ${visibleToAll('s')} AND s.finish_after > now()`,
  ).catch(() => null);
  const ends = [r?.at, w?.at].filter((d): d is Date => !!d).map((d) => new Date(d).getTime());
  return ends.length ? new Date(Math.min(...ends)) : null;
}

/**
 * Put a series at the front of the finishing sweep's queue: never checked is behind, and first in the sweep's order. An
 * add, a Fetch or a job that stopped part-way (a site refused, or was cooling down) does it, instead of leaving the rest
 * to the next six-hourly sweep five chapters at a time; so does the scout (lib/sourceScout.ts) once it followed a
 * source. Best effort.
 */
export async function backFirst(seriesId: string): Promise<void> {
  await q('UPDATE lib_series SET source_checked_at = NULL WHERE id = $1', [seriesId]).catch(() => {});
}

/** How many series are behind: none, and the finishing sweep does not start (no run card, no queries). */
export async function behindCount(): Promise<number> {
  const r = await one<{ n: number }>(
    `SELECT count(*)::int AS n FROM lib_series s WHERE ${FINISHES_SQL} AND ${visibleToAll('s')} AND ${BEHIND_SQL}`,
  ).catch(() => null);
  return r?.n ?? 0;
}

/**
 * v0.79.0: ask the finishing sweep to give way. Another job that wants the sweep's place -- the full sweep, the nightly
 * repair, Fix everything, a Find or Replace run, Rescan everything -- calls this where it would wait or refuse; the
 * finishing sweep stops at its next chapter (`stopped: 'yield'`) and the asker gets the flag a moment later. A request
 * lasts half an hour, so a job that asked and went away does not keep the next passes from running for good; the full
 * sweep clears it when it starts. A no-op while no finishing sweep runs. Reintroduce by never asking: "the finishing
 * sweep yields to a waiting full sweep" in finishDownloads.int.test.ts finds the full sweep still refused.
 */
export function wantQuiet(): void {
  if (runtime.finishing) runtime.quietWantedAt = Date.now();
}

/** Whether a job asked the finishing sweep to give way in the last half hour. */
export function quietWanted(): boolean {
  return runtime.quietWantedAt > 0 && Date.now() - runtime.quietWantedAt < 30 * 60_000;
}

/** The request answered: the job that asked has its place. */
export function clearQuiet(): void {
  runtime.quietWantedAt = 0;
}
