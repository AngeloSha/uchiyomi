import type { OfflineChapter } from './downloads';
import type { Book } from './types';

/** Adapt a local copy to the series row, including saves made before richer manifests. */
export function savedChapterBook(c: OfflineChapter): Book {
  const number = c.numberSort ?? Number.parseFloat(c.number);
  return {
    id: c.bookId, seriesId: c.seriesId, seriesTitle: c.seriesTitle, name: c.title,
    number: Number.isFinite(number) ? number : 0,
    metadata: { number: c.number, numberSort: c.numberSort, releaseDate: c.releaseDate },
    media: { pagesCount: c.pageCount },
    chapterName: c.chapterTitle, scanlator: c.scanlator,
    missingPages: c.pages?.filter(p => p.missing).map(p => p.number),
    readProgress: { page: c.lastPage ?? 0, completed: !!c.lastCompleted },
  };
}
