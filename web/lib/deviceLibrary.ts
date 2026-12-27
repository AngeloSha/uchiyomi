import { SORT_GROUPS, type SortDir } from './librarySort';
import type { OfflineSeriesMetadata, ReadProgress } from './types';
import type { OfflineChapter } from './downloads';
import { offlineContinue, orderOfflineChapters } from './offlineReading';

export interface DeviceSeries {
  id: string;
  title: string;
  chapters: OfflineChapter[];
  metadata?: OfflineSeriesMetadata;
  cover: OfflineChapter;
  unread: number;
  lastRead: number;
  resume: ReturnType<typeof offlineContinue>;
}

export function savedSeriesMetadata(group: readonly OfflineChapter[]) {
  // Mixed old and new saves can arrive in either order. Prefer the newest classified copy.
  let newest: OfflineChapter | undefined;
  for (const chapter of group) {
    if (!chapter.seriesMetadata) continue;
    const classified = chapter.seriesMetadata.adult !== undefined;
    const previous = newest?.seriesMetadata?.adult !== undefined;
    if (!newest || (classified !== previous ? classified : chapter.savedAt > newest.savedAt)) newest = chapter;
  }
  return newest?.seriesMetadata;
}

export function savedSeriesVisible(m: OfflineSeriesMetadata | undefined, adultShown: boolean) {
  return !m?.adult || m.adultHiding === false || (adultShown && m.adultConfigured !== false);
}

/** Use series IDs even when two editions have the same title. The display direction
 * affects the list alone, never what Continue opens or which page supplies the cover. */
export function deviceSeries(chapters: readonly OfflineChapter[], owner: string, ascending: boolean): DeviceSeries[] {
  const groups = new Map<string, OfflineChapter[]>();
  for (const chapter of chapters) {
    if (chapter.userId !== owner) continue;
    const group = groups.get(chapter.seriesId);
    if (group) group.push(chapter);
    else groups.set(chapter.seriesId, [chapter]);
  }
  return Array.from(groups, ([id, group]) => {
    const ordered = orderOfflineChapters(group, ascending);
    return {
      id, title: group[0].seriesTitle, chapters: ordered, metadata: savedSeriesMetadata(group),
      cover: group.find(c => c.cover) ?? ordered[ascending ? 0 : ordered.length - 1],
      unread: group.filter(c => !c.lastCompleted).length,
      lastRead: group.reduce((last, c) => Math.max(last, c.lastPageAt ?? 0), 0),
      resume: offlineContinue(group),
    };
  }).sort((a, b) => a.title.localeCompare(b.title, undefined, { numeric: true }));
}

// Only offer orders the saved chapter records can actually answer.
export const DEVICE_SORT_GROUPS = SORT_GROUPS.map(group => ({
  ...group, sorts: group.sorts.filter(s => ['az', 'read', 'unread', 'chapters'].includes(s.key)),
})).filter(group => group.sorts.length);

export function deviceMatches(series: readonly DeviceSeries[], query: string, sort: string, dir: SortDir, adultShown = false): DeviceSeries[] {
  const q = query.trim().toLocaleLowerCase();
  // Server classification includes libraries, custom rules and exemptions. Old saves remain
  // readable while their information is backfilled on the next connected Library visit.
  const matches = series.filter(s => savedSeriesVisible(s.metadata, adultShown) && s.title.toLocaleLowerCase().includes(q));
  const direction = dir === 'asc' ? 1 : -1;
  const titles = new Intl.Collator(undefined, { numeric: true });
  return matches.sort((a, b) => {
    if (sort === 'read' && (!a.lastRead || !b.lastRead)) return b.lastRead - a.lastRead;
    const delta = sort === 'chapters' ? a.chapters.length - b.chapters.length
      : sort === 'unread' ? a.unread - b.unread
      : sort === 'read' ? a.lastRead - b.lastRead
      : titles.compare(a.title, b.title);
    return delta * direction || titles.compare(a.title, b.title);
  });
}

export function deviceReaderHref(bookId: string, progress?: ReadProgress | null): string {
  // The series can have a newer completion or unread mark. Pin its resolved page so a stale local page cannot win.
  const start = progress && !progress.completed && progress.page > 0 ? progress.page : 1;
  const page = progress === undefined ? '' : '&page=' + start;
  return `/reader/?book=${encodeURIComponent(bookId)}&from=device` + page;
}
