import 'fake-indexeddb/auto';
import { openDB } from 'idb';
import test, { beforeEach, after, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { setCurrentUser } from '../lib/api';
import { listDownloads, removeSavedCopies, type OfflineChapter } from '../lib/downloads';
import { holdOfflineReader, savedSeries, removalPolicy, setRemovalPolicy, removeFinishedWhenSynced } from '../lib/offlineManagement';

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
    pages: [{ number: 1, width: 4, height: 5, contentVersion: 'saved-version' }], ...details,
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

const image = () => new Response(null, { headers: { 'Content-Type': 'image/png' } });

function server(t: TestContext, afterCheck?: () => void, probe: (url: URL, init: RequestInit) => Response = image) {
  const deleted: string[] = [];
  t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (init?.method === 'HEAD') return probe(new URL(url, 'https://yomi.test'), init);
    if (init?.method === 'DELETE') {
      deleted.push(url.split('?')[0]);
      return Response.json({});
    }
    if (!url.startsWith('/api/series/series/books?')) throw new Error('Unavailable');
    if (!new URL(url, 'https://yomi.test').searchParams.has('offlineCleanup')) throw new Error('Must bypass the offline cache');
    afterCheck?.();
    return Response.json({ content: ['done', 'queued', 'rereading', 'partial', 'broken', 'pruned', 'unread', 'empty', 'earlier', 'resaved', 'local'].map(id => ({
      id, seriesId: 'series', media: { pagesCount: id === 'empty' ? 0 : id === 'rereading' ? 40 : 1, status: id === 'broken' ? 'ERROR' : 'READY' },
      missingPages: id === 'partial' ? [1] : null,
      pruned: id === 'pruned', readProgress: { completed: id !== 'unread', page: id === 'rereading' ? 3 : 1 },
    })) });
  });
  return deleted;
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
  const deleted = server(t);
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

test('retention is off by default and isolated by account, and malformed settings never enable it', () => {
  assert.equal(removalPolicy(owner).retention, 'off');
  setRemovalPolicy(owner, 'day');
  assert.equal(removalPolicy('other').retention, 'off');
  assert.throws(() => setRemovalPolicy('other', 'week'));
  for (const value of ['{', '{"retention":["leave"],"since":3}', '{"retention":"leave"}']) {
    values.set('uchiyomi.remove-finished.' + owner, value);
    assert.equal(removalPolicy(owner).retention, 'off');
  }
});

test('a failed settings write leaves the previous policy in place and reports failure to the control', t => {
  setRemovalPolicy(owner, 'week');
  t.mock.method(localStorage, 'removeItem', () => { throw new Error('Storage unavailable'); });
  assert.throws(() => setRemovalPolicy(owner, 'off'), /Storage unavailable/);
  assert.equal(removalPolicy(owner).retention, 'week');
});

test('cleanup only removes new, fully synced finishes still available on the server', async t => {
  const deleted = server(t);
  setRemovalPolicy(owner, 'leave');
  const { since } = removalPolicy(owner);
  const finished = { lastPageAt: since + 1, lastCompleted: true };
  await store(...['done', 'queued', 'pruned', 'unread', 'empty', 'missing'].map(id => copy(id, finished)),
    copy('rereading', finished), copy('partial', finished), copy('broken', finished),
    copy('earlier', { ...finished, lastPageAt: since - 1 }),
    copy('resaved', { ...finished, savedAt: since + 3 }),
    copy('local', { ...finished, lastCompleted: false }),
    copy('unavailable', { ...finished, seriesId: 'hidden' }));
  const db = await openDB('yomi-offline');
  try {
    await db.add('outbox', { bookId: 'queued', userId: owner });
    await db.add('outbox', { bookId: 'done', userId: 'other' });
    assert.equal(await removeFinishedWhenSynced(owner, new AbortController().signal, since + 10), 1);
    assert.deepEqual(deleted, ['/api/downloads/done']);
    assert.equal(await db.count('chapters'), 12);
    assert.equal(await db.count('pages'), 12);
    assert.equal(await db.count('outbox'), 2);
  } finally { db.close(); }
});

test('a READY catalogue row cannot replace a live check of the saved file version', async t => {
  setRemovalPolicy(owner, 'leave');
  const at = removalPolicy(owner).since + 1;
  const done = copy('done', { lastPageAt: at, lastCompleted: true });
  const requests: [URL, RequestInit][] = [];
  let respond = image;
  const deleted = server(t, undefined, (url, init) => {
    requests.push([url, init]);
    return respond();
  });
  const run = () => removeFinishedWhenSynced(owner, new AbortController().signal, at + requests.length);
  await store(done);
  for (const result of [
    () => new Response(null, { status: 404 }),
    () => new Response(null, { status: 409 }),
    () => new Response(null, { headers: { 'Content-Type': 'text/html' } }),
    () => { throw new TypeError('Network unavailable'); },
  ]) {
    respond = result;
    assert.equal(await run(), 0);
  }
  assert.equal(requests.length, 4);
  for (const [url, init] of requests) {
    assert.equal(url.pathname, '/img/books/done/page/1');
    assert.equal(url.searchParams.get('cv'), 'saved-version');
    assert.ok(url.searchParams.has('offlineCleanup'));
    assert.equal(new Headers(init.headers).get('Cache-Control'), 'no-store');
  }
  assert.deepEqual(deleted, []);
  const db = await openDB('yomi-offline');
  try {
    assert.equal(await db.count('chapters'), 1);
    assert.equal(await db.count('pages'), 1);
  } finally { db.close(); }
  respond = image;
  assert.equal(await run(), 1);
  assert.deepEqual(deleted, ['/api/downloads/done']);
});

test('automatic removal keeps unversioned copies and chapters with a different page count', async t => {
  setRemovalPolicy(owner, 'leave');
  const at = removalPolicy(owner).since + 1;
  const done = copy('done', { lastPageAt: at, lastCompleted: true });
  const deleted = server(t);
  await store({ ...done, pages: [{ ...done.pages[0], contentVersion: undefined }] });
  assert.equal(await removeFinishedWhenSynced(owner, new AbortController().signal, at), 0);
  await store({ ...done, pageCount: 2, pages: [...done.pages, { ...done.pages[0], number: 2 }] });
  assert.equal(await removeFinishedWhenSynced(owner, new AbortController().signal, at), 0);
  assert.deepEqual(deleted, []);
});

test('cleanup skips open readers for this account and retries after the last one closes', async t => {
  const deleted = server(t);
  setRemovalPolicy(owner, 'leave');
  const at = removalPolicy(owner).since + 1;
  await store(copy('done', { lastPageAt: at, lastCompleted: true }));
  const run = () => removeFinishedWhenSynced(owner, new AbortController().signal, at);
  async function openReader(account: string) {
    const { promise, resolve } = Promise.withResolvers<void>();
    const close = holdOfflineReader(account, resolve);
    t.after(close);
    await promise;
    return close;
  }
  await openReader('other');
  const first = await openReader(owner);
  const second = await openReader(owner);
  assert.equal(await run(), 0);
  first();
  assert.equal(await run(), 0);
  assert.deepEqual(deleted, []);
  assert.equal((await listDownloads(owner)).length, 1);
  second();
  assert.equal(await run(), 1);
  assert.deepEqual(deleted, ['/api/downloads/done']);
});

test('without Web Locks automatic cleanup leaves saved chapters available for manual removal', async t => {
  const deleted = server(t);
  setRemovalPolicy(owner, 'leave');
  const at = removalPolicy(owner).since + 1;
  const done = copy('done', { lastPageAt: at, lastCompleted: true });
  await store(done);
  t.mock.getter(navigator, 'locks', () => undefined);
  const ready = t.mock.fn();
  const close = holdOfflineReader(owner, ready);
  assert.equal(ready.mock.callCount(), 1);
  close();
  assert.equal(await removeFinishedWhenSynced(owner, new AbortController().signal, at), 0);
  assert.deepEqual(deleted, []);
  assert.equal(await removeSavedCopies(owner, [done]), 1);
});

test('cleanup respects the delay and a preference change during a server check', async t => {
  setRemovalPolicy(owner, 'week');
  const at = removalPolicy(owner).since + 1;
  await store(copy('done', { lastCompleted: true, lastPageAt: at }));
  let checks = 0;
  server(t, () => { if (++checks === 1) setRemovalPolicy(owner, 'off'); });
  const run = (days: number) => removeFinishedWhenSynced(owner, new AbortController().signal, at + days * 86400000);
  assert.equal(await run(6), 0);
  assert.equal(checks, 0);
  assert.equal(await run(7), 0);
  assert.equal(checks, 1);
  setRemovalPolicy(owner, 'day');
  const updated = removalPolicy(owner).since + 1;
  await store(copy('done', { lastCompleted: true, lastPageAt: updated }));
  assert.equal(await removeFinishedWhenSynced(owner, new AbortController().signal, updated + 86400000), 1);
});

test('a reopened chapter, a different account or a cancelled check keeps the saved copy', async t => {
  const chapter = copy('done', { lastCompleted: true, lastPageAt: Date.now() });
  const control = new AbortController();
  await store({ ...chapter, lastCompleted: false });
  assert.equal(await removeSavedCopies(owner, [chapter], control.signal), 0);
  setRemovalPolicy(owner, 'leave');
  const at = removalPolicy(owner).since + 10;
  await store({ ...chapter, lastPageAt: at });
  server(t, () => setCurrentUser('other'));
  assert.equal(await removeFinishedWhenSynced(owner, control.signal, at), 0);
  setCurrentUser(owner);
  control.abort();
  assert.equal(await removeFinishedWhenSynced(owner, control.signal, at), 0);
  assert.equal((await listDownloads(owner)).length, 1);
});
