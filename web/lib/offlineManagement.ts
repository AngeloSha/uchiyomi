import type { OfflineChapter } from './downloads';

export type OfflineSort = 'recent' | 'size' | 'title';

export function savedSeries(items: readonly OfflineChapter[], sort: OfflineSort) {
  const groups = new Map<string, OfflineChapter[]>();
  for (const chapter of items) {
    let group = groups.get(chapter.seriesId);
    if (!group) {
      group = [];
      groups.set(chapter.seriesId, group);
    }
    group.push(chapter);
  }
  const rows = Array.from(groups, ([id, chapters]) => ({
    id, chapters, title: chapters[0].seriesTitle,
    latest: chapters.reduce((date, c) => Math.max(date, c.savedAt), 0),
    size: chapters.every(c => c.sizeMeasured) ? chapters.reduce((n, c) => n + c.totalBytes, 0) : null,
  }));
  const names = new Intl.Collator(undefined, { numeric: true });
  return rows.sort((a, b) => {
    if (sort === 'size' && a.size !== b.size) return (b.size ?? -1) - (a.size ?? -1);
    if (sort === 'recent' && a.latest !== b.latest) return b.latest - a.latest;
    return names.compare(a.title, b.title) || a.id.localeCompare(b.id);
  });
}
