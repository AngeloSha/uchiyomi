import 'fake-indexeddb/auto';
import test from 'node:test';
import assert from 'node:assert/strict';
import { openDB } from 'idb';
import { setCurrentUser } from '../lib/api';
import { downloadChapter, getOfflineChapter, getPageBlob } from '../lib/downloads';
import { DeviceDownloaderUnavailable, inspectTransfer, openChapterBundle, stagedChapter } from '../lib/offlineTransfer';

const owner = 'reader', book = 'chapter', series = 'series';

function manifest() {
  return { ownerId: owner, bookId: book, seriesId: series, seriesTitle: 'A series', title: 'Chapter 1', number: '1',
    numberSort: 1.5, chapterTitle: 'Homecoming', scanlator: 'Example', releaseDate: '2026-12-01',
    seriesMetadata: { author: 'Author', adult: true, adultConfigured: true, adultHiding: true },
    readingDirection: 'RIGHT_TO_LEFT', pageCount: 2, totalBytes: 11,
    pages: [{ number: 1, width: 400, height: 600, contentVersion: 'first' }, { number: 2, width: 400, height: 600, junk: true }] };
}

function size(n: number) {
  const prefix = Buffer.alloc(4);
  prefix.writeUInt32BE(n);
  return prefix;
}

function header(info: object) {
  const json = Buffer.from(JSON.stringify(info));
  return Buffer.concat([Buffer.from('UYO1'), size(json.length), json]);
}

const chapter = () => Buffer.concat([header(manifest()), size(5), Buffer.from('first'), size(6), Buffer.from('second')]);
function readChunks(data: Buffer, limit: number) {
  return async (offset: number) => Uint8Array.from(data.subarray(offset, offset + limit)).buffer;
}

test('a local timeout, unreadable status or busy gateway is not a missing transfer', async t => {
  setCurrentUser(owner);
  let reply: Response | undefined;
  t.mock.method(AbortSignal, 'timeout', () => AbortSignal.abort(new DOMException('Timeout', 'TimeoutError')));
  t.mock.method(globalThis, 'fetch', async (_input: RequestInfo | URL, init?: RequestInit) => {
    if (reply) return reply;
    init?.signal?.throwIfAborted();
    throw new Error('Missing local timeout');
  });
  const inspect = () => inspectTransfer(owner, 'existing-handle');
  await assert.rejects(inspect, DeviceDownloaderUnavailable);
  for (reply of [new Response(null, { status: 503 }), Response.json(null), Response.json({ state: 'ready', received: -1, total: null })]) {
    await assert.rejects(inspect, DeviceDownloaderUnavailable);
  }
  reply = new Response(null, { status: 403 });
  await assert.rejects(inspect, /rejected/);
  reply = new Response(null, { status: 404 });
  assert.equal(await inspect(), null);
});

test('reads only the manifest initially and handles frames split across short chunk reads', async () => {
  const info = manifest(), data = chapter();
  const offsets: number[] = [];
  const source = await openChapterBundle(owner, book, series, async offset => {
    offsets.push(offset);
    return readChunks(data, 3)(offset);
  });
  assert.deepEqual(source.manifest, info);
  assert.ok(offsets.at(-1)! < header(info).length, 'Opening a chapter should not read its page bodies');
  assert.equal(await (await source.readPage()).text(), 'first');
  assert.equal(await (await source.readPage()).text(), 'second');
  assert.equal(offsets.at(-1), data.length, 'Checks the end of the last frame');
  await assert.rejects(() => source.readPage());
});

test('rejects invalid headers and refuses excessive lengths before reading a page body', async () => {
  const open = (data: Buffer) => openChapterBundle(owner, book, series, readChunks(data, 7));
  const info = manifest();
  for (const bad of [Buffer.from('UYO2'), Buffer.from('UYO'), Buffer.concat([Buffer.from('UYO1'), size(4 * 1024 ** 2 + 1)]),
    ...[{ ownerId: 'other' }, { bookId: 'other' }, { seriesId: 'other' }, { pageCount: 3 },
      { pages: [...info.pages].reverse() }, { pages: [{ number: 0 }, { number: 2 }] },
      { pages: [info.pages[0], info.pages[0]] }, { pageCount: 2001, pages: Array.from({ length: 2001 }, (_, number) => ({ number })) }]
      .map(change => header({ ...info, ...change }))]) {
    await assert.rejects(() => open(bad));
  }
  await assert.rejects(() => openChapterBundle(owner, book, series, async () => new ArrayBuffer(1024 ** 2 + 1)));
  for (const badLength of [0, 64 * 1024 ** 2 + 1]) {
    const source = await open(Buffer.concat([header(info), size(badLength)]));
    await assert.rejects(() => source.readPage(), /length/i);
  }
});

test('imports a staged chapter offline and keeps its complete copy after truncated or trailing data', async t => {
  setCurrentUser(owner);
  const oldOnline = Object.getOwnPropertyDescriptor(navigator, 'onLine');
  Object.defineProperty(navigator, 'onLine', { value: false, configurable: true });
  t.after(() => { if (oldOnline) Object.defineProperty(navigator, 'onLine', oldOnline); else Reflect.deleteProperty(navigator, 'onLine'); });
  let file = chapter();
  const paths: string[] = [];
  t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = String(input); paths.push(path);
    assert.equal(new Headers(init?.headers).get('X-Uchiyomi-Owner'), owner);
    assert.match(path, /^\/__uchiyomi\/offline-transfer\/test-handle\/data\?offset=\d+$/);
    const offset = Number(path.split('=')[1]);
    return new Response(await readChunks(file, 19)(offset));
  });
  const ingest = async () => {
    const staged = await stagedChapter(owner, book, series, 'test-handle');
    return downloadChapter(book, undefined, owner, { source: staged });
  };
  const saved = await ingest();
  assert.deepEqual(saved.seriesMetadata, manifest().seriesMetadata);
  assert.equal(saved.numberSort, 1.5);
  assert.equal(saved.chapterTitle, 'Homecoming');
  assert.equal(saved.scanlator, 'Example');
  assert.equal(saved.releaseDate, '2026-12-01');
  assert.ok(paths.length > 1);
  assert.equal(saved.pages[0].contentVersion, 'first');
  assert.equal(saved.pages[1].junk, true);
  assert.equal(await (await getPageBlob(book, 2, owner))?.text(), 'second');

  for (const invalid of [chapter().subarray(0, -2), Buffer.concat([chapter(), Buffer.from('extra')])]) {
    file = invalid;
    await assert.rejects(ingest);
    assert.deepEqual(await getOfflineChapter(book, owner), saved);
    assert.equal(await (await getPageBlob(book, 1, owner))?.text(), 'first');
    const db = await openDB('yomi-offline');
    try {
      assert.deepEqual(await db.getAllKeys('pages'), [1, 2].map(n => `${owner}:${book}:copy:${saved.pageSet}:${n}`));
    } finally { db.close(); }
  }
  assert.ok(paths.every(path => path.startsWith('/__uchiyomi/')), 'No network-dependent API, manifest or page request');
  setCurrentUser('another-reader');
  assert.equal(await getOfflineChapter(book), undefined);
});

test('switching readers while the last native chunk arrives discards the previous reader’s pending pages', async t => {
  const privateBook = 'account-switch';
  const info = { ...manifest(), bookId: privateBook };
  const firstChunk = Buffer.concat([header(info), size(5), Buffer.from('first'), size(6)]);
  const last = Promise.withResolvers<Response>();
  const lastRequested = Promise.withResolvers<void>();
  setCurrentUser(owner);
  t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL) => {
    const offset = Number(String(input).split('=')[1]);
    if (offset === 0) return new Response(Uint8Array.from(firstChunk));
    assert.equal(offset, firstChunk.length);
    lastRequested.resolve();
    return last.promise;
  });
  const source = await stagedChapter(owner, privateBook, series, 'test-handle');
  const rejected = assert.rejects(() => downloadChapter(privateBook, undefined, owner, { source }), /account.changed/i);
  await lastRequested.promise;
  setCurrentUser('another-reader');
  last.resolve(new Response('second'));
  await rejected;
  const db = await openDB('yomi-offline');
  try {
    assert.ok((await db.getAllKeys('pages')).every(key => !String(key).includes(privateBook)));
    assert.ok((await db.getAllKeys('chapters')).every(key => !String(key).includes(privateBook)));
  } finally { db.close(); }
  assert.equal(await getPageBlob(privateBook, 1), undefined);
});

test('images imported from a staged bundle keep their bytes and MIME types in the reader store', async () => {
  const images: [string, Buffer][] = [
    ['image/png', Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64')],
    ['image/gif', Buffer.from('R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==', 'base64')],
    ['image/webp', Buffer.from('52494646240000005745425056503820', 'hex')],
    ['image/jpeg', Buffer.from('ffd8ffe000104a4649460001010000010001', 'hex')],
    ['image/avif', Buffer.from('0000002066747970617669660000000061766966', 'hex')],
  ];
  const imageBook = 'mime-types';
  const info = { ...manifest(), bookId: imageBook, pageCount: images.length,
    totalBytes: images.reduce((sum, [, image]) => sum + image.length, 0),
    pages: images.map(([, image], i) => ({ number: i + 1, width: 1, height: 1, bytes: image.length })) };
  const framed = Buffer.concat([header(info), ...images.flatMap(([, image]) => [size(image.length), image])]);
  setCurrentUser(owner);
  const source = await openChapterBundle(owner, imageBook, series, readChunks(framed, 5));
  await downloadChapter(imageBook, undefined, owner, { source });
  for (const [i, [mime, expected]] of images.entries()) {
    const blob = await getPageBlob(imageBook, i + 1, owner);
    assert.ok(blob);
    assert.equal(blob.type, mime);
    assert.deepEqual(Buffer.from(await blob.arrayBuffer()), expected);
  }
});
