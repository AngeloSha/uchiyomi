import { continueChoice } from './continueLabel';
import { savedSeriesMetadata, savedSeriesVisible } from './deviceLibrary';
import type { OfflineChapter } from './downloads';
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
    // Some older saves have a display number only. Keep ranges and decimals in the subtitle.
    const books = group.map((c): Book => ({
      id: c.bookId, seriesId: c.seriesId, seriesTitle: c.seriesTitle, name: c.title,
      number: Number.parseFloat(c.number) || 0,
      metadata: { number: c.number, numberSort: c.numberSort },
      media: { pagesCount: c.pageCount },
      readProgress: { page: c.lastPage ?? 0, completed: !!c.lastCompleted,
        readDate: c.lastPageAt ? new Date(c.lastPageAt).toJSON() ?? undefined : undefined },
    }));
    const { book, kind } = continueChoice(books, () => true);
    if (!book) continue;
    const chapter = group.find(c => c.bookId === book.id)!;
    const firstPage = chapter.pages?.find(p => !p.junk && !p.missing && !p.removed)?.number;
    const continuing = kind === 'continue' || kind === 'next';
    const at = group.reduce((max, c) => Math.max(max, continuing ? c.lastPageAt ?? 0 : c.savedAt), 0);
    (continuing ? reading : added).push({ book, firstPage, at });
  }
  const recent = (cards: typeof reading) => cards.sort((a, b) => b.at - a.at).slice(0, 12);
  return { reading: recent(reading), added: recent(added) };
}
