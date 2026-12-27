import 'fake-indexeddb/auto';
import test from 'node:test';
import assert from 'node:assert/strict';
import { openDB } from 'idb';
import { setCurrentUser } from '../lib/api';
import { deviceReaderHref, deviceSeries, deviceMatches, DEVICE_SORT_GROUPS } from '../lib/deviceLibrary';
import { getOfflineChapter, noteOfflineProgress, rememberOfflineCover, type OfflineChapter } from '../lib/downloads';
import { deviceLibraryHref, deviceOnly, DEVICE_LIBRARY } from '../lib/libraryView';

const owner = 'alice';
function chapter(seriesId: string, number: string, partial: Partial<OfflineChapter> = {}): OfflineChapter {
  const bookId = seriesId + '-' + number;
  return {
    userId: owner, key: owner + ':' + bookId, bookId, seriesId, number,
    title: 'Chapter ' + number, seriesTitle: 'Edition ' + seriesId, pageCount: 3, totalBytes: 80,
    pages: [1, 2, 3].map(number => ({ number, width: 200, height: 300 })), savedAt: 1,
    ...partial,
  };
}

test('device groups keep editions apart and order both chapters and progress from saved data alone', () => {
  const saved = [
    chapter('A', '10'), chapter('A', '2', { lastPage: 2, lastPageAt: 8 }),
    chapter('A', '1', { lastCompleted: true, lastPageAt: 7 }),
    chapter('B', '3', { seriesTitle: 'Edition A' }),
    chapter('C', '1', { lastPageAt: 10, lastCompleted: true }),
    chapter('D', '1', { lastPage: 2, lastPageAt: 9 }),
    chapter('A', '8', { userId: 'bob', lastPageAt: 11 }),
  ];
  const series = deviceSeries(saved, owner, false);
  assert.deepEqual(series.map(s => s.id), ['A', 'B', 'C', 'D']);
  assert.deepEqual(series[0].chapters.map(c => c.number), ['10', '2', '1']);
  assert.equal(series[0].unread, 2);
  assert.equal(series[0].cover.number, '1');
  assert.equal(series[0].resume?.bookId, 'A-2');
  assert.equal(deviceSeries(saved, owner, true)[0].resume?.bookId, 'A-2');
  const ids = (sort: string, dir: 'asc' | 'desc', query = '') => deviceMatches(series, query, sort, dir).map(s => s.id);
  assert.deepEqual(ids('read', 'desc'), ['C', 'D', 'A', 'B']);
  assert.deepEqual(ids('read', 'asc'), ['A', 'D', 'C', 'B'], 'undated series stay last');
  assert.deepEqual(ids('az', 'desc', 'edition a'), ['A', 'B']);
  assert.deepEqual(ids('unread', 'asc'), ['C', 'B', 'D', 'A']);
  assert.deepEqual(ids('chapters', 'desc'), ['A', 'B', 'C', 'D']);
  assert.deepEqual(ids('az', 'asc', 'no match'), []);
  assert.deepEqual(series.map(s => s.id), ['A', 'B', 'C', 'D'], 'sorting must not mutate the saved collection');
  assert.deepEqual(DEVICE_SORT_GROUPS.flatMap(g => g.sorts.map(s => s.key)), ['read', 'chapters', 'unread', 'az']);
  assert.deepEqual(deviceSeries(saved, 'other', true), []);
});

test('the device shelf filters by the saved server decision and the local reveal before search and count', () => {
  const items = deviceSeries([
    chapter('A', '1', { seriesMetadata: { adult: true, adultConfigured: true } }),
    chapter('B', '1', { seriesMetadata: { adult: true, adultHiding: false } }),
    chapter('C', '1'),
    chapter('D', '1', { seriesMetadata: { adult: false, ageRating: 18 } }),
    chapter('E', '1', { seriesMetadata: { adult: true, adultConfigured: false } }),
  ], owner, true);
  const ids = (show: boolean, q = '') => deviceMatches(items, q, 'az', 'asc', show).map(s => s.id);
  assert.deepEqual(ids(false), ['B', 'C', 'D']);
  assert.deepEqual(ids(true), ['A', 'B', 'C', 'D']);
  assert.deepEqual(ids(false, 'edition a'), []);
  assert.deepEqual(ids(true, 'edition a'), ['A']);
  assert.equal(deviceMatches(items, '', 'az', 'asc').length, 3);
});

test('links preserve local navigation and keep search text and opaque IDs distinct', () => {
  assert.equal(deviceLibraryHref(), DEVICE_LIBRARY);
  const detail = new URL(deviceLibraryHref('a/b & c', 'café + bars'), 'https://example.test');
  assert.equal(detail.pathname, '/series/');
  assert.equal(detail.searchParams.get('id'), 'a/b & c');
  assert.equal(detail.searchParams.get('device'), '1');
  assert.deepEqual(Object.fromEntries(new URLSearchParams(detail.searchParams.get('returnTo')!)), { device: '1', q: 'café + bars' });
  assert.equal(deviceReaderHref('a#1'), '/reader/?book=a%231&from=device');
});

test('opening a filtered server chapter uses the resolved progress even when a saved copy remembers another page', () => {
  const link = '/reader/?book=ch&from=device&page=';
  assert.equal(deviceReaderHref('ch', { page: 4, completed: false }), link + '4');
  assert.equal(deviceReaderHref('ch', { page: 9, completed: true }), link + '1');
  assert.equal(deviceReaderHref('ch', { page: 0, completed: false }), link + '1');
  assert.equal(deviceReaderHref('ch', null), link + '1');
});

test('filtering preserves the Series query and does not take over server Downloads', () => {
  const filtered = new URL(deviceLibraryHref(undefined, undefined, 'view=downloads&folder=old&q=books&sort=read&dir=asc&lib=1'), 'https://example.test');
  assert.equal(deviceOnly(filtered.searchParams), true);
  assert.deepEqual(Object.fromEntries(filtered.searchParams), { device: '1', q: 'books', sort: 'read', dir: 'asc', lib: '1' });
  assert.equal(deviceOnly(new URLSearchParams('view=device&series=old')), true);
  assert.equal(deviceOnly(new URLSearchParams('view=downloads&device=1')), false);
  assert.equal(deviceOnly(new URLSearchParams('device=0')), false);
  const cleared = new URL(deviceLibraryHref(undefined, '', 'series=old&q=books'), 'https://example.test');
  assert.equal(cleared.search, '?device=1');
});

test('a local thumbnail follows the chapter owner and cannot revive deleted copies or undo progress', async t => {
  setCurrentUser(owner);
  await getOfflineChapter('schema', owner);
  const db = await openDB('yomi-offline');
  t.after(() => db.close());
  const first = chapter('A', '1');
  const second = chapter('A', '2');
  const source = '/img/series/A/thumb?v=2';
  const thumbnail = new Blob(['thumbnail'], { type: 'image/jpeg' });
  await db.put('chapters', { ...second, cover: new Blob(['broken']) });
  await noteOfflineProgress(second.bookId, 2, false, owner);
  const request = t.mock.method(globalThis, 'fetch', async () => { throw Error('unexpected image request'); });
  await rememberOfflineCover(second, source, thumbnail);
  const saved = (await getOfflineChapter(second.bookId, owner))!;
  assert.equal(saved.lastPage, 2);
  assert.equal(saved.coverSource, source);
  assert.equal(await saved.cover?.text(), 'thumbnail');
  assert.equal(deviceSeries([first, saved], owner, true)[0].cover.bookId, second.bookId);
  const updated = new Blob(['changed artwork'], { type: 'image/jpeg' });
  await rememberOfflineCover(saved, source + '&cb=2', updated);
  await rememberOfflineCover(saved, source + '&cb=1', thumbnail);
  assert.equal(await (await getOfflineChapter(second.bookId, owner))?.cover?.text(), 'changed artwork');
  await db.delete('chapters', second.key);
  await rememberOfflineCover(second, source, thumbnail);
  assert.equal(await getOfflineChapter(second.bookId, owner), undefined);
  await db.put('chapters', { ...second, savedAt: second.savedAt + 1 });
  await rememberOfflineCover(second, source, thumbnail);
  assert.equal((await getOfflineChapter(second.bookId, owner))?.cover, undefined);
  await db.put('chapters', second);
  setCurrentUser('bob');
  await rememberOfflineCover(second, source, thumbnail);
  setCurrentUser(owner);
  assert.equal((await getOfflineChapter(second.bookId, owner))?.cover, undefined);
  assert.equal(request.mock.callCount(), 0, 'saving an already decoded thumbnail needs no additional request');
});
