import { savedSeriesMetadata, savedSeriesVisible } from './deviceLibrary';
import type { OfflineChapter } from './downloads';
import { offlineContinueChoice } from './offlineReading';
import { savedChapterBook } from './savedChapterBook';
import type { Book } from './types';

export interface SavedCard {
  book: Book;
  firstPage?: number;
}

/** Home uses the same resume rules as a series, limited to copies the signed-in reader can open. */
export function offlineHomeRails(chapters: readonly OfflineChapter[], ownerId: string, adultShown = false) {
  const groups = new Map<string, OfflineChapter[]>();
  for (const chapter of chapters) {
    if (chapter.userId !== ownerId || chapter.pageCount < 1) continue;
    const group = groups.get(chapter.seriesId);
    if (group) group.push(chapter);
    else groups.set(chapter.seriesId, [chapter]);
  }
  const reading: (SavedCard & { at: number })[] = [];
  const added: (SavedCard & { at: number })[] = [];
  for (const group of groups.values()) {
    if (!savedSeriesVisible(savedSeriesMetadata(group), adultShown)) continue;
    const { book: selected, kind } = offlineContinueChoice(group);
    if (!selected) continue;
    const { chapter, readProgress } = selected;
    const book = { ...savedChapterBook(chapter), readProgress };
    const firstPage = chapter.pages?.find(p => !p.junk && !p.missing && !p.removed)?.number;
    const continuing = kind === 'continue' || kind === 'next';
    const at = group.reduce((max, c) => Math.max(max, continuing ? c.lastPageAt ?? 0 : c.savedAt), 0);
    (continuing ? reading : added).push({ book, firstPage, at });
  }
  const recent = (cards: typeof reading) => cards.sort((a, b) => b.at - a.at).slice(0, 12);
  return { reading: recent(reading), added: recent(added) };
}
