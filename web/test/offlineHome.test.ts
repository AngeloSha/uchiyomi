import test from 'node:test';
import assert from 'node:assert/strict';
import type { OfflineChapter } from '../lib/downloads';
import { offlineHomeRails } from '../lib/offlineHome';

function chapter(seriesId: string, number: string, props: Partial<OfflineChapter> = {}): OfflineChapter {
  const bookId = seriesId + number;
  return {
    key: 'reader:' + bookId, userId: 'reader', seriesId, bookId, number,
    seriesTitle: 'Same title', title: 'Chapter ' + number, pageCount: 8, totalBytes: 42, savedAt: 1,
    pages: [{ number: 1, width: null, height: null, junk: true }, { number: 2, width: null, height: null }], ...props,
  };
}

test('offline Home chooses the latest partial chapter per series and the next saved chapter across gaps', () => {
  const { reading, added } = offlineHomeRails([
    chapter('A', '2', { lastPage: 2, lastPageAt: 20 }),
    chapter('A', '10.5', { lastPage: 3, lastPageAt: 80 }),
    chapter('B', '10'), chapter('B', '2', { lastPageAt: 90, lastCompleted: true }), chapter('B', '12–15'),
    chapter('C', '1', { lastCompleted: true, lastPageAt: 100 }),
    chapter('D', '10', { savedAt: 200 }), chapter('D', '2'),
  ], 'reader');
  assert.deepEqual(reading.map(r => r.book.id), ['B10', 'A10.5']);
  assert.equal(reading[1].book.readProgress?.page, 3);
  assert.equal(reading[1].book.metadata.number, '10.5');
  assert.equal(reading[1].firstPage, 2);
  assert.deepEqual(added.map(r => r.book.id), ['D2', 'C1']);
});

test('offline Home cannot mix accounts, even with the same series ID or an empty collection', () => {
  const chapters = [
    chapter('A', '1', { lastPage: 7, lastPageAt: 10, userId: 'other' }),
    chapter('A', '2', { pages: [] }),
    chapter('B', '9', { pageCount: 0 }),
  ];
  const result = offlineHomeRails(chapters, 'reader');
  assert.equal(result.reading.length, 0);
  assert.equal(result.added.length, 1);
  assert.equal(result.added[0].book.id, 'A2');
  assert.equal(result.added[0].firstPage, undefined);
  assert.deepEqual(offlineHomeRails(chapters, 'signed-out'), { reading: [], added: [] });
});

test('saved sort keys can put a special between two numbered chapters', () => {
  const { reading } = offlineHomeRails([
    chapter('A', '2', { lastPageAt: 20, lastCompleted: true }),
    { ...chapter('A', 'Extra'), numberSort: 2.5 },
    chapter('A', '3'),
  ], 'reader');
  assert.equal(reading[0].book.metadata.number, 'Extra');
  assert.equal(reading[0].book.metadata.numberSort, 2.5);
});

test('legacy specials follow numbered chapters when starting, advancing and rereading on Home', () => {
  const saved = [chapter('A', 'Special 10'), chapter('A', '2'), chapter('A', '1')];
  const fresh = offlineHomeRails(saved, 'reader');
  assert.equal(fresh.added[0].book.id, 'A1');

  const afterTwo = offlineHomeRails(saved.map(c => ({ ...c, lastCompleted: c.number === '2' })), 'reader');
  assert.equal(afterTwo.reading[0].book.metadata.number, 'Special 10');

  const finished = offlineHomeRails(saved.map(c => ({ ...c, lastCompleted: true })), 'reader');
  assert.equal(finished.added[0].book.id, 'A1');
});

test('the local preview bounds how many chapter images are needed on startup', () => {
  const { added } = offlineHomeRails(Array.from({ length: 30 }, (_, i) => chapter(String(i), '1', { savedAt: i })), 'reader');
  assert.equal(added.length, 12);
  assert.equal(added[0].book.seriesId, '29');
});

test('offline Home uses the Library reveal for both shelves and mixed legacy saves', () => {
  const seriesMetadata = { adult: true, adultConfigured: true, adultHiding: true };
  const items = [
    chapter('A', '1', { seriesMetadata }),
    chapter('A', '2', { lastPage: 3, lastPageAt: 8 }),
    chapter('B', '1', { seriesMetadata }),
    chapter('C', '2', { seriesMetadata: { ...seriesMetadata, adultConfigured: false } }),
  ];
  assert.deepEqual(offlineHomeRails(items, 'reader'), { reading: [], added: [] });
  const shown = offlineHomeRails(items, 'reader', true);
  assert.deepEqual(shown.reading.map(card => card.book.id), ['A2']);
  assert.deepEqual(shown.added.map(card => card.book.id), ['B1']);
});
