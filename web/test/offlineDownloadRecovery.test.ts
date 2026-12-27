import 'fake-indexeddb/auto';
import test, { after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { openDB } from 'idb';
import { setCurrentUser } from '../lib/api';
import { clearOfflineAttempt, deleteDownload, downloadChapter, flushOfflineDownloadReports, getOfflineChapter, getPageBlob,
  isDownloaded, noteOfflineProgress, type StagedChapter } from '../lib/downloads';

const owner = 'reader-a';
const oldOnline = Object.getOwnPropertyDescriptor(navigator, 'onLine');
function online(value: boolean) { Object.defineProperty(navigator, 'onLine', { value, configurable: true }); }
beforeEach(() => { setCurrentUser(owner); online(false); });
after(() => { if (oldOnline) Object.defineProperty(navigator, 'onLine', oldOnline); else Reflect.deleteProperty(navigator, 'onLine'); });

function source(book: string, text = 'page'): StagedChapter {
  const blob = new Blob([text], { type: 'image/png' });
  return { manifest: {
    bookId: book, seriesId: 'series', seriesTitle: 'Series', number: '1', title: 'Chapter',
    readingDirection: 'RIGHT_TO_LEFT', coverUrl: '', pageCount: 1, totalBytes: blob.size, mediaType: null,
    pages: [{ number: 1, width: 100, height: 100, bytes: blob.size, url: '/unused' }],
  }, readPage: async () => blob };
}

test('restarting or dismissing an attempt clears every orphaned page for that attempt alone', async () => {
  const book = 'crash', attempt = 'stable-handle';
  await isDownloaded(book, owner);
  const db = await openDB('yomi-offline');
  try {
    const prefix = owner + ':' + book + ':pending:' + attempt + ':';
    const neighbors = [owner + ':' + book + ':pending:stable-handle-other:2',
      'reader-b:' + book + ':pending:' + attempt + ':20', owner + ':other:pending:' + attempt + ':1'];
    for (const key of [prefix + '1', prefix + '99', ...neighbors]) await db.put('pages', new Blob(['old']), key);
    const saved = await downloadChapter(book, undefined, owner, { source: source(book, 'fresh'), attempt });
    const live = saved.key + ':copy:' + saved.pageSet + ':1';
    assert.deepEqual((await db.getAllKeys('pages')).sort(), [...neighbors, live].sort());
    assert.equal(await (await getPageBlob(book, 1, owner))?.text(), 'fresh');
    await db.put('pages', new Blob(['interrupted again']), prefix + '99');
    await db.put('pages', new Blob(['aborted']), saved.key + ':copy:' + attempt + ':abandoned:1');
    setCurrentUser('reader-b');
    await assert.rejects(() => clearOfflineAttempt(book, owner, attempt));
    assert.ok(await db.get('pages', prefix + '99'));
    setCurrentUser(owner);
    await clearOfflineAttempt(book, owner, attempt);
    await clearOfflineAttempt(book, owner, attempt);
    assert.deepEqual((await db.getAllKeys('pages')).sort(), [...neighbors, live].sort());
    assert.equal(await (await getPageBlob(book, 1, owner))?.text(), 'fresh');
  } finally { db.close(); }
});

test('without Web Locks, a direct save leaves another tab’s unfinished pages alone', async t => {
  const previous = Object.getOwnPropertyDescriptor(navigator, 'locks');
  Object.defineProperty(navigator, 'locks', { value: undefined, configurable: true });
  t.after(() => { if (previous) Object.defineProperty(navigator, 'locks', previous); else Reflect.deleteProperty(navigator, 'locks'); });
  const book = 'parallel-tabs';
  await isDownloaded(book, owner);
  const db = await openDB('yomi-offline');
  t.after(() => db.close());
  const key = owner + ':' + book + ':copy:direct:other-tab:1';
  await db.put('pages', new Blob(['in flight']), key);
  await downloadChapter(book, undefined, owner, { source: source(book) });
  assert.equal(await (await db.get('pages', key)).text(), 'in flight');
  assert.equal(await (await getPageBlob(book, 1, owner))?.text(), 'page');
});

test('a replacement writes each Blob once and keeps the previous copy readable until publication', async t => {
  const book = 'single-write', attempt = 'same-handle';
  const first = await downloadChapter(book, undefined, owner, { source: source(book, 'first'), attempt });
  const db = await openDB('yomi-offline');
  t.after(() => db.close());
  const keys = async () => (await db.getAllKeys('pages')).filter(key => String(key).startsWith(first.key + ':'));
  const old = await keys();
  const put = IDBObjectStore.prototype.put;
  const writes: IDBValidKey[] = [];
  t.mock.method(IDBObjectStore.prototype, 'put', function(this: IDBObjectStore, ...args: Parameters<typeof put>) {
    if (this.name === 'pages') writes.push(args[1]!);
    return put.apply(this, args);
  });
  const replacement = source(book, 'second');
  const read = replacement.readPage;
  replacement.readPage = async () => {
    assert.equal(await (await getPageBlob(book, 1, owner))?.text(), 'first');
    await noteOfflineProgress(book, 1, true, owner);
    return read();
  };
  const saved = await downloadChapter(book, undefined, owner, { source: replacement, attempt });
  assert.equal(writes.length, 1);
  assert.notDeepEqual(writes, old);
  assert.deepEqual(await keys(), writes);
  assert.equal(saved.lastCompleted, true);
  await clearOfflineAttempt(book, owner, attempt);
  assert.equal(await (await getPageBlob(book, 1, owner))?.text(), 'second');
  await deleteDownload(book, owner);
  assert.deepEqual(await keys(), []);
});

test('cleanup during a retry cannot publish a partially removed copy', async () => {
  const book = 'interrupted', attempt = 'same-handle';
  const saved = await downloadChapter(book, undefined, owner, { source: source(book, 'original'), attempt });
  const retry = source(book);
  retry.manifest.pageCount = 2;
  retry.manifest.pages.push({ ...retry.manifest.pages[0], number: 2 });
  let read = 0;
  retry.readPage = async () => {
    if (++read === 2) await clearOfflineAttempt(book, owner, attempt);
    return new Blob(['replacement']);
  };
  await assert.rejects(downloadChapter(book, undefined, owner, { source: retry, attempt }), /staged page missing/);
  assert.deepEqual(await getOfflineChapter(book, owner), saved);
  assert.equal(await (await getPageBlob(book, 1, owner))?.text(), 'original');
  assert.equal(await getPageBlob(book, 2, owner), undefined);
});

test('legacy page keys survive a failed replacement and are retired with a successful one', async t => {
  const book = 'legacy-copy', key = owner + ':' + book;
  await isDownloaded(book, owner);
  const db = await openDB('yomi-offline');
  t.after(() => db.close());
  const legacy = { ...source(book).manifest, userId: owner, key, savedAt: 1, lastPage: 1 };
  await db.put('chapters', legacy);
  await db.put('pages', new Blob(['original']), key + ':1');
  assert.equal(await (await getPageBlob(book, 1, owner))?.text(), 'original');
  const put = IDBObjectStore.prototype.put;
  const fail = t.mock.method(IDBObjectStore.prototype, 'put', function(this: IDBObjectStore, ...args: Parameters<typeof put>) {
    if (this.name === 'chapters') throw new DOMException('quota', 'QuotaExceededError');
    return put.apply(this, args);
  });
  await assert.rejects(downloadChapter(book, undefined, owner, { source: source(book) }), /quota/);
  fail.mock.restore();
  assert.deepEqual(await getOfflineChapter(book, owner), legacy);
  assert.equal(await (await getPageBlob(book, 1, owner))?.text(), 'original');
  await downloadChapter(book, undefined, owner, { source: source(book, 'new') });
  assert.equal(await db.get('pages', key + ':1'), undefined);
  assert.equal(await (await getPageBlob(book, 1, owner))?.text(), 'new');
  await deleteDownload(book, owner);
  assert.equal((await db.getAllKeys('pages')).some(k => String(k).startsWith(key + ':')), false);
});

test('native imports return before their completion POST; overlapping replay preserves new reading progress', { timeout: 5000 }, async t => {
  const book = 'pending-completion', requested = Promise.withResolvers<void>(), response = Promise.withResolvers<Response>();
  const reports: unknown[] = [];
  t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    assert.equal(String(input), '/api/downloads');
    const body = JSON.parse(String(init?.body));
    if (body.bookId !== book) return Response.json({});
    reports.push(body); requested.resolve(); return response.promise;
  });
  online(true);
  await downloadChapter(book, undefined, owner, { source: source(book) });
  await requested.promise;
  assert.ok((await getOfflineChapter(book, owner))?.pendingDownloadReport);
  const reconnect = flushOfflineDownloadReports(owner), focus = flushOfflineDownloadReports(owner);
  await noteOfflineProgress(book, 1, true, owner);
  response.resolve(Response.json({}));
  await Promise.all([reconnect, focus]);
  await flushOfflineDownloadReports(owner);
  assert.deepEqual(reports, [{ bookId: book, seriesId: 'series', deviceId: 'ssr', status: 'complete', pageCount: 1, bytes: 4 }]);
  const saved = await getOfflineChapter(book, owner);
  assert.equal(saved?.pendingDownloadReport, undefined);
  assert.equal(saved?.lastPage, 1);
  assert.equal(saved?.lastCompleted, true);
});

test('failed or late completion reports remain scoped to their original owner and survive until acknowledged', async t => {
  const book = 'failed-report';
  const requested = Promise.withResolvers<void>(), response = Promise.withResolvers<Response>();
  let count = 0;
  t.mock.method(globalThis, 'fetch', async (_input: RequestInfo | URL, init?: RequestInit) => {
    if (JSON.parse(String(init?.body)).bookId !== book) return Response.json({});
    if (++count === 1) throw new TypeError('Connection dropped');
    if (count === 2) { requested.resolve(); return response.promise; }
    return Response.json({});
  });
  await downloadChapter(book, undefined, owner, { source: source(book) });
  assert.equal(count, 0);
  const token = (await getOfflineChapter(book, owner))?.pendingDownloadReport;
  assert.ok(token);
  online(true);
  await flushOfflineDownloadReports(owner);
  assert.equal((await getOfflineChapter(book, owner))?.pendingDownloadReport, token);
  const sending = flushOfflineDownloadReports(owner);
  await requested.promise;
  setCurrentUser('reader-b');
  response.resolve(Response.json({}));
  await sending;
  await flushOfflineDownloadReports('reader-b');
  await flushOfflineDownloadReports(owner);
  assert.equal(count, 2);
  setCurrentUser(owner);
  assert.equal((await getOfflineChapter(book, owner))?.pendingDownloadReport, token);
  await flushOfflineDownloadReports(owner);
  assert.equal(count, 3);
  assert.equal((await getOfflineChapter(book, owner))?.pendingDownloadReport, undefined);
});

test('a late acknowledgement for a replaced chapter cannot clear the new copy’s pending report', async t => {
  const book = 'replaced-report';
  const requested = Promise.withResolvers<void>(), response = Promise.withResolvers<Response>();
  const receivedBytes: number[] = [];
  t.mock.method(globalThis, 'fetch', async (_input: RequestInfo | URL, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body));
    if (body.bookId !== book) return Response.json({});
    receivedBytes.push(body.bytes);
    if (receivedBytes.length === 1) { requested.resolve(); return response.promise; }
    return Response.json({});
  });
  await downloadChapter(book, undefined, owner, { source: source(book, 'old') });
  online(true);
  const replay = flushOfflineDownloadReports(owner);
  await requested.promise;
  online(false);
  await downloadChapter(book, undefined, owner, { source: source(book, 'new pages') });
  response.resolve(Response.json({}));
  await replay;
  assert.ok((await getOfflineChapter(book, owner))?.pendingDownloadReport);
  assert.equal(await (await getPageBlob(book, 1, owner))?.text(), 'new pages');
  online(true);
  await flushOfflineDownloadReports(owner);
  assert.deepEqual(receivedBytes, [3, 9]);
  assert.equal((await getOfflineChapter(book, owner))?.pendingDownloadReport, undefined);
});

test('a resumed job joining another active copy still cleans its abandoned attempt', async () => {
  const book = 'joined-save', attempt = 'resumed', requested = Promise.withResolvers<void>(), body = Promise.withResolvers<Blob>();
  await isDownloaded(book, owner);
  const db = await openDB('yomi-offline');
  try {
    const abandoned = owner + ':' + book + ':pending:' + attempt + ':17';
    await db.put('pages', new Blob(['orphan']), abandoned);
    const first = source(book);
    first.readPage = async () => { requested.resolve(); return body.promise; };
    const download = downloadChapter(book, undefined, owner, { source: first });
    await requested.promise;
    const queued = downloadChapter(book, undefined, owner, { source: source(book, 'unused'), attempt });
    body.resolve(new Blob(['active']));
    await Promise.all([download, queued]);
    assert.equal(await db.get('pages', abandoned), undefined);
    assert.equal(await (await getPageBlob(book, 1, owner))?.text(), 'active');
  } finally { db.close(); }
});
