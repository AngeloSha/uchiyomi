import 'fake-indexeddb/auto';
import test, { after, before, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { IDBObjectStore } from 'fake-indexeddb';
import { openDB, type IDBPDatabase } from 'idb';
import { setCurrentUser } from '../lib/api';
import { downloadChapter, getOfflineChapter, listDownloadsWithSizes, type OfflineChapter } from '../lib/downloads';

const owner = 'local-reader';
let db: IDBPDatabase;
before(async () => {
  setCurrentUser(owner);
  await getOfflineChapter('bootstrap', owner);
  db = await openDB('yomi-offline');
});
beforeEach(async () => {
  setCurrentUser(owner);
  await Promise.all(['chapters', 'pages'].map(store => db.clear(store)));
});
after(() => db.close());

async function seed(bookId: string, userId = owner, totalBytes = 0) {
  const key = userId + ':' + bookId;
  const chapter: OfflineChapter = {
    key, userId, bookId, seriesId: 'series', seriesTitle: 'A series', title: bookId, number: '1',
    pageCount: 2, totalBytes, savedAt: 1, lastPage: 2,
    pages: [2, 5].map(number => ({ number, width: null, height: null })),
  };
  await db.put('chapters', chapter);
  for (const p of chapter.pages) await db.put('pages', new Blob([new Uint8Array(p.number)]), key + ':' + p.number);
  return chapter;
}

test('new downloads measure the image bytes even with an unknown manifest size', async t => {
  const pages = [2, 5].map(number => ({ number, width: null, height: null, bytes: null, url: '/images/' + number, mediaType: null }));
  const manifest = { bookId: 'book', seriesId: 'series', seriesTitle: 'A series', title: 'Chapter',
    number: '1', pageCount: 2, totalBytes: 0, readingDirection: 'LEFT_TO_RIGHT' as const, mediaType: null, coverUrl: '', pages };
  const reports: [string, number][] = [];
  t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.endsWith('/download-manifest')) return Response.json(manifest);
    if (url.startsWith('/images/')) return new Response(new Uint8Array(Number(url.split('/').pop())));
    assert.equal(url, '/api/downloads');
    const { status, bytes } = JSON.parse(String(init?.body));
    reports.push([status, bytes]);
    return Response.json({});
  });
  const foreground = await downloadChapter('book', undefined, owner);
  assert.equal(foreground.totalBytes, 7);
  assert.equal(foreground.sizeMeasured, true);
  assert.deepEqual(reports, [['downloading', 0], ['complete', 7]]);
});

test('existing chapters are measured once from their own committed blobs, even offline', async t => {
  await seed('legacy');
  await seed('estimate', owner, 123);
  await seed('legacy', 'other');
  await db.put('pages', new Blob(['abandoned']), owner + ':legacy:pending:attempt:2');
  const fetch = t.mock.method(globalThis, 'fetch', () => { throw Error('unexpected network request'); });
  const get = IDBObjectStore.prototype.get;
  const readPages: unknown[] = [];
  t.mock.method(IDBObjectStore.prototype, 'get', function(this: IDBObjectStore, ...args: Parameters<typeof get>) {
    if (this.name === 'pages') readPages.push(args[0]);
    return get.apply(this, args);
  });
  let initial: OfflineChapter[] = [];
  const repaired = await listDownloadsWithSizes(owner, rows => { initial = rows; });
  assert.deepEqual(initial.map(c => c.totalBytes).sort((a, b) => a - b), [0, 123]);
  assert.deepEqual(repaired.map(c => c.totalBytes), [7, 7]);
  assert.ok(repaired.every(c => c.sizeMeasured && c.lastPage === 2));
  assert.deepEqual(readPages.sort(), ['estimate:2', 'estimate:5', 'legacy:2', 'legacy:5'].map(k => owner + ':' + k));
  assert.equal((await db.get('chapters', 'other:legacy')).sizeMeasured, undefined);
  readPages.length = 0;
  assert.deepEqual(await listDownloadsWithSizes(owner), repaired);
  assert.deepEqual(readPages, []);
  assert.equal(fetch.mock.callCount(), 0);
});

test('measuring an old list cannot recreate a deleted chapter or overwrite newer progress', async () => {
  const kept = await seed('kept'), removed = await seed('removed');
  let write: Promise<void> | undefined;
  const repaired = await listDownloadsWithSizes(owner, () => {
    const tx = db.transaction('chapters', 'readwrite');
    void tx.store.delete(removed.key);
    void tx.store.put({ ...kept, lastPage: 5 });
    write = tx.done;
  });
  await write;
  assert.deepEqual(repaired.map(c => [c.bookId, c.lastPage, c.totalBytes]), [['kept', 5, 7]]);
  assert.equal(await db.get('chapters', removed.key), undefined);
});

test('switching readers during a measurement discards the old result', async t => {
  const chapter = await seed('private');
  const get = IDBObjectStore.prototype.get;
  t.mock.method(IDBObjectStore.prototype, 'get', function(this: IDBObjectStore, ...args: Parameters<typeof get>) {
    if (this.name === 'pages') setCurrentUser('other');
    return get.apply(this, args);
  });
  assert.deepEqual(await listDownloadsWithSizes(owner), []);
  assert.deepEqual(await db.get('chapters', chapter.key), chapter);
});
