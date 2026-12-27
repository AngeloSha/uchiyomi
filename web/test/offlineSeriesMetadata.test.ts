import 'fake-indexeddb/auto';
import test, { after, before, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { openDB, type IDBPDatabase } from 'idb';
import { setCurrentUser } from '../lib/api';
import { deviceSeries } from '../lib/deviceLibrary';
import { downloadChapter, getOfflineChapter, listDownloads, noteOfflineProgress, type OfflineChapter } from '../lib/downloads';
import { refreshOfflineSeriesMetadata } from '../lib/offlineSeriesMetadata';

const owner = 'reader';
const metadata = { author: 'Author', status: 'ONGOING', genres: ['Action'], adult: true, adultConfigured: true, adultHiding: true };
let db: IDBPDatabase;
before(async () => {
  setCurrentUser(owner);
  await getOfflineChapter('bootstrap', owner);
  db = await openDB('yomi-offline');
});
beforeEach(async () => {
  setCurrentUser(owner);
  await db.clear('chapters');
});
after(() => db.close());

function chapter(seriesId: string, id = seriesId, userId = owner): OfflineChapter {
  return { seriesId, seriesTitle: seriesId, bookId: id, key: userId + ':' + id, userId, number: '1', title: id,
    pages: [{ number: 1, width: 30, height: 40 }], pageCount: 1, totalBytes: 10, savedAt: 1 };
}
const refresh = (items: OfflineChapter[], controller = new AbortController(), userId = owner) =>
  refreshOfflineSeriesMetadata(items, userId, controller.signal);

test('the download stores the server classification and chapter annotations without another metadata request', async t => {
  const manifest = { bookId: 'extra', title: 'Bonus', seriesId: 'new', seriesTitle: 'Title', number: 'Extra',
    seriesMetadata: metadata, numberSort: 2.5, chapterTitle: 'Extra title', scanlator: 'Group', releaseDate: '2026-01-02',
    pages: [{ number: 1, url: '/image' }], pageCount: 1 };
  t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL) => {
    if (input === '/image') return new Response(new Uint8Array([1]));
    if (input === '/api/books/extra/download-manifest') return Response.json(manifest);
    assert.equal(input, '/api/downloads');
    return Response.json({});
  });
  await downloadChapter('extra', undefined, owner);
  const copy = (await getOfflineChapter('extra', owner))!;
  assert.deepEqual(copy.seriesMetadata, metadata);
  assert.equal(copy.numberSort, 2.5);
  assert.equal(copy.scanlator, 'Group');
  assert.equal(copy.chapterTitle, 'Extra title');
  assert.equal(copy.releaseDate, '2026-01-02');
  const older = { ...copy, savedAt: 1, seriesMetadata: { adult: false } };
  const unclassified = { ...copy, savedAt: copy.savedAt + 1, seriesMetadata: { author: 'Other' } };
  assert.deepEqual(deviceSeries([older, unclassified, copy], owner, true)[0].metadata, metadata);
});

test('one bounded lookup per series populates every saved chapter but ignores other accounts and omitted titles', async t => {
  const chapters = Array.from({ length: 101 }, (_, i) => chapter('series-' + i));
  const extra = chapter('series-0', 'extra');
  const foreign = chapter('foreign', 'extra', 'other');
  const owned = [...chapters, extra];
  await Promise.all([...owned, foreign].map(c => db.put('chapters', c)));
  const calls: string[][] = [];
  t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    assert.equal(input, '/api/downloads/series-metadata');
    assert.equal(init?.method, 'POST');
    const { seriesIds } = JSON.parse(String(init?.body)) as { seriesIds: string[] };
    calls.push(seriesIds);
    return Response.json({ series: seriesIds.filter(id => id !== 'series-100').reverse().map(seriesId => ({ seriesId, ...metadata })) });
  });
  assert.equal(await refresh([...owned, foreign]), true);
  assert.deepEqual(calls.map(ids => ids.length), [100, 1]);
  assert.deepEqual(calls.flat(), chapters.map(c => c.seriesId));
  const now = await listDownloads(owner);
  assert.equal(now.filter(c => c.seriesMetadata?.adult).length, 101);
  assert.deepEqual((await getOfflineChapter('extra', owner))?.seriesMetadata, metadata);
  assert.equal((await getOfflineChapter('series-100', owner))?.seriesMetadata, undefined);
  assert.equal((await db.get('chapters', foreign.key)).seriesMetadata, undefined);
  assert.equal(await refresh(now), false);
  assert.equal(calls.length, 2);
});

test('offline reads use cached flags without fetching, and two connected visits share one policy update', async t => {
  const saved = { ...chapter('policy'), seriesMetadata: metadata };
  await db.put('chapters', saved);
  const updated = { ...metadata, adult: false };
  const request = t.mock.method(globalThis, 'fetch', async () =>
    Response.json({ series: [{ seriesId: saved.seriesId, ...updated }] }));
  const original = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { onLine: false } });
  try {
    assert.equal(await refresh([saved]), false);
    assert.equal(request.mock.callCount(), 0);
    assert.equal(deviceSeries(await listDownloads(owner), owner, false)[0].metadata?.adult, true);
  } finally {
    if (original) Object.defineProperty(globalThis, 'navigator', original);
    else Reflect.deleteProperty(globalThis, 'navigator');
  }

  assert.deepEqual(await Promise.all([refresh([saved]), refresh([saved])]), [true, false]);
  assert.equal(request.mock.callCount(), 1);
  assert.deepEqual((await getOfflineChapter(saved.bookId, owner))?.seriesMetadata, updated);
});

test('a delayed reply cannot revive deleted chapters, replace a newer download or undo a page turn', async t => {
  const chapters = ['kept', 'removed', 'replaced', 'edited'].map(id => chapter('race', id));
  const [, removed, replaced, edited] = chapters;
  for (const c of chapters) await db.put('chapters', c);
  t.mock.method(globalThis, 'fetch', async () => {
    await db.delete('chapters', removed.key);
    await db.put('chapters', { ...replaced, savedAt: 3 });
    await db.put('chapters', { ...edited, seriesMetadata: { adult: false } });
    await noteOfflineProgress('kept', 1, true, owner);
    return Response.json({ series: [{ seriesId: 'race', ...metadata }] });
  });
  assert.equal(await refresh(chapters), true);
  const kept = await getOfflineChapter('kept', owner);
  assert.equal(kept?.seriesMetadata?.adult, true);
  assert.equal(kept?.lastCompleted, true);
  assert.equal(await getOfflineChapter('removed', owner), undefined);
  assert.equal((await getOfflineChapter('replaced', owner))?.seriesMetadata, undefined);
  assert.deepEqual((await getOfflineChapter('edited', owner))?.seriesMetadata, { adult: false });
});

test('aborting, losing the connection or switching accounts leaves old copies intact and retryable', async t => {
  const copy = chapter('cancel');
  await db.put('chapters', copy);
  const controller = new AbortController();
  let attempts = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    switch (++attempts) {
      case 1: controller.abort(); break;
      case 2: throw Error('disconnected');
      case 3: setCurrentUser('other'); break;
    }
    return Response.json({ series: [{ seriesId: copy.seriesId, ...metadata }] });
  });
  assert.equal(await refresh([copy], controller), false);
  assert.equal(await refresh([copy]), false);
  assert.equal(await refresh([copy]), false);
  assert.equal((await db.get('chapters', copy.key)).seriesMetadata, undefined);
  assert.equal(await refresh([copy]), false);
  assert.equal(attempts, 3);
  setCurrentUser(owner);
  assert.equal(await refresh([copy]), true);
  assert.deepEqual((await getOfflineChapter(copy.bookId, owner))?.seriesMetadata, metadata);
});
