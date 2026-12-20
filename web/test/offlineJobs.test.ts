import 'fake-indexeddb/auto';
import test, { after, beforeEach, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { openDB } from 'idb';
import { setCurrentUser } from '../lib/api';
import { downloadChapter, downloadedSeriesIds, getOfflineChapter, getPageBlob } from '../lib/downloads';
import { controlOfflineJob, queueOfflineChapters, startOfflineWorker, retryOfflineJob, dismissOfflineJob } from '../lib/offlineJobs';
import { batchBytes, DownloadRates } from '../lib/offlineDownloadProgress';
import { runSmartOffline } from '../lib/offlineSync';

const reader = 'reader', series = 'series';
const browser = new EventTarget();
const restore: (() => void)[] = [];
function browserValue(object: object, key: string, value: unknown) {
  const prior = Object.getOwnPropertyDescriptor(object, key);
  Object.defineProperty(object, key, { value, configurable: true });
  restore.push(() => { if (prior) Object.defineProperty(object, key, prior); else Reflect.deleteProperty(object, key); });
}
browserValue(globalThis, 'window', browser);
browserValue(globalThis, 'document', Object.assign(new EventTarget(), { cookie: '' }));
browserValue(globalThis, 'localStorage', { getItem: () => 'test-device' });
browserValue(navigator, 'onLine', true);
after(() => { for (const reset of restore) reset(); });

interface QueuedBatch {
  control?: string;
  id: string; ownerId: string; error: string | null;
  chapters: { bookId: string; saved: boolean; received?: number }[];
}

async function batches(): Promise<QueuedBatch[]> {
  const db = await openDB('uchiyomi-offline-jobs');
  try { return await db.getAll('jobs'); } finally { db.close(); }
}

beforeEach(async () => {
  setCurrentUser(reader);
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
