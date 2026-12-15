import 'fake-indexeddb/auto';
import { openDB } from 'idb';
import test, { beforeEach, after, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { setCurrentUser } from '../lib/api';
import { listDownloads, removeSavedCopies, type OfflineChapter } from '../lib/downloads';
import { savedSeries } from '../lib/offlineManagement';

const owner = 'reader';
const values = new Map<string, string>();
const restore: (() => void)[] = [];
function stub(target: object, key: string, value: unknown) {
  const old = Object.getOwnPropertyDescriptor(target, key);
  Object.defineProperty(target, key, { value, configurable: true });
  restore.push(() => old ? Object.defineProperty(target, key, old) : Reflect.deleteProperty(target, key));
}
stub(globalThis, 'window', new EventTarget());
stub(globalThis, 'document', Object.assign(new EventTarget(), { cookie: '' }));
stub(globalThis, 'localStorage', {
  getItem: (k: string) => values.get(k) ?? null,
  setItem: (k: string, v: string) => values.set(k, v),
  removeItem: (k: string) => values.delete(k),
});
stub(navigator, 'onLine', true);
after(() => { for (const undo of restore) undo(); });

beforeEach(async () => {
  setCurrentUser(owner);
  values.clear();
  await listDownloads(owner);
  const db = await openDB('yomi-offline');
  try {
    for (const store of ['chapters', 'pages', 'outbox']) await db.clear(store);
  } finally { db.close(); }
});

function copy(bookId: string, details: Partial<OfflineChapter> = {}): OfflineChapter {
  return {
    key: (details.userId ?? owner) + ':' + bookId, userId: owner, bookId,
    seriesId: 'series', seriesTitle: 'Series', number: '1', title: 'Book',
    savedAt: 100, totalBytes: 4, sizeMeasured: true, pageCount: 1,
    pages: [{ number: 1, width: 4, height: 5 }], ...details,
  };
}

async function store(...copies: OfflineChapter[]) {
  const db = await openDB('yomi-offline');
  try {
    for (const chapter of copies) {
      await db.put('chapters', chapter);
      await db.put('pages', new Blob(['page']), chapter.key + ':1');
    }
  } finally { db.close(); }
}

test('series sort uses newest copy, measured totals and numeric titles, leaving unknown sizes last', () => {
  const chapters = [
    copy('a', { seriesTitle: 'Title 2', savedAt: 4 }),
    copy('b', { seriesTitle: 'Title 2', savedAt: 3 }),
    copy('c', { seriesId: 'big', seriesTitle: 'Title 10', totalBytes: 9, savedAt: 1 }),
    copy('d', { seriesId: 'old', seriesTitle: 'Alpha', sizeMeasured: undefined, totalBytes: 20, savedAt: 2 }),
  ];
  assert.deepEqual(savedSeries(chapters, 'recent').map(s => s.id), ['series', 'old', 'big']);
  assert.deepEqual(savedSeries(chapters, 'title').map(s => s.id), ['old', 'series', 'big']);
  assert.deepEqual(savedSeries(chapters, 'size').map(s => s.size), [9, 8, null]);
});

test('bulk removal only touches the confirmed copies and preserves the progress outbox', async t => {
  const deleted: string[] = [];
  t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    if (init?.method === 'DELETE') deleted.push(String(input).split('?')[0]);
    return Response.json({});
  });
  const first = copy('first'), next = copy('next');
  const other = copy('first', { userId: 'other' });
  await store(first, other, copy('keep'), { ...next, savedAt: 101 });
  const db = await openDB('yomi-offline');
  let refreshes = 0;
  const listener = () => refreshes++;
  window.addEventListener('uchiyomi-offline-chapters-changed', listener);
  try {
    await db.add('outbox', { bookId: 'first', userId: owner });
    assert.equal(await removeSavedCopies(owner, [first, next, other]), 1);
    assert.deepEqual(deleted, ['/api/downloads/first']);
    assert.equal(refreshes, 1);
    assert.equal(await db.count('outbox'), 1);
    assert.deepEqual(await db.getAllKeys('pages'), ['other:first:1', 'reader:keep:1', 'reader:next:1']);
    setCurrentUser('other');
    await assert.rejects(removeSavedCopies(owner, [copy('keep')]));
  } finally {
    window.removeEventListener('uchiyomi-offline-chapters-changed', listener);
    db.close();
  }
});
