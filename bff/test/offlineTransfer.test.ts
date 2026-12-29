import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

process.env.DATABASE_URL ||= 'postgres://unused:unused@127.0.0.1:1/unused';
process.env.JWT_SECRET ||= 'test-offline-transfer-only';
const basic = (grant: string) => 'Basic ' + Buffer.from('offline:' + grant).toString('base64');
const manifest = { ownerId: 'owner', bookId: 'book', pages: [{ number: 1 }, { number: 2 }], pageCount: 2 };

test('a background grant expires and requires the offline download credential', async () => {
  const { issueTransferGrant, readTransferGrant } = await import('../src/lib/offlineTransfer');
  const claims = { ownerId: 'owner', sessionId: 'session', bookId: 'book' };
  const token = issueTransferGrant(claims, new Date(Date.now() + 60_000));
  assert.match(token, /^[A-Za-z0-9_-]{40,8192}$/, 'the native transfer bridge accepts an opaque base64url grant');
  assert.equal(readTransferGrant(basic(token))?.bookId, 'book');
  assert.equal(readTransferGrant(`Bearer ${token}`), null);
  assert.equal(readTransferGrant('Basic ' + Buffer.from('reader:' + token).toString('base64')), null);
  const expired = issueTransferGrant(claims, new Date(Date.now() - 1000));
  assert.equal(readTransferGrant(basic(expired)), null);
});

test('a missing ordinary page ends the transfer and a malformed chapter cannot start one', async () => {
  const { chapterBundle } = await import('../src/lib/offlineTransfer');
  const called: number[] = [];
  const { contentLength, frames: bundle } = chapterBundle(manifest, async page => {
    called.push(page.number);
    if (page.number === 2) throw new Error('page unavailable');
    return Buffer.from('page one');
  });
  assert.equal(contentLength, undefined, 'unmeasured sources stream without a guessed size');
  const frames: Buffer[] = [];
  await assert.rejects(async () => { for await (const frame of bundle) frames.push(frame); }, /page unavailable/);
  assert.deepEqual(called, [1, 2]);
  assert.equal(frames.length, 5);
  assert.throws(() => chapterBundle({ ...manifest, pages: [], pageCount: 0 }, async () => Buffer.alloc(1)), /invalid_chapter_pages/);
});

test('a sized chapter checks the directory before streaming and each image before framing it', async () => {
  const { chapterBundle } = await import('../src/lib/offlineTransfer');
  const read = async () => Buffer.from('abc');
  for (const sizes of [[3], [0, 3], [3, -1], [3, 1.5], [3, 64 * 1024 * 1024 + 1]]) {
    assert.throws(() => chapterBundle(manifest, read, sizes), /invalid_chapter_pages/);
  }
  const pages = Array.from({ length: 32 }, (_, i) => ({ number: i + 1 }));
  assert.throws(() => chapterBundle({ ...manifest, pages, pageCount: pages.length }, read,
    pages.map(() => 64 * 1024 * 1024)), /invalid_chapter_size/, 'the 2 GiB cap includes framing');
  const { frames } = chapterBundle(manifest, read, [3, 2]);
  const seen: Buffer[] = [];
  await assert.rejects(async () => { for await (const frame of frames) seen.push(frame); }, /invalid_chapter_size/);
  assert.equal(seen.length, 5, 'the bad frame was never sent');
});

// Real CBZ and streaming code, with only the visible-book lookup stubbed.
async function transferFixture(t: TestContext) {
  const { offlinePageReader } = await import('../src/routes/images');
  const { chapterStream } = await import('../src/lib/offlineTransfer');
  const { pool } = await import('../src/lib/db');
  const { SYSTEM_CTX } = await import('../src/lib/visibility');
  const { pageFileVersion } = await import('../src/lib/pageCleanupFiles');
  const root = await mkdtemp(join(tmpdir(), 'uchiyomi-transfer-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const file = 'Chapter.cbz';
  const archive = new (require('adm-zip'))();
  archive.addFile('Chapter/10.png', Buffer.from('last'));
  archive.addFile('Chapter/2.jpg', Buffer.from('first'));
  archive.addFile('ComicInfo.xml', Buffer.from('<ComicInfo/>'));
  await writeFile(join(root, file), archive.toBuffer());
  const contentVersion = await pageFileVersion(join(root, file));
  const pages = manifest.pages.map(page => ({ ...page, contentVersion }));
  let visible = true;
  const lookup = t.mock.method(pool, 'query', async () => ({ rows: visible ? [{ root, file }] : [] }));
  const proto = require('node-stream-zip').async.prototype;
  const listing = t.mock.method(proto, 'entries');
  const close = t.mock.method(proto, 'close');
  const reader = offlinePageReader(SYSTEM_CTX, 'b_book');
  const details = { ...manifest, title: '章 🌊', bookId: 'b_book', pages };
  const open = () => chapterStream(details, reader);
  return { open, details, reader, listing, close, lookup, hide: () => { visible = false; }, path: join(root, file) };
}

test('offline CBZ streams one page at a time in reader order and lists the archive once', async t => {
  const { open, details, reader, listing, lookup, close } = await transferFixture(t);
  const read = t.mock.method(reader, 'read');
  const { stream, contentLength } = await open();
  assert.equal(read.mock.callCount(), 0, 'calculating the size does not inflate any image');
  const header = Buffer.from(JSON.stringify(details));
  assert.equal(contentLength, 8 + header.length + 4 + 5 + 4 + 4);
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(chunk);
  const body = Buffer.concat(chunks);
  assert.equal(body.length, contentLength);
  assert.deepEqual(body.subarray(8, 8 + header.length), header);
  assert.deepEqual(body.subarray(8 + header.length), Buffer.from('\0\0\0\x05first\0\0\0\x04last'));
  assert.equal(lookup.mock.callCount(), 3, 'visibility checked for metadata and again on each page');
  assert.equal(listing.mock.callCount(), 1);
  assert.equal(close.mock.callCount(), 1);
});

test('disconnecting before the first frame closes the open CBZ without reading an image', async t => {
  const { open, close, reader } = await transferFixture(t);
  const read = t.mock.method(reader, 'read');
  const { stream } = await open();
  const closed = once(stream, 'close');
  stream.destroy();
  await closed;
  assert.equal(read.mock.callCount(), 0);
  assert.equal(close.mock.callCount(), 1);
});

test('stopping after the first image releases the archive without reading the next image', async t => {
  const { open, close, reader } = await transferFixture(t);
  const read = t.mock.method(reader, 'read');
  const { stream } = await open();
  const closed = once(stream, 'close');
  stream.on('data', chunk => {
    if (chunk.toString() === 'first') stream.destroy();
  });
  await closed;
  assert.equal(read.mock.callCount(), 1);
  assert.equal(close.mock.callCount(), 1);
});

test('a page count mismatch closes the CBZ before a length is advertised', async t => {
  const { open, close, details } = await transferFixture(t);
  details.pages.pop();
  details.pageCount--;
  await assert.rejects(open, /invalid_chapter_pages/);
  assert.equal(close.mock.callCount(), 1);
});

for (const change of ['hidden', 'replaced']) {
  test(`a chapter ${change} mid-transfer closes its CBZ and refuses the next page`, async t => {
    const { open, reader, close, hide, path } = await transferFixture(t);
    const read = reader.read;
    t.mock.method(reader, 'read', async (page: { number: number }) => {
      const bytes = await read(page);
      if (change === 'hidden') hide();
      else await writeFile(path, 'replacement');
      return bytes;
    });
    const { stream } = await open();
    await assert.rejects(async () => {
      for await (const _ of stream) { /* consume until the next page fails */ }
    }, change === 'hidden' ? /chapter unavailable/ : /page_version_changed/);
    assert.equal(close.mock.callCount(), 1);
  });
}
