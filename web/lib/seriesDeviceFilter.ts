import type { OfflineChapter } from './downloads';
import type { Book, Page } from './types';

type SavedProgress = Pick<OfflineChapter, 'bookId' | 'lastPage' | 'lastPageAt' | 'lastCompleted'>;

/** Wait for both lists. A missing catalog record needs the local detail instead of an incomplete shelf. */
export function seriesDeviceFilter(catalog?: Page<Book>, saved?: readonly SavedProgress[]): Page<Book> | null | undefined {
  if (!catalog || !saved) return undefined;
  const copies = new Map(saved.map(chapter => [chapter.bookId, chapter]));
  const content: Book[] = [];
  for (const book of catalog.content) {
    const copy = copies.get(book.id);
    if (!copy) continue;
    // A page turn made offline can still be waiting to sync when the reader returns to the list.
    const serverAt = Date.parse(book.readProgress?.readDate ?? book.readProgress?.lastModified ?? '') || 0;
    if (copy.lastPageAt && copy.lastPageAt > serverAt) {
      content.push({ ...book, readProgress: {
        page: copy.lastPage ?? 0, completed: !!copy.lastCompleted, readDate: new Date(copy.lastPageAt).toJSON(),
      } });
    } else content.push(book);
  }
  if (content.length !== copies.size) return null;
  return { ...catalog, content, size: content.length, totalElements: content.length };
}
