import { continueChoice, continueText } from './continueLabel';
import type { OfflineChapter } from './downloads';
import { t as tr } from './i18n';

// The saved number is a display label, including ranges such as 12–15. The reader
// walks these in ascending order even when the account lists newest chapters first.
const natural = new Intl.Collator('en', { numeric: true });
function position(chapter: OfflineChapter): number {
  if (chapter.numberSort != null && Number.isFinite(chapter.numberSort)) return chapter.numberSort;
  const start = parseFloat(chapter.number);
  return Number.isFinite(start) ? start : Infinity;
}

export function orderOfflineChapters(chapters: readonly OfflineChapter[], ascending = true): OfflineChapter[] {
  const sorted = [...chapters].sort((a, b) =>
    position(a) - position(b)
    || natural.compare(a.number, b.number)
    || natural.compare(a.title, b.title)
    || a.bookId.localeCompare(b.bookId));
  return ascending ? sorted : sorted.reverse();
}

export function offlineProgress(chapter: OfflineChapter): string {
  if (chapter.lastCompleted) return tr('Finished');
  if (!chapter.lastPage || chapter.lastPage < 1) return '';
  return tr('page {page} of {pages}', { page: chapter.lastPage, pages: chapter.pageCount });
}

export function offlineContinueChoice(chapters: readonly OfflineChapter[]) {
  // Use the local sequence as the sort key, and keep the original display number
  // for the label. Only copies that can actually open offline enter this choice.
  const books = orderOfflineChapters(chapters).map((chapter, index) => ({
    chapter,
    id: chapter.bookId,
    number: index,
    name: chapter.title,
    metadata: { number: String(chapter.number ?? '') },
    media: { pagesCount: chapter.pageCount },
    readProgress: {
      page: chapter.lastPage ?? 0,
      completed: chapter.lastCompleted === true,
      readDate: chapter.lastPageAt ? new Date(chapter.lastPageAt).toJSON() ?? undefined : undefined,
    },
  }));
  return continueChoice(books, () => true);
}

export function offlineContinue(chapters: readonly OfflineChapter[]) {
  const choice = offlineContinueChoice(chapters);
  if (!choice.book) return null;
  return { bookId: choice.book.id, ...continueText(choice) };
}
