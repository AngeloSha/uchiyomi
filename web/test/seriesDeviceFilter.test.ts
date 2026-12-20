import test from 'node:test';
import assert from 'node:assert/strict';
import { continueChoice } from '../lib/continueLabel';
import { deviceDownloadChoice, seriesDeviceFilter } from '../lib/seriesDeviceFilter';
import { chaptersToSave } from '../lib/offlineSelection';
import type { Book, Page } from '../lib/types';

const book = (number: number): Book => ({
  number, id: String(number), seriesId: 's', seriesTitle: 'Series', name: 'Chapter ' + number,
  media: { pagesCount: 10 }, metadata: {},
});
const catalog: Page<Book> = {
  content: [book(3), { ...book(2), readProgress: { page: 6, completed: false } }, { ...book(1), pruned: true }],
  totalElements: 3, totalPages: 1, size: 3, number: 0, first: true, last: true,
};

test('the series device filter distinguishes loading, no copies, and a saved chapter missing from the server', () => {
  assert.equal(seriesDeviceFilter(undefined, []), undefined);
  assert.equal(seriesDeviceFilter(catalog, undefined), undefined);
  assert.deepEqual(seriesDeviceFilter(catalog, [])?.content, []);
  assert.equal(seriesDeviceFilter(catalog, [{ bookId: '4' }]), null);
});

test('Continue and Next use only saved chapters, including pruned copies, without changing catalog order', () => {
  const saved = [{ bookId: '1', lastPage: 4, lastPageAt: 10 }, { bookId: '3' }];
  const filtered = seriesDeviceFilter(catalog, saved)!;
  assert.deepEqual(filtered.content.map(b => b.number), [3, 1]);
  assert.equal(filtered.totalElements, 2);
  const choice = continueChoice(filtered.content, () => true);
  assert.equal(choice.kind, 'continue');
  assert.equal(choice.book?.readProgress?.page, 4);
  const done = seriesDeviceFilter(catalog, [{ ...saved[0], lastCompleted: true }, saved[1]])!;
  const next = continueChoice(done.content, () => true);
  assert.equal(next.kind, 'next');
  assert.equal(next.book?.number, 3);
  assert.equal(catalog.content[2].readProgress, undefined);
  assert.equal(continueChoice(catalog.content, () => true).book?.number, 2);
});

test('Next can download beyond the saved list using the latest local page, even when Continue says Read again', () => {
  const filtered = seriesDeviceFilter(catalog, [{ bookId: '2', lastPage: 10, lastPageAt: 10, lastCompleted: true }])!;
  assert.equal(continueChoice(filtered.content, () => true).kind, 'again');
  const choice = deviceDownloadChoice(catalog.content, filtered.content);
  assert.equal(choice.book?.number, 3);
  const next = chaptersToSave(catalog.content, choice, new Set(['2']), new Set(), { range: 'next', count: 1 });
  assert.deepEqual(next.map(b => b.id), ['3']);
  assert.equal(catalog.content[1].readProgress?.page, 6, 'the offline filter must leave the server copy alone');
});

test('newer server progress still wins over an older saved page', () => {
  const chapter = { ...book(1), readProgress: { page: 7, completed: false, readDate: new Date(20).toISOString() } };
  const filtered = seriesDeviceFilter({ ...catalog, content: [chapter] }, [{ bookId: '1', lastPage: 3, lastPageAt: 10 }]);
  assert.equal(filtered?.content[0].readProgress?.page, 7);
});
