import 'fake-indexeddb/auto';
import test, { after, beforeEach, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { openDB } from 'idb';
import { IDBObjectStore } from 'fake-indexeddb';
import { setCurrentUser } from '../lib/api';
import { downloadChapter, downloadedSeriesIds, getOfflineChapter, getPageBlob } from '../lib/downloads';
import { controlOfflineJob, queueOfflineChapters, startOfflineWorker, retryOfflineJob, dismissOfflineJob } from '../lib/offlineJobs';
import { batchBytes, DownloadRates } from '../lib/offlineDownloadProgress';
import { runSmartOffline } from '../lib/offlineSync';
import type { NativeHost } from '../lib/native';

const reader = 'reader', series = 'series';
const browser = Object.assign(new EventTarget(), { uchiyomiNative: undefined as NativeHost | undefined });
function deviceDownloads(batchStatus: boolean) {
  browser.uchiyomiNative = { platform: 'ios', protocolVersion: 2, serverOrigin: 'https://books.example',
    offlineTransfers: { version: 1, batchStatus } };
}
const restore: (() => void)[] = [];
function browserValue(object: object, key: string, value: unknown) {
  const prior = Object.getOwnPropertyDescriptor(object, key);
  Object.defineProperty(object, key, { value, configurable: true });
  restore.push(() => { if (prior) Object.defineProperty(object, key, prior); else Reflect.deleteProperty(object, key); });
}
browserValue(globalThis, 'window', browser);
browserValue(globalThis, 'document', Object.assign(new EventTarget(), { cookie: '' }));
browserValue(globalThis, 'localStorage', { getItem: () => 'test-device' });
after(() => { for (const reset of restore.reverse()) reset(); });

interface QueuedBatch {
  control?: string;
  id: string; ownerId: string; error: string | null;
  chapters: { bookId: string; handle: string; saved: boolean; submitted: boolean; received?: number }[];
}

async function batches(): Promise<QueuedBatch[]> {
  const db = await openDB('uchiyomi-offline-jobs');
  try { return await db.getAll('jobs'); } finally { db.close(); }
}

beforeEach(async () => {
  setCurrentUser(reader);
  browserValue(navigator, 'onLine', true);
  browser.uchiyomiNative = undefined;
  await queueOfflineChapters(reader, series, 'Series', []);
  const db = await openDB('uchiyomi-offline-jobs');
  try { await db.clear('jobs'); } finally { db.close(); }
});

function manifest(book: string) {
  return Response.json({ bookId: book, seriesId: series, seriesTitle: 'Series', title: book, number: '1',
    pageCount: 1, totalBytes: 4, pages: [{ number: 1, width: 3, height: 4, url: '/pages/' + book }] });
}

test('repeated taps queue each chapter once; a restarted foreground worker retries only unfinished chapters', async t => {
  // Reintroduce by dropping the `scheduled` filter in queueOfflineChapters: both taps queue 'first' and the sorted
  // ids are no longer ['first', 'second']; drop `if (chapter.saved) continue` in advance and 'first' downloads again
  // on retry.
  const pages: string[] = [];
  let interrupted = true;
  t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.endsWith('/download-manifest')) return manifest(url.split('/')[3]);
    if (url === '/api/downloads') return Response.json({});
    assert.match(url, /^\/pages\//);
    const book = url.split('/')[2]; pages.push(book);
    if (interrupted && book === 'second') throw new TypeError('Connection lost');
    return new Response(book);
  });
  await Promise.all([queueOfflineChapters(reader, series, 'Series', ['first', 'second', 'first']),
    queueOfflineChapters(reader, series, 'Series', ['first', 'second'])]);
  const [job] = await batches();
  assert.deepEqual((await batches()).flatMap(b => b.chapters.map(c => c.bookId)).sort(), ['first', 'second']);
  let stop = startOfflineWorker(reader);
  t.after(() => stop());
  await t.waitFor(async () => {
    const [row] = await batches();
    assert.equal(row?.error, 'network');
    assert.equal(row.chapters.find(c => c.bookId === 'first')?.saved, true);
  });
  stop();
  assert.equal(await (await getPageBlob('first', 1, reader))?.text(), 'first');
  assert.equal(await getOfflineChapter('second', reader), undefined);
  setCurrentUser('another-reader');
  await dismissOfflineJob('another-reader', job.id);
  await retryOfflineJob('another-reader', job.id);
  assert.equal((await batches())[0]?.error, 'network');
  await assert.rejects(() => queueOfflineChapters(reader, series, 'Series', ['wrong-owner']));
  setCurrentUser(reader);
  interrupted = false;
  await retryOfflineJob(reader, job.id);
  stop = startOfflineWorker(reader);
  await t.waitFor(async () => assert.equal((await batches()).length, 0));
  assert.deepEqual(pages, ['first', 'second', 'second']);
  assert.equal(await (await getPageBlob('second', 1, reader))?.text(), 'second');
});

test('batch bytes include only known lengths and retain completed chapter bytes', () => {
  // Reintroduce by summing `expected` when a chapter has none (treat it as 0) in batchBytes: the second assertion
  // gets a total instead of null and the Offline card shows a size it cannot know.
  const finished = { saved: true, received: 200 };
  const loading = { saved: false, received: 75, expected: 400 };
  assert.deepEqual(batchBytes([finished, loading]), { received: 275, totalBytes: 600 });
  assert.deepEqual(batchBytes([finished, loading, { saved: false }]), { received: 275, totalBytes: null });
  assert.deepEqual(batchBytes([{ saved: true }, loading]), { received: 75, totalBytes: null });
});

test('batch speed counts overlapping and completed downloads in the same window and resets after suspension', () => {
  // Reintroduce by dropping `rates.reset()`'s clearing of the readings: the first reading after suspension is not a
  // baseline and recent(20000) is a rate; drop the apportioning in recent() and a long poll gap reads 400 B/s
  // instead of 100.
  const rates = new DownloadRates();
  rates.observe('a', 1000, 0);
  rates.observe('b', 500, 0);
  rates.observe('a', 1200, 500);
  assert.equal(rates.recent(500), null);
  rates.observe('a', 1600, 800);
  rates.finish('a');
  rates.observe('b', 600, 2000);
  assert.equal(rates.recent(2000), 350);
  rates.observe('b', 600, 7500);
  assert.equal(rates.recent(7500), 0);
  assert.equal(rates.recent(14000), null);
  rates.reset();
  rates.observe('b', 5000, 20000);
  assert.equal(rates.recent(20000), null);
  rates.observe('b', 7000, 40000);
  assert.equal(rates.recent(40000), 100, 'a long interval between polls does not turn into a speed spike');
});

test('foreground bytes advance within a page; saved pages advance only after the write', { timeout: 5000 }, async t => {
  // Reintroduce by reading pages with `response.blob()` only (no TransformStream in readNetworkPage): no progress
  // arrives before the page ends and `partial` never resolves, so the test times out.
  const book = 'streamed-pages';
  const info = await manifest(book).json();
  const partial = Promise.withResolvers<void>();
  const finishPage = Promise.withResolvers<void>();
  const progress: number[][] = [];
  let time = 0;
  t.mock.method(performance, 'now', () => time);
  t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.endsWith('/download-manifest')) return Response.json({
      ...info, pageCount: 2, pages: [info.pages[0], { ...info.pages[0], number: 2, url: '/pages/two' }],
    });
    if (url === '/api/downloads') return Response.json({});
    if (url === '/pages/two') return new Response('123');
    let first = true;
    return new Response(new ReadableStream<Uint8Array>({
      async pull(controller) {
        if (first) {
          first = false;
          time += 500;
          controller.enqueue(Uint8Array.of(1, 2));
        } else {
          await finishPage.promise;
          time += 1000;
          controller.enqueue(Uint8Array.of(3, 4));
          controller.close();
        }
      },
    }, { highWaterMark: 0 }), { headers: { 'Content-Type': 'image/png' } });
  });
  const work = downloadChapter(book, (done, total, received) => {
    progress.push([done, total, received]);
    if (done === 0 && received === 2) partial.resolve();
  }, reader);
  try {
    await partial.promise;
    assert.equal(await getOfflineChapter(book, reader), undefined);
  } finally { finishPage.resolve(); }
  await work;
  assert.ok(progress.some(([done, , received]) => done === 1 && received === 4));
  assert.deepEqual(progress.at(-1), [2, 2, 7]);
  assert.equal((await getPageBlob(book, 1, reader))?.type, 'image/png');
});

test('a stalled foreground transfer shows zero speed before the current page completes', { timeout: 5000 }, async t => {
  // Reintroduce by deleting the 1-second foregroundRateTimer in downloadForeground: no update is sent while the page
  // stalls, `stalled` never resolves and the test times out.
  const book = 'stalled-page';
  const waiting = Promise.withResolvers<void>(), downloading = Promise.withResolvers<void>(), stalled = Promise.withResolvers<void>();
  const saved = Promise.withResolvers<void>();
  let time = 0;
  t.mock.method(performance, 'now', () => time);
  let page!: ReadableStreamDefaultController<Uint8Array>;
  t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.endsWith('/download-manifest')) return manifest(book);
    if (url === '/api/downloads') return Response.json({});
    return new Response(new ReadableStream<Uint8Array>({ start(controller) { page = controller; } }));
  });
  const channel = new BroadcastChannel('uchiyomi-offline-jobs');
  channel.onmessage = ({ data: { detail } }) => {
    if (detail?.state !== 'saving' || detail.pagesTotal !== 1 || detail.pagesDone !== 0) return;
    if (!detail.received) waiting.resolve();
    else if (detail.bytesPerSecond > 0) downloading.resolve();
    else if (detail.bytesPerSecond === 0) stalled.resolve();
  };
  await queueOfflineChapters(reader, series, 'Series', [book]);
  const stop = startOfflineWorker(reader, () => saved.resolve());
  t.after(() => { stop(); channel.close(); });
  await waiting.promise;
  time = 2000;
  page.enqueue(new Uint8Array(1000));
  await downloading.promise;
  time = 12000;
  await stalled.promise;
  assert.equal(await getOfflineChapter(book, reader), undefined);
  page.close();
  await saved.promise;
});

function smartOfflinePlan(t: TestContext, ids: string[], beforePage?: (book: string) => Promise<void>) {
  const requested: string[] = [];
  t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.startsWith('/api/offline/plan?')) return Response.json({ content: ids.map(bookId => ({ bookId, seriesId: series })) });
    if (url.endsWith('/download-manifest')) {
      const book = url.split('/')[3];
      requested.push(book);
      return manifest(book);
    }
    if (url === '/api/downloads') return Response.json({});
    assert.match(url, /^\/pages\//);
    const book = url.split('/')[2];
    await beforePage?.(book);
    return new Response(book);
  });
  return requested;
}

test('Smart Offline skips only the current account’s queued chapters', async t => {
  // Reintroduce by dropping `!reserved.has(p.bookId)` in runSmartOffline: 'reserved' is downloaded too; read the
  // reservations without the owner index and the other account's 'available' is skipped.
  await queueOfflineChapters(reader, series, 'Series', ['reserved']);
  setCurrentUser('another-reader');
  await queueOfflineChapters('another-reader', series, 'Series', ['available']);
  setCurrentUser(reader);
  const requests = smartOfflinePlan(t, ['reserved', 'available']);
  const progress: number[][] = [];
  assert.equal(await runSmartOffline(2, (done, total) => progress.push([done, total])), 1);
  assert.deepEqual(requests, ['available']);
  assert.deepEqual(progress, [[1, 1]]);
  assert.equal(await getOfflineChapter('reserved', reader), undefined);
  assert.equal((await getOfflineChapter('available', reader))?.userId, reader);
});

test('Smart Offline rechecks reservations before each chapter when a batch starts during the sync', async t => {
  // Reintroduce by dropping the per-chapter `isDownloaded`/`reservations()` recheck in runSmartOffline:
  // 'sync-queued' is downloaded behind the batch and the requests list gains it.
  const requests = smartOfflinePlan(t, ['sync-first', 'sync-queued', 'sync-finished', 'sync-last'], async book => {
    if (book !== 'sync-first') return;
    await queueOfflineChapters(reader, series, 'Series', ['sync-queued']);
    await downloadChapter('sync-finished', undefined, reader);
  });
  const progress: number[][] = [];
  assert.equal(await runSmartOffline(4, (done, total) => progress.push([done, total])), 2);
  assert.deepEqual(progress.at(-1), [2, 2]);
  assert.deepEqual(requests, ['sync-first', 'sync-finished', 'sync-last']);
  assert.equal(await getOfflineChapter('sync-queued', reader), undefined);
  assert.deepEqual((await batches()).map(row => row.chapters.map(c => c.bookId)), [['sync-queued']]);
});

test('pause aborts an active page, survives a restart, and resume keeps committed chapters', async t => {
  // Reintroduce by not passing `signal` to downloadChapter in downloadForeground: the stalled page is never aborted
  // and the job stays 'pausing'; drop the reserved check in runSmartOffline and the paused chapter is saved anyway.
  const pages: string[] = [];
  let paused = false;
  t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.startsWith('/api/offline/plan?')) return Response.json({ content: [{ bookId: 'pause-next', seriesId: series }] });
    if (url.endsWith('/download-manifest')) return manifest(url.split('/')[3]);
    if (url === '/api/downloads') return Response.json({});
    const book = url.split('/')[2];
    pages.push(book);
    if (book === 'pause-next' && !paused) {
      return new Promise<Response>((_, reject) => init!.signal!.addEventListener('abort', () => {
        paused = true;
        reject(new DOMException('Paused', 'AbortError'));
      }, { once: true }));
    }
    return new Response(book);
  });
  await queueOfflineChapters(reader, series, 'Series', ['pause-done', 'pause-next']);
  const [batch] = await batches();
  let stop = startOfflineWorker(reader);
  t.after(() => stop());
  await t.waitFor(() => assert.equal(pages.length, 2));
  await assert.rejects(controlOfflineJob('someone-else', batch.id, 'cancel'));
  await controlOfflineJob(reader, batch.id, 'pause');
  await t.waitFor(async () => assert.equal((await batches())[0]?.control, 'paused'));
  assert.ok(paused);
  assert.ok(await getOfflineChapter('pause-done', reader));
  assert.equal(await getOfflineChapter('pause-next', reader), undefined);
  stop();
  stop = startOfflineWorker(reader);
  assert.equal(await runSmartOffline(5), 0);
  assert.equal(await getOfflineChapter('pause-next', reader), undefined);
  await controlOfflineJob(reader, batch.id, 'resume');
  await t.waitFor(async () => assert.equal((await batches()).length, 0));
  assert.deepEqual(pages, ['pause-done', 'pause-next', 'pause-next']);
});

test('cancelling a partial chapter leaves earlier saves in place and releases the remaining chapters', async t => {
  // Reintroduce by skipping clearOfflineAttempt in settleControl, or deleting saved chapters on cancel: the staged
  // page of 'partial' survives, or 'done' disappears.
  const stalled = Promise.withResolvers<void>();
  t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.endsWith('/download-manifest')) {
      const book = url.split('/')[3];
      if (book !== 'partial') return manifest(book);
      const info = await manifest(book).json();
      return Response.json({ ...info, pageCount: 2, pages: [info.pages[0], { ...info.pages[0], number: 2, url: '/pages/stall' }] });
    }
    if (url === '/api/downloads') return Response.json({});
    if (url === '/pages/stall') {
      stalled.resolve();
      return new Promise<Response>((_, reject) => init!.signal!.addEventListener('abort', () => reject(init!.signal!.reason), { once: true }));
    }
    return new Response(url);
  });
  await queueOfflineChapters(reader, series, 'Series', ['done', 'partial', 'unstarted']);
  const [batch] = await batches();
  t.after(startOfflineWorker(reader));
  await stalled.promise;
  const db = await openDB('yomi-offline');
  t.after(() => db.close());
  const partial = async () => (await db.getAllKeys('pages')).some(key => String(key).startsWith('reader:partial:pending:'));
  assert.equal(await partial(), true);
  await controlOfflineJob(reader, batch.id, 'cancel');
  await t.waitFor(async () => assert.equal((await batches()).length, 0));
  assert.equal(await partial(), false);
  assert.equal(await (await getPageBlob('done', 1, reader))?.text(), '/pages/done');
  assert.equal(await getOfflineChapter('partial', reader), undefined);
  assert.equal(await getOfflineChapter('unstarted', reader), undefined);
});

for (const action of ['pause', 'cancel'] as const) {
  test(`${action} settles before the worker starts the next batch`, { timeout: 5000 }, async t => {
    // Reintroduce by moving settleControl back out of the job's lock (only on a later pass): the first batch is
    // still 'pausing'/'cancelling' when the second one starts.
    const pages: string[] = [];
    t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith('/download-manifest')) return manifest(url.split('/')[3]);
      if (url === '/api/downloads') return Response.json({});
      pages.push(url);
      const signal = init!.signal!;
      return new Promise<Response>((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
    });
    await queueOfflineChapters(reader, series, 'Series', [action + '-a']);
    await queueOfflineChapters(reader, series, 'Series', [action + '-b']);
    const [first, second] = await batches();
    t.after(startOfflineWorker(reader));
    await t.waitFor(() => assert.equal(pages[0], '/pages/' + first.chapters[0].bookId));
    await controlOfflineJob(reader, first.id, action);
    await t.waitFor(() => assert.equal(pages[1], '/pages/' + second.chapters[0].bookId));
    const stopped = (await batches()).find(row => row.id === first.id);
    if (action === 'pause') assert.equal(stopped?.control, 'paused');
    else assert.equal(stopped, undefined);
  });
}

test('a leased worker settles a pause discovered at checkpoint before starting another batch', async t => {
  // Reintroduce by settling only when the abort signal fired (drop `batch.control ||` in process's finally): a pause
  // found at checkpoint stays 'pausing' while the next batch downloads.
  const count = restore.length;
  browserValue(navigator, 'locks', undefined);
  t.after(() => { for (const reset of restore.splice(count)) reset(); });
  await queueOfflineChapters(reader, series, 'Series', ['lease-a']);
  await queueOfflineChapters(reader, series, 'Series', ['lease-b']);
  const [first] = await batches();
  const db = await openDB('uchiyomi-offline-jobs');
  t.after(() => db.close());
  let stateAtNextPage: QueuedBatch | undefined;
  smartOfflinePlan(t, [], async book => {
    const row = await db.get('jobs', first.id);
    // Another tab persisted the pause without delivering a broadcast.
    if (book === first.chapters[0].bookId) await db.put('jobs', { ...row, control: 'pausing' });
    else stateAtNextPage = row;
  });
  t.after(startOfflineWorker(reader));
  await t.waitFor(async () => assert.equal((await batches()).length, 1));
  assert.equal(stateAtNextPage?.control, 'paused');
  assert.ok(stateAtNextPage.chapters[0].saved);
});

test('a queued chapter and Smart Offline share an in-flight request', async t => {
  // Reintroduce by deleting the activeDownloads join in downloadChapter: the chapter's manifest is requested twice
  // and `requests` is ['shared', 'shared'].
  const started = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  const requests = smartOfflinePlan(t, ['shared'], async () => {
    started.resolve();
    await release.promise;
  });
  const sync = runSmartOffline(1);
  await started.promise;
  await queueOfflineChapters(reader, series, 'Series', ['shared']);
  t.after(startOfflineWorker(reader));
  release.resolve();
  await sync;
  await t.waitFor(async () => assert.equal((await batches()).length, 0));
  assert.deepEqual(requests, ['shared']);
  assert.equal(await (await getPageBlob('shared', 1, reader))?.text(), 'shared');
});

test('aborting a joiner stops its progress callbacks while Smart Offline finishes once', { timeout: 5000 }, async t => {
  // Reintroduce by deleting the `if (active && options.signal)` branch of downloadChapter: the joiner's promise
  // waits for the stalled Smart Offline save and the test times out.
  const book = 'abort-joined';
  const started = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  const requests = smartOfflinePlan(t, [book], async () => {
    started.resolve();
    await release.promise;
  });
  const sync = runSmartOffline(1);
  t.after(async () => { release.resolve(); await sync; });
  await started.promise;
  const controller = new AbortController();
  let updates = 0;
  const joined = downloadChapter(book, () => updates++, reader, { ifMissing: true, signal: controller.signal });
  controller.abort();
  await assert.rejects(joined, { name: 'AbortError' });
  await assert.rejects(downloadChapter(book, undefined, reader, { signal: controller.signal }), { name: 'AbortError' });
  release.resolve();
  assert.equal(await sync, 1);
  assert.equal(updates, 0);
  assert.deepEqual(requests, [book]);
  assert.equal(await (await getPageBlob(book, 1, reader))?.text(), book);
});

for (const locks of [true, false]) {
  test(`finding another tab’s copy ${locks ? 'after the chapter lock' : 'at publish'} refreshes local lists`, async t => {
    // Reintroduce by returning the found copy without invalidateDownloadedSeries() (after the lock, or at publish):
    // `changes` stays 0 and downloadedSeriesIds keeps its stale answer.
    const book = locks ? 'copy-under-lock' : 'copy-at-publish';
    assert.equal((await downloadedSeriesIds(reader)).has(book), false);
    const db = await openDB('yomi-offline');
    t.after(() => db.close());
    const key = reader + ':' + book;
    const publishCopy = async () => { await db.put('chapters', { key, userId: reader, bookId: book, seriesId: book }); };
    const requests = smartOfflinePlan(t, [], locks ? undefined : publishCopy);
    let changes = 0;
    const changed = () => changes++;
    browser.addEventListener('uchiyomi-offline-chapters-changed', changed);
    t.after(() => browser.removeEventListener('uchiyomi-offline-chapters-changed', changed));
    const save = () => downloadChapter(book, undefined, reader, { ifMissing: true });
    if (locks) {
      let pending!: ReturnType<typeof save>;
      await navigator.locks.request('uchiyomi-offline-chapter-' + key, async () => {
        pending = save();
        await publishCopy();
      });
      await pending;
    } else {
      const count = restore.length;
      browserValue(navigator, 'locks', undefined);
      t.after(() => { for (const reset of restore.splice(count)) reset(); });
      await save();
    }
    assert.deepEqual(requests, locks ? [] : [book]);
    assert.equal(changes, 1);
    assert.ok((await downloadedSeriesIds(reader)).has(book));
  });
}

test('a restart reclaims just the abandoned pages and skips an already published copy', async t => {
  // Reintroduce by skipping the `cleanup()` at the start of saveChapter: the abandoned staged page stays; widen
  // stagedPages beyond this account and attempt and the 'untouched' page is deleted.
  const book = 'saved-while-closed';
  const requests = smartOfflinePlan(t, []);
  await queueOfflineChapters(reader, series, 'Series', [book]);
  const [batch] = await batches();
  const saved = await downloadChapter(book, undefined, reader);
  const db = await openDB('yomi-offline');
  t.after(() => db.close());
  const old = reader + ':' + book + ':pending:' + batch.id + ':14';
  const other = 'another-' + old;
  await db.put('pages', new Blob(['pending']), old);
  await db.put('pages', new Blob(['untouched']), other);
  t.after(startOfflineWorker(reader));
  await t.waitFor(async () => assert.equal((await batches()).length, 0));
  assert.deepEqual(requests, [book]);
  assert.deepEqual(await getOfflineChapter(book, reader), saved);
  assert.equal(await db.get('pages', old), undefined);
  assert.equal(await (await db.get('pages', other)).text(), 'untouched');
});

test('only complete and accurate page sizes yield a byte total', async t => {
  // Reintroduce by keeping `expected` when a page's real size differs (drop `if (blob.size !== p.bytes) expected =
  // undefined`): 'overestimated' reports a total of 7.
  const bytes = [4, 7, null];
  t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.endsWith('/download-manifest')) {
      const info = await manifest(url.split('/')[3]).json();
      const size = bytes.shift();
      return Response.json({ ...info, totalBytes: size ?? 0, pages: [{ ...info.pages[0], bytes: size }] });
    }
    if (url === '/api/downloads') return Response.json({});
    return new Response('page');
  });
  for (const [book, expected] of [['exact', 4], ['overestimated', undefined], ['unknown', undefined]] as const) {
    let total: number | undefined;
    await downloadChapter(book, (_done, _count, _received, value) => { total = value; }, reader);
    assert.equal(total, expected);
  }
});

test('a second tab can pause while its chapter is locked elsewhere', { timeout: 5000 }, async t => {
  // Reintroduce by dropping `{ signal: options.signal }` from the chapter lock request: the waiting worker cannot be
  // paused until the other tab lets go and the test times out.
  const book = 'chapter-lock';
  const requests = smartOfflinePlan(t, []);
  await queueOfflineChapters(reader, series, 'Series', [book]);
  const [batch] = await batches();
  const key = 'uchiyomi-offline-chapter-' + reader + ':' + book;
  await navigator.locks.request(key, async () => {
    t.after(startOfflineWorker(reader));
    await t.waitFor(async () => assert.ok((await navigator.locks.query()).pending?.some(lock => lock.name === key)));
    await controlOfflineJob(reader, batch.id, 'pause');
    await t.waitFor(async () => assert.equal((await batches())[0]?.control, 'paused'));
  });
  assert.deepEqual(requests, []);
  await controlOfflineJob(reader, batch.id, 'resume');
  await t.waitFor(async () => assert.equal((await batches()).length, 0));
  assert.deepEqual(requests, [book]);
});

test('a local HTTP tab skips a busy batch and takes over once the previous claim expires', async t => {
  // Reintroduce by claiming a lease without checking `expires`: 'busy' is downloaded at once next to the other tab;
  // skip the old lease's clearOfflineAttempt and its staged page survives the takeover.
  const count = restore.length;
  browserValue(crypto, 'randomUUID', undefined);
  browserValue(navigator, 'locks', undefined);
  t.after(() => { for (const reset of restore.splice(count)) reset(); });
  const requests = smartOfflinePlan(t, []);
  await queueOfflineChapters(reader, series, 'Series', ['busy']);
  const [batch] = await batches();
  const db = await openDB('uchiyomi-offline-jobs');
  t.after(() => db.close());
  await getOfflineChapter('busy', reader);
  const copies = await openDB('yomi-offline');
  t.after(() => copies.close());
  const key = reader + ':busy:pending:other:1';
  await copies.put('pages', new Blob(['pending']), key);
  await db.put('jobs', { ...batch, lease: { token: 'other', expires: Date.now() + 60_000 } });
  await queueOfflineChapters(reader, series, 'Series', ['free']);
  t.after(startOfflineWorker(reader));
  await t.waitFor(async () => assert.equal((await batches()).length, 1));
  assert.deepEqual(requests, ['free']);
  assert.ok(await copies.get('pages', key));
  await db.put('jobs', { ...batch, lease: { token: 'other', expires: Date.now() - 1 } });
  browser.dispatchEvent(new Event('online'));
  await t.waitFor(async () => assert.equal((await batches()).length, 0));
  assert.deepEqual(requests, ['free', 'busy']);
  assert.equal(await copies.get('pages', key), undefined);
});

test('opening the app offline leaves the queue waiting, and the connection coming back saves it', async t => {
  // Reintroduce by dropping the `!serverReachableHint()` skip in Worker.process: the batch is marked failed with a
  // network error the moment the app opens on a train, and "the queue is waiting" fails.
  const count = restore.length;
  browserValue(navigator, 'onLine', false);
  // Newest first: the second browserValue below records `false` as its prior value.
  t.after(() => { for (const reset of restore.splice(count).reverse()) reset(); });
  const requests = smartOfflinePlan(t, []);
  await queueOfflineChapters(reader, series, 'Series', ['while-offline']);
  t.after(startOfflineWorker(reader));
  await new Promise(resolve => setTimeout(resolve, 50));
  const [waiting] = await batches();
  assert.deepEqual([waiting?.error, waiting?.control, requests], [null, undefined, []], 'the queue is waiting');
  browserValue(navigator, 'onLine', true);
  browser.dispatchEvent(new Event('online'));
  await t.waitFor(async () => assert.equal((await batches()).length, 0));
  assert.deepEqual(requests, ['while-offline']);
  assert.ok(await getOfflineChapter('while-offline', reader));
});

test('pausing a batch that joined a stalled Smart Offline save settles at once, and the shared save still lands', { timeout: 5000 }, async t => {
  // Reintroduce by deleting the `if (active && options.signal)` branch of downloadChapter: the joining batch waits on
  // the shared transfer, stays "pausing" for as long as it stalls, and "settles while the transfer stalls" fails.
  const book = 'joined-stall';
  const started = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  const requests = smartOfflinePlan(t, [book], async () => {
    started.resolve();
    await release.promise;
  });
  const sync = runSmartOffline(1);
  t.after(async () => { release.resolve(); await sync; });
  await started.promise;
  // Queued straight into the jobs database: queueOfflineChapters is the series page's path, Smart Offline's plan
  // already holds the chapter, and the point is a batch that joins the transfer in flight.
  const db = await openDB('uchiyomi-offline-jobs');
  t.after(() => db.close());
  await db.put('jobs', { id: 'joined-batch', ownerId: reader, seriesId: series, seriesTitle: 'Series',
    chapters: [{ bookId: book, saved: false }], error: null });
  t.after(startOfflineWorker(reader));
  await t.waitFor(async () => assert.ok((await batches())[0]));
  await new Promise(resolve => setTimeout(resolve, 20));
  await controlOfflineJob(reader, 'joined-batch', 'pause');
  await t.waitFor(async () => assert.equal((await batches())[0]?.control, 'paused', 'settles while the transfer stalls'));
  release.resolve();
  assert.equal(await sync, 1);
  assert.deepEqual(requests, [book]);
  assert.equal(await (await getPageBlob(book, 1, reader))?.text(), book);
});

test('a web-only queue from before the update finishes without requesting native handles', async t => {
  deviceDownloads(false);
  const book = 'pre-upgrade-queue';
  const db = await openDB('uchiyomi-offline-jobs');
  try {
    await db.put('jobs', { id: 'existing', ownerId: reader, seriesId: series, seriesTitle: 'Series',
      chapters: [{ bookId: book, saved: false }], error: null });
  } finally { db.close(); }
  const requests = smartOfflinePlan(t, []);
  t.after(startOfflineWorker(reader));
  await t.waitFor(async () => assert.equal((await batches()).length, 0));
  assert.deepEqual(requests, [book]);
  assert.equal(await (await getPageBlob(book, 1, reader))?.text(), book);
});

test('native hands over the batch, keeps its handles across restarts and releases failed work on dismissal', async t => {
  deviceDownloads(false);
  const submitted = new Map<string, string>();
  const released: string[] = [];
  const inspected = new Set<string>();
  let interrupted = false;
  t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.endsWith('/offline-transfer') && url.startsWith('/api/books/')) {
      assert.equal(init?.method, 'POST');
      return Response.json({ path: '/api/offline-transfer', grant: 'test'.repeat(16) });
    }
    assert.ok(url.startsWith('/__uchiyomi/offline-transfer/'));
    assert.equal(new Headers(init?.headers).get('X-Uchiyomi-Owner'), reader);
    const handle = url.split('/').pop()!;
    if (init?.method === 'POST') {
      assert.ok(!submitted.has(handle), 'A restart must not submit an existing native handle twice');
      const body = JSON.parse(String(init.body));
      assert.equal(body.ownerId, reader);
      submitted.set(handle, body.bookId);
      return new Response(null, { status: 201 });
    }
    if (init?.method === 'DELETE') {
      released.push(handle);
      return new Response(null, { status: 204 });
    }
    if (!submitted.has(handle)) return new Response(null, { status: 404 });
    inspected.add(handle);
    return Response.json({ state: interrupted ? 'failed' : 'transferring', received: 10, total: null });
  });
  await queueOfflineChapters(reader, series, 'Series', ['native-a', 'native-b']);
  let stop = startOfflineWorker(reader);
  t.after(() => stop());
  await t.waitFor(async () => {
    const [row] = await batches();
    assert.equal(row?.chapters.filter(c => c.submitted).length, 2);
    assert.deepEqual([...submitted.values()].sort(), ['native-a', 'native-b']);
    assert.ok(inspected.size > 0, 'At least one transferred chapter is being monitored');
  });
  stop();
  const [job] = await batches();
  interrupted = true;
  stop = startOfflineWorker(reader);
  await t.waitFor(async () => assert.equal((await batches())[0]?.error, 'transfer'));
  await dismissOfflineJob(reader, job.id);
  assert.deepEqual(released.sort(), [...submitted.keys()].sort());
  assert.deepEqual(await batches(), []);
});

test('a single snapshot covers 88 transfers on each poll, including after relaunch', async t => {
  deviceDownloads(true);
  const books = Array.from({ length: 88 }, (_, n) => 'snapshot-' + n);
  await queueOfflineChapters(reader, series, 'Series', books);
  const [{ chapters }] = await batches();
  const handles = chapters.map(c => c.handle);
  const submitted = new Set<string>();
  let polls = 0, preflights = 0;
  t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    assert.equal(init?.method, 'POST');
    if (url.startsWith('/api/books/')) return Response.json({ path: '/api/offline-transfer', grant: 'test'.repeat(16) });
    assert.equal(new Headers(init?.headers).get('X-Uchiyomi-Owner'), reader);
    if (url === '/__uchiyomi/offline-transfer/status') {
      assert.deepEqual(JSON.parse(String(init.body)), { handles });
      if (!submitted.size) {
        preflights++;
        return Response.json(handles.map(() => null));
      }
      assert.equal(submitted.size, books.length);
      polls++;
      return Response.json(handles.map((_, i) => ({ state: 'transferring', received: polls * 100 + i, total: null })));
    }
    const handle = url.split('/').pop()!;
    assert.ok(!submitted.has(handle));
    submitted.add(handle);
    return new Response(null, { status: 201 });
  });
  let stop = startOfflineWorker(reader);
  t.after(() => stop());
  const checked = async (round: number) => assert.deepEqual((await batches())[0].chapters.map(c => c.received),
    books.map((_, i) => round * 100 + i));
  await t.waitFor(() => checked(1), { timeout: 5000 });
  stop();
  stop = startOfflineWorker(reader);
  await t.waitFor(() => checked(2), { timeout: 5000 });
  assert.equal(preflights, 1);
  assert.equal(polls, 2);
});

test('a partial status reply reconnects without resubmitting previously accepted handles', async t => {
  deviceDownloads(true);
  await queueOfflineChapters(reader, series, 'Series', Array.from({ length: 130 }, (_, i) => 'bounded-' + i));
  const [{ chapters }] = await batches();
  const handles = chapters.map(c => c.handle);
  const requests: string[][] = [];
  const channel = new BroadcastChannel('uchiyomi-offline-jobs');
  let reconnecting = false;
  channel.onmessage = ({ data }) => { if (data.detail?.state === 'reconnecting') reconnecting = true; };
  t.after(() => channel.close());
  t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    assert.equal(String(input), '/__uchiyomi/offline-transfer/status', 'no grants or re-submissions');
    const group = JSON.parse(String(init?.body)).handles as string[];
    requests.push(group);
    if (requests.length === 2) return Response.json([null]); // Two requested, only one returned.
    return Response.json(group.map(() => ({ state: 'transferring', received: 7, total: 100 })));
  });
  const stop = startOfflineWorker(reader);
  t.after(stop);
  await t.waitFor(() => assert.ok(reconnecting));
  assert.equal((await batches())[0].error, null);
  browser.dispatchEvent(new Event('online'));
  await t.waitFor(async () => assert.ok((await batches())[0].chapters.every(c => c.submitted && c.received === 7)), { timeout: 5000 });
  const pair = [handles.slice(0, 128), handles.slice(128)];
  assert.deepEqual(requests, [...pair, ...pair, ...pair], 'interrupted lookup, fresh lookup, first poll');
});

async function acceptedBatch(count: number, error: string | null = null) {
  deviceDownloads(true);
  await queueOfflineChapters(reader, series, 'Series', Array.from({ length: count }, (_, n) => 'accepted-' + count + '-' + n));
  const [row] = await batches();
  row.error = error;
  for (const chapter of row.chapters) {
    chapter.submitted = true;
    chapter.received = 7;
  }
  const db = await openDB('uchiyomi-offline-jobs');
  try { await db.put('jobs', row); } finally { db.close(); }
  return row;
}

test('an accepted batch survives a long local outage and recovers an earlier device error without resubmitting', async t => {
  const job = await acceptedBatch(1, 'device');
  const [{ bookId, handle }] = job.chapters;
  const file = await bundle(bookId);
  let now = 100, reconnects = 0, available = false, failures = 0;
  const writes: string[] = [];
  const channel = new BroadcastChannel('uchiyomi-offline-jobs');
  channel.onmessage = ({ data }) => { if (data.detail?.state === 'reconnecting') reconnects++; };
  t.after(() => channel.close());
  t.mock.method(performance, 'now', () => now);
  t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), 'http://localhost');
    if (url.pathname === '/api/downloads') return Response.json({});
    if (url.pathname.endsWith('/status')) {
      if (!available) throw new TypeError('Load failed');
      return Response.json([{ state: 'ready', received: file.length, total: file.length }]);
    }
    if (init?.method) writes.push(init.method + ' ' + url.pathname);
    if (!available) throw new TypeError('Load failed');
    if (url.pathname.endsWith('/data')) return new Response(Uint8Array.from(file.subarray(Number(url.searchParams.get('offset')))));
    return new Response(null, { status: 204 });
  });
  await retryOfflineJob(reader, job.id);
  const stop = startOfflineWorker(reader, result => { if (result.error) failures++; });
  t.after(stop);
  await t.waitFor(() => assert.ok(reconnects >= 1));
  now += 60_000;
  browser.dispatchEvent(new Event('online'));
  await t.waitFor(() => assert.ok(reconnects >= 2));
  const [waiting] = await batches();
  assert.equal(waiting.error, null);
  assert.deepEqual(waiting.chapters, job.chapters);
  assert.deepEqual(writes, []);
  available = true;
  document.dispatchEvent(new Event('visibilitychange'));
  await t.waitFor(async () => assert.equal((await batches()).length, 0), { timeout: 5000 });
  assert.equal(await (await getPageBlob(bookId, 1, reader))?.text(), 'page');
  assert.deepEqual(writes, ['DELETE /__uchiyomi/offline-transfer/' + handle]);
  assert.equal(failures, 0);
});

test('an interrupted import or release reuses the staged file and commits only once', async t => {
  const { chapters } = await acceptedBatch(2);
  const [first, second] = chapters;
  const file = await bundle(first.bookId);
  let reads = 0, deletes = 0, grants = 0;
  t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), 'http://localhost');
    if (url.pathname === '/api/downloads') return Response.json({});
    if (url.pathname.endsWith('/status')) {
      const ids: string[] = JSON.parse(String(init?.body)).handles;
      return Response.json(ids.map(id => id === second.handle ? { state: 'transferring', received: 9, total: null }
        : { state: 'ready', received: file.length, total: file.length }));
    }
    if (url.pathname.endsWith('/data')) {
      const offset = Number(url.searchParams.get('offset'));
      if (!offset && ++reads === 1) return new Response(null, { status: 503 });
      return new Response(Uint8Array.from(file.subarray(offset)));
    }
    if (init?.method === 'DELETE') return new Response(null, { status: ++deletes === 1 ? 503 : 204 });
    grants++;
    throw new Error('Unexpected request');
  });
  const stop = startOfflineWorker(reader);
  t.after(stop);
  await t.waitFor(async () => assert.equal((await batches())[0].chapters[1].received, 9));
  browser.dispatchEvent(new Event('online'));
  await t.waitFor(() => assert.equal(deletes, 1));
  const saved = await getOfflineChapter(first.bookId, reader);
  assert.ok(saved);
  browser.dispatchEvent(new Event('online'));
  await t.waitFor(async () => assert.equal((await batches())[0].chapters[0].saved, true));
  assert.deepEqual(await getOfflineChapter(first.bookId, reader), saved);
  assert.equal(reads, 2);
  assert.equal(deletes, 2);
  assert.equal(grants, 0);
});

test('unreadable status records cannot block later chapters in a 32-chapter batch', async t => {
  const { chapters } = await acceptedBatch(32);
  const last = chapters.at(-1)!, file = await bundle(last.bookId);
  const checked: string[] = [], writes: string[] = [];
  t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), 'http://localhost');
    if (url.pathname === '/api/downloads') return Response.json({});
    if (url.pathname.endsWith('/status')) return new Response(null, { status: 503 });
    const handle = url.pathname.split('/')[3];
    if (init?.method) {
      writes.push(init.method + ' ' + url.pathname);
      return new Response(null, { status: 204 });
    }
    if (url.pathname.endsWith('/data')) return new Response(Uint8Array.from(file.subarray(Number(url.searchParams.get('offset')))));
    checked.push(handle);
    if (handle === chapters[0].handle || handle === chapters[1].handle) return new Response(null, { status: 503 });
    if (handle === last.handle) return Response.json({ state: 'ready', received: file.length, total: file.length });
    return Response.json({ state: 'transferring', received: 13, total: null });
  });
  const stop = startOfflineWorker(reader);
  t.after(stop);
  await t.waitFor(() => assert.equal(checked.length, 2));
  browser.dispatchEvent(new Event('online'));
  await t.waitFor(async () => assert.equal((await batches())[0].chapters[17].received, 13));
  assert.equal(checked.length, 18, 'limit individual checks per pass');
  browser.dispatchEvent(new Event('online'));
  await t.waitFor(async () => assert.ok((await batches())[0].chapters.at(-1)?.saved), { timeout: 5000 });
  const [row] = await batches();
  assert.equal(row.error, null);
  assert.deepEqual(row.chapters.slice(0, 2), chapters.slice(0, 2));
  assert.equal(await (await getPageBlob(last.bookId, 1, reader))?.text(), 'page');
  assert.deepEqual(writes, ['DELETE /__uchiyomi/offline-transfer/' + last.handle]);
});

test('a rotating native poll keeps bytes from all chapters, including after relaunch', async t => {
  deviceDownloads(false);
  const books = Array.from({ length: 17 }, (_, n) => 'poll-' + n);
  const received: number[] = books.map((_, n) => n === 0 ? 1000 : 20);
  const handles = new Map<string, number>();
  const readings: { received: number; totalBytes: number | null; bytesPerSecond: number | null }[] = [];
  const channel = new BroadcastChannel('uchiyomi-offline-jobs');
  channel.onmessage = ({ data }) => {
    if (data.detail?.state === 'transferring') readings.push(data.detail);
  };
  t.after(() => channel.close());
  t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), 'http://localhost');
    if (url.pathname.startsWith('/api/books/')) return Response.json({ path: '/api/offline-transfer', grant: 'test'.repeat(16) });
    const handle = url.pathname.split('/')[3];
    if (init?.method === 'POST') {
      handles.set(handle, books.indexOf(JSON.parse(String(init.body)).bookId));
      return new Response(null, { status: 201 });
    }
    const index = handles.get(handle);
    if (index == null) return new Response(null, { status: 404 });
    return Response.json({ state: 'transferring', received: received[index], total: index === 16 ? null : 2000 });
  });
  await queueOfflineChapters(reader, series, 'Series', books);
  let stop = startOfflineWorker(reader);
  t.after(() => stop());
  await t.waitFor(() => assert.equal(readings[0]?.received, 1300));
  received[16] = 50;
  browser.dispatchEvent(new Event('online'));
  await t.waitFor(() => assert.equal(readings.at(-1)?.received, 1350));
  assert.equal(readings.at(-1)?.totalBytes, null, 'one unknown length makes the batch size unknown');
  assert.equal((await batches())[0].chapters.filter(c => c.saved).length, 0);
  stop();
  readings.length = 0;
  received[0] = 1060;
  stop = startOfflineWorker(reader);
  await t.waitFor(() => assert.equal(readings[0]?.received, 1410));
  assert.equal(readings[0].bytesPerSecond, null, 'bytes already downloaded in the background are not a speed sample');
});

test('a wrapper connected to a server without transfer tickets downloads in the foreground', async t => {
  deviceDownloads(false);
  const calls: string[] = [];
  t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL) => {
    const url = String(input); calls.push(url);
    if (url.startsWith('/__uchiyomi/offline-transfer/') || url === '/api/books/old-server/offline-transfer') {
      return new Response(null, { status: 404 });
    }
    if (url.endsWith('/download-manifest')) return manifest('old-server');
    if (url === '/api/downloads') return Response.json({});
    assert.equal(url, '/pages/old-server');
    return new Response('foreground');
  });
  await queueOfflineChapters(reader, series, 'Series', ['old-server']);
  const stop = startOfflineWorker(reader);
  t.after(stop);
  await t.waitFor(async () => assert.equal((await batches()).length, 0));
  assert.ok(calls.includes('/api/books/old-server/offline-transfer'));
  assert.equal(await (await getPageBlob('old-server', 1, reader))?.text(), 'foreground');
});

test('Retry remaining salvages a ready chapter marked as a generic transfer failure by an earlier reader', async t => {
  deviceDownloads(false);
  const book = 'prior-device-failure', file = await bundle(book);
  await queueOfflineChapters(reader, series, 'Series', [book]);
  const [job] = await batches();
  const db = await openDB('uchiyomi-offline-jobs');
  try {
    const row = await db.get('jobs', job.id);
    row.chapters[0].submitted = true;
    row.chapters[0].problem = 'transfer';
    row.error = 'network';
    await db.put('jobs', row);
  } finally { db.close(); }
  let releases = 0;
  t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), 'http://localhost');
    if (url.pathname === '/api/downloads') return Response.json({});
    assert.ok(url.pathname.startsWith('/__uchiyomi/offline-transfer/'), 'must use the existing file');
    if (init?.method === 'DELETE') {
      assert.ok(await getOfflineChapter(book, reader), 'release the good file only after import');
      releases++; return new Response(null, { status: 204 });
    }
    if (url.pathname.endsWith('/data')) return new Response(Uint8Array.from(file.subarray(Number(url.searchParams.get('offset')))));
    return Response.json({ state: 'ready', received: file.length, total: file.length });
  });
  const stop = startOfflineWorker(reader);
  t.after(stop);
  await retryOfflineJob(reader, job.id);
  await t.waitFor(async () => assert.equal((await batches()).length, 0));
  assert.equal(await (await getPageBlob(book, 1, reader))?.text(), 'page');
  assert.equal(releases, 1);
});

test('after a quota error a ready native file can be retried offline without issuing a new ticket', t => retryStaged(t, 'quota'));
test('retry removes a corrupt ready file and requests a fresh transfer before publishing the chapter', t => retryStaged(t, 'corrupt'));

for (const persistent of [false, true]) {
  test(persistent ? 'repeated local import failures keep the file for Retry remaining' :
    'a WebKit transaction interruption replays the staged chapter without another transfer', async t => {
    deviceDownloads(false);
    const book = 'webkit-import-' + persistent, file = await bundle(book);
    let accepted = false, grants = 0, releases = 0, failures = 0;
    let failing = true;
    const put = IDBObjectStore.prototype.put;
    t.mock.method(IDBObjectStore.prototype, 'put', function (this: IDBObjectStore, ...args: Parameters<typeof put>) {
      if (failing && this.name === 'pages' && String(args[1]).includes(':copy:')) {
        failures++;
        if (!persistent && failures === 2) failing = false;
        throw failures === 1 ? new DOMException('Attempt to delete range from database without an in-progress transaction', 'UnknownError')
          : new DOMException('AbortError', 'AbortError');
      }
      return put.apply(this, args);
    });
    t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input), 'http://localhost');
      if (url.pathname === '/api/downloads') return Response.json({});
      if (url.pathname.startsWith('/api/books/')) {
        grants++;
        return Response.json({ path: '/api/offline-transfer', grant: 'test'.repeat(16) });
      }
      if (init?.method === 'POST') {
        accepted = true; browserValue(navigator, 'onLine', false);
        return new Response(null, { status: 201 });
      }
      if (!accepted) return new Response(null, { status: 404 });
      if (init?.method === 'DELETE') {
        assert.ok(await getOfflineChapter(book, reader));
        releases++;
        return new Response(null, { status: 204 });
      }
      if (url.pathname.endsWith('/data')) return new Response(Uint8Array.from(file.subarray(Number(url.searchParams.get('offset')))));
      return Response.json({ state: 'ready', received: file.length, total: file.length });
    });
    await queueOfflineChapters(reader, series, 'Series', [book]);
    const stop = startOfflineWorker(reader);
    t.after(stop);
    if (persistent) {
      await t.waitFor(async () => assert.equal((await batches())[0]?.error, 'import'), { timeout: 12_000 });
      assert.equal(releases, 0);
      assert.equal(await getOfflineChapter(book, reader), undefined);
      failing = false;
      const [job] = await batches();
      await retryOfflineJob(reader, job.id);
    }
    await t.waitFor(async () => assert.equal((await batches()).length, 0), { timeout: 8_000 });
    assert.equal(await (await getPageBlob(book, 1, reader))?.text(), 'page');
    assert.equal(grants, 1);
    assert.equal(releases, 1);
    assert.equal(failures, persistent ? 4 : 2);
  });
}

async function bundle(book: string): Promise<Buffer> {
  const info = await manifest(book).json();
  const header = Buffer.from(JSON.stringify({ ...info, ownerId: reader }));
  const headerSize = Buffer.alloc(4), pageSize = Buffer.alloc(4);
  headerSize.writeUInt32BE(header.length); pageSize.writeUInt32BE(4);
  return Buffer.concat([Buffer.from('UYO1'), headerSize, header, pageSize, Buffer.from('page')]);
}

async function retryStaged(t: TestContext, failure: 'quota' | 'corrupt') {
  deviceDownloads(false);
  browserValue(navigator, 'onLine', true);
  const book = 'native-ready-' + failure;
  const file = await bundle(book);
  let handedOver = false, ready = false, grants = 0, outOfSpace = failure === 'quota';
  const releases: string[] = [];
  const put = IDBObjectStore.prototype.put;
  t.mock.method(IDBObjectStore.prototype, 'put', function (this: IDBObjectStore, ...args: Parameters<typeof put>) {
    if (outOfSpace && this.name === 'pages') throw new DOMException('Device full', 'QuotaExceededError');
    return put.apply(this, args);
  });
  t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), 'http://localhost');
    if (url.pathname === '/api/downloads') return Response.json({});
    if (url.pathname === '/api/books/' + book + '/offline-transfer') {
      assert.ok(navigator.onLine);
      assert.equal(handedOver, false, 'Release the previous native file before requesting its replacement');
      grants++;
      return Response.json({ path: '/api/offline-transfer', grant: 'test'.repeat(16) });
    }
    assert.ok(url.pathname.startsWith('/__uchiyomi/offline-transfer/'));
    if (init?.method === 'POST') { handedOver = true; return new Response(null, { status: 201 }); }
    if (init?.method === 'DELETE') {
      releases.push(await getOfflineChapter(book, reader) ? 'committed' : 'discarded');
      handedOver = false;
      return new Response(null, { status: 204 });
    }
    if (url.pathname.endsWith('/data')) {
      const offset = Number(url.searchParams.get('offset'));
      assert.ok(handedOver);
      const stagedFile = failure === 'corrupt' && grants === 1 ? file.subarray(0, -1) : file;
      return new Response(Uint8Array.from(stagedFile.subarray(offset, offset + 32)));
    }
    if (!handedOver) return new Response(null, { status: 404 });
    return Response.json({ state: ready ? 'ready' : 'transferring', received: ready ? file.length : 0, total: file.length });
  });
  await queueOfflineChapters(reader, series, 'Series', [book]);
  let stop = startOfflineWorker(reader);
  t.after(() => stop());
  await t.waitFor(async () => assert.equal((await batches())[0]?.chapters[0].submitted, true));
  stop();
  if (failure === 'quota') browserValue(navigator, 'onLine', false);
  ready = true;
  stop = startOfflineWorker(reader);
  await t.waitFor(async () => assert.equal((await batches())[0]?.error, failure === 'quota' ? 'storage' : 'transfer'));
  const [job] = await batches();
  if (failure === 'quota') assert.deepEqual(releases, [], 'Keep the good file when only device storage is full');
  assert.equal(await getOfflineChapter(book, reader), undefined);
  outOfSpace = false;
  await retryOfflineJob(reader, job.id);
  await t.waitFor(async () => assert.equal((await batches()).length, 0));
  assert.equal(grants, failure === 'quota' ? 1 : 2);
  assert.deepEqual(releases, failure === 'quota' ? ['committed'] : ['discarded', 'committed']);
  assert.equal(await (await getPageBlob(book, 1, reader))?.text(), 'page');
}

test('a batched status can import a later ready chapter and keep it while retrying the first', async t => {
  browserValue(navigator, 'onLine', true);
  deviceDownloads(true);
  const first = 'not-ready', second = 'already-ready';
  const files = new Map([[first, await bundle(first)], [second, await bundle(second)]]);
  const handles = new Map<string, string>(), grants: string[] = [];
  let firstState = 'transferring';
  t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), 'http://localhost');
    if (url.pathname === '/api/downloads') return Response.json({});
    if (url.pathname.startsWith('/api/books/')) {
      const book = url.pathname.split('/')[3];
      grants.push(book);
      return Response.json({ path: '/api/offline-transfer', grant: 'test'.repeat(16) });
    }
    const handle = url.pathname.split('/')[3];
    assert.ok(url.pathname.startsWith('/__uchiyomi/offline-transfer/'));
    if (handle === 'status') {
      const ids: string[] = JSON.parse(String(init?.body)).handles;
      return Response.json(ids.map(id => {
        const book = handles.get(id);
        if (!book) return null;
        const state = book === first ? firstState : 'ready';
        const total = files.get(book)!.length;
        return { state, received: state === 'ready' ? total : 0, total };
      }));
    }
    if (init?.method === 'POST') {
      const book = JSON.parse(String(init.body)).bookId;
      if (book === first && firstState === 'failed') firstState = 'ready';
      handles.set(handle, book);
      return new Response(null, { status: 201 });
    }
    if (init?.method === 'DELETE') {
      handles.delete(handle);
      return new Response(null, { status: 204 });
    }
    assert.ok(url.pathname.endsWith('/data'));
    const data = files.get(handles.get(handle)!)!;
    return new Response(Uint8Array.from(data.subarray(Number(url.searchParams.get('offset')))));
  });
  await queueOfflineChapters(reader, series, 'Series', [first, second]);
  const stop = startOfflineWorker(reader);
  t.after(stop);
  await t.waitFor(async () => assert.equal(await (await getPageBlob(second, 1, reader))?.text(), 'page'), { timeout: 5000 });
  assert.equal(await getOfflineChapter(first, reader), undefined);
  const completed = await getOfflineChapter(second, reader);
  firstState = 'failed';
  browser.dispatchEvent(new Event('online'));
  await t.waitFor(async () => assert.equal((await batches())[0]?.error, 'transfer'), { timeout: 5000 });
  const [job] = await batches();
  assert.equal(job.chapters.find(c => c.bookId === second)?.received, files.get(second)!.length,
    'saving the pages locally must not count the chapter package twice');
  await retryOfflineJob(reader, job.id);
  await t.waitFor(async () => assert.equal((await batches()).length, 0), { timeout: 5000 });
  assert.equal(grants.filter(book => book === second).length, 1);
  assert.equal(grants.filter(book => book === first).length, 2);
  assert.equal((await getOfflineChapter(second, reader))?.savedAt, completed?.savedAt);
  assert.equal(await (await getPageBlob(first, 1, reader))?.text(), 'page');
});

test('a suspended local gateway resumes the same native download without reporting a server outage', async t => {
  deviceDownloads(false);
  const book = 'resumed-local-gateway', file = await bundle(book);
  let grants = 0, submissions = 0, notifications = 0, interrupted = false;
  t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), 'http://localhost');
    if (url.pathname === '/api/downloads') return Response.json({});
    if (url.pathname.startsWith('/api/books/')) {
      grants++;
      return Response.json({ path: '/api/offline-transfer', grant: 'test'.repeat(16) });
    }
    if (init?.method === 'POST') { submissions++; return new Response(null, { status: 201 }); }
    if (init?.method === 'DELETE') return new Response(null, { status: 204 });
    if (!submissions) return new Response(null, { status: 404 });
    if (url.pathname.endsWith('/data')) {
      if (!interrupted) {
        interrupted = true;
        throw new TypeError('Load failed');
      }
      return new Response(Uint8Array.from(file.subarray(Number(url.searchParams.get('offset')))));
    }
    return Response.json({ state: 'ready', received: file.length, total: file.length });
  });
  await queueOfflineChapters(reader, series, 'Series', [book]);
  const stop = startOfflineWorker(reader, result => { if (result.error) notifications++; });
  t.after(stop);
  await t.waitFor(() => assert.ok(interrupted));
  browserValue(navigator, 'onLine', false); // The ready file is on the phone.
  document.dispatchEvent(new Event('visibilitychange'));
  await t.waitFor(async () => assert.equal((await batches()).length, 0), { timeout: 5000 });
  assert.equal(await (await getPageBlob(book, 1, reader))?.text(), 'page');
  assert.equal(grants, 1); assert.equal(submissions, 1); assert.equal(notifications, 0);
});

test('an older server without transfer tickets falls back to the normal page download', async t => {
  deviceDownloads(true);
  const book = 'no-ticket';
  let requests = 0;
  t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.endsWith('/status')) return Response.json([null]);
    if (url.endsWith('/offline-transfer')) { requests++; return new Response(null, { status: 405 }); }
    if (url.endsWith('/download-manifest')) return manifest(book);
    if (url === '/api/downloads') return Response.json({});
    assert.equal(url, '/pages/' + book);
    return new Response('page');
  });
  await queueOfflineChapters(reader, series, 'Series', [book]);
  t.after(startOfflineWorker(reader));
  await t.waitFor(async () => assert.deepEqual(await batches(), []));
  assert.equal(requests, 1);
  assert.equal(await (await getPageBlob(book, 1, reader))?.text(), 'page');
});

test('a missing book cannot switch a sibling with a lost handoff reply to foreground downloading', async t => {
  deviceDownloads(true);
  const book = 'accepted-sibling', file = await bundle(book);
  await queueOfflineChapters(reader, series, 'Series', ['gone', book]);
  const [{ chapters }] = await batches();
  const handle = chapters[1].handle;
  let submissions = 0, releases = 0, manifests = 0;
  t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), 'http://localhost');
    if (url.pathname === '/api/downloads') return Response.json({});
    if (url.pathname.endsWith('/download-manifest')) { manifests++; return new Response(null, { status: 404 }); }
    if (url.pathname.endsWith('/status')) {
      if (!submissions) return Response.json([null, null]);
      assert.deepEqual(JSON.parse(String(init?.body)).handles, [handle]);
      return Response.json([{ state: 'ready', received: file.length, total: file.length }]);
    }
    if (url.pathname === '/api/books/gone/offline-transfer') return new Response(null, { status: 404 });
    if (url.pathname.endsWith('/offline-transfer')) return Response.json({ path: '/api/offline-transfer', grant: 'test'.repeat(16) });
    assert.equal(url.pathname.split('/')[3], handle);
    if (init?.method === 'POST') { submissions++; throw new TypeError('Lost reply'); }
    if (init?.method === 'DELETE') { releases++; return new Response(null, { status: 204 }); }
    assert.ok(url.pathname.endsWith('/data'));
    return new Response(Uint8Array.from(file.subarray(Number(url.searchParams.get('offset')))));
  });
  t.after(startOfflineWorker(reader));
  await t.waitFor(async () => assert.equal(submissions, 1));
  browser.dispatchEvent(new Event('online'));
  await t.waitFor(async () => assert.equal((await batches())[0].error, 'transfer'));
  assert.equal(manifests, 0);
  assert.equal(releases, 1);
  assert.equal((await batches())[0].chapters[1].saved, true);
  assert.equal(await (await getPageBlob(book, 1, reader))?.text(), 'page');
});

test('a chapter already saved elsewhere releases its unacknowledged native transfer', async t => {
  deviceDownloads(true);
  const book = 'published-elsewhere';
  await queueOfflineChapters(reader, series, 'Series', [book]);
  const [{ chapters: [{ handle }] }] = await batches();
  const released: string[] = [];
  t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.endsWith('/download-manifest')) return manifest(book);
    if (url === '/api/downloads') return Response.json({});
    if (url.endsWith('/status')) return Response.json([{ state: 'ready', received: 8, total: 8 }]);
    if (init?.method === 'DELETE') { released.push(url); return new Response(null, { status: 204 }); }
    assert.equal(url, '/pages/' + book);
    return new Response('copy');
  });
  // The device accepted the handle before a restart. Smart offline won the race to publish it.
  await downloadChapter(book, undefined, reader);
  t.after(startOfflineWorker(reader));
  await t.waitFor(async () => assert.deepEqual(await batches(), []));
  assert.deepEqual(released, ['/__uchiyomi/offline-transfer/' + handle]);
  assert.equal(await (await getPageBlob(book, 1, reader))?.text(), 'copy');
});

test('a lost native submission reply can be recovered by its handle after the device downloader reconnects', { timeout: 8000 }, async t => {
  deviceDownloads(false);
  const book = 'lost-native-reply', file = await bundle(book);
  let now = 100, grants = 0, submissions = 0, available = false;
  let accepted: string | null = null;
  t.mock.method(performance, 'now', () => now);
  t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), 'http://localhost');
    if (url.pathname === '/api/downloads') return Response.json({});
    if (url.pathname.startsWith('/api/books/')) {
      grants++;
      return Response.json({ path: '/api/offline-transfer', grant: 'test'.repeat(16) });
    }
    const handle = url.pathname.split('/')[3];
    if (init?.method === 'POST') {
      submissions++; accepted = handle;
      throw new TypeError('Load failed');
    }
    if (!accepted) return new Response(null, { status: 404 });
    assert.equal(handle, accepted);
    if (!available) throw new TypeError('Load failed');
    if (init?.method === 'DELETE') return new Response(null, { status: 204 });
    if (url.pathname.endsWith('/data')) return new Response(Uint8Array.from(file.subarray(Number(url.searchParams.get('offset')))));
    return Response.json({ state: 'ready', received: file.length, total: file.length });
  });
  const channel = new BroadcastChannel('uchiyomi-offline-jobs');
  const reconnecting = Promise.withResolvers<void>();
  channel.onmessage = ({ data }) => { if (data.detail?.state === 'reconnecting') reconnecting.resolve(); };
  t.after(() => channel.close());
  await queueOfflineChapters(reader, series, 'Series', [book]);
  const stop = startOfflineWorker(reader);
  t.after(stop);
  await reconnecting.promise;
  now += 31_000;
  browser.dispatchEvent(new Event('online'));
  await t.waitFor(async () => assert.equal((await batches())[0]?.error, 'device'));
  const [row] = await batches();
  available = true;
  await retryOfflineJob(reader, row.id);
  await t.waitFor(async () => assert.equal((await batches()).length, 0));
  assert.equal(submissions, 1);
  assert.equal(grants, 1);
  assert.equal(await (await getPageBlob(book, 1, reader))?.text(), 'page');
});

for (const mode of ['individual', 'batched', 'fallback']) test(`native pause retains ready files until cancel (${mode} checks)`, async t => {
  const batched = mode !== 'individual';
  let fallbackChecks = 0, cancelChecks = 0;
  deviceDownloads(batched);
  const handles = new Map<string, string>();
  const released: string[] = [];
  let releaseBlocked = true;
  t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.startsWith('/api/books/')) return Response.json({ path: '/api/offline-transfer', grant: 'grant' });
    const id = url.split('/').pop()!;
    const status = (handle: string, pausing: boolean) => {
      if (!handles.has(handle)) return null;
      const ready = handles.get(handle) === 'retain' && pausing;
      return { state: ready ? 'ready' : 'transferring', received: 8, total: 10 };
    };
    if (id === 'status' && batched) {
      const group = JSON.parse(String(init?.body)).handles as string[];
      const control = (await batches())[0]?.control;
      if (control === 'cancelling') cancelChecks++;
      if (mode === 'fallback' && control) return new Response(null, { status: 503 });
      const pausing = control === 'pausing';
      assert.equal(group.length, 2);
      return Response.json(group.map(handle => status(handle, pausing)));
    }
    if (init?.method === 'POST') {
      handles.set(id, JSON.parse(String(init.body)).bookId);
      return new Response(null, { status: 201 });
    }
    if (!handles.has(id)) return new Response(null, { status: 404 });
    if (init?.method === 'DELETE') {
      if (releaseBlocked) throw new TypeError('Device temporarily unavailable');
      released.push(handles.get(id)!);
      handles.delete(id);
      return new Response(null, { status: 204 });
    }
    const control = (await batches())[0]?.control;
    if (control === 'cancelling') cancelChecks++;
    if (batched) fallbackChecks++;
    return Response.json(status(id, control === 'pausing'));
  });
  await queueOfflineChapters(reader, series, 'Series', ['retain', 'interrupt']);
  const [job] = await batches();
  let stop = startOfflineWorker(reader);
  t.after(() => stop());
  await t.waitFor(async () => assert.ok((await batches())[0]?.chapters.every(c => c.submitted)));
  await controlOfflineJob(reader, job.id, 'pause');
  await t.waitFor(async () => assert.equal((await batches())[0]?.control, 'pausing'));
  stop();
  releaseBlocked = false;
  stop = startOfflineWorker(reader);
  await t.waitFor(async () => assert.equal((await batches())[0]?.control, 'paused'));
  assert.deepEqual(released, ['interrupt']);
  assert.notEqual((await batches())[0].chapters[1].handle, job.chapters[1].handle);
  await controlOfflineJob(reader, job.id, 'cancel');
  await t.waitFor(async () => assert.equal((await batches()).length, 0));
  assert.deepEqual(released, ['interrupt', 'retain']);
  assert.equal(fallbackChecks > 0, mode === 'fallback');
  assert.equal(cancelChecks, 0, 'cancelling never depends on status checks');
});
