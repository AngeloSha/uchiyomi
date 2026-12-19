import { api, getCurrentUser } from './api';
import { serverReachableHint } from './desktop';
import { rememberSeriesMetadata, type OfflineChapter } from './downloads';
import type { OfflineSeriesMetadata } from './types';

type SeriesRow = OfflineSeriesMetadata & { seriesId: string };
let viewer = '';
let checked = new Map<string, true | AbortSignal>();

/** Populate legacy saves and pick up changed server ratings once per series per session.
 * The grid can render from the existing copies during this optional background request. */
export async function refreshOfflineSeriesMetadata(
  chapters: readonly OfflineChapter[], ownerId: string, signal: AbortSignal,
): Promise<boolean> {
  const current = () => !signal.aborted && !!ownerId && getCurrentUser() === ownerId;
  if (!current() || !serverReachableHint()) return false;
  if (viewer !== ownerId) {
    viewer = ownerId;
    checked = new Map();
  }
  const session = checked;
  const groups = new Map<string, OfflineChapter[]>();
  for (const chapter of chapters) {
    if (chapter.userId !== ownerId || session.get(chapter.seriesId) === true) continue;
    const group = groups.get(chapter.seriesId);
    if (group) group.push(chapter);
    else groups.set(chapter.seriesId, [chapter]);
  }

  const ids = [...groups.keys()];
  let changed = false;
  for (let offset = 0; offset < ids.length && current() && serverReachableHint(); offset += 100) {
    const seriesIds = ids.slice(offset, offset + 100).filter(id => {
      const status = session.get(id);
      return !status || (status !== true && status.aborted);
    });
    if (!seriesIds.length) continue;
    for (const id of seriesIds) session.set(id, signal);
    try {
      const response = await api<{ series: SeriesRow[] }>('/api/downloads/series-metadata', {
        json: { seriesIds }, expectedOwnerId: ownerId, signal,
      });
      if (!current()) break;

      const updates = [];
      for (const { seriesId, ...metadata } of response.series) {
        if (session.get(seriesId) !== signal || typeof metadata.adult !== 'boolean') continue;
        const value = JSON.stringify(metadata);
        for (const chapter of groups.get(seriesId) ?? []) {
          if (value !== JSON.stringify(chapter.seriesMetadata)) updates.push({ chapter, metadata });
        }
      }
      if (await rememberSeriesMetadata(ownerId, updates, signal)) changed = true;
      if (!current()) break;
      for (const id of seriesIds) session.set(id, true);
    } catch {
      // Unreachable or older server, quota, or a cancelled visit. Let the next visit try again.
      break;
    } finally {
      for (const id of seriesIds) if (session.get(id) === signal) session.delete(id);
    }
  }
  return changed && current();
}
