import { Readable } from 'node:stream';
import { open, seal } from './secretbox';
import { MAX_ARCHIVE_ENTRIES, MAX_META_BYTES, MAX_PAGE_BYTES } from './archiveCaps';

const DAY = 24 * 60 * 60 * 1000;
const MAX_BUNDLE_BYTES = 2 ** 31;
interface Grant { ownerId: string; sessionId: string; bookId: string }

// Opaque, scoped to one chapter and independently keyed from session JWTs. Safe to retry
// the same read while the session and grant are live, including after a server restart.
export function issueTransferGrant(grant: Grant, sessionExpiry: Date): string {
  const expires = Math.min(Date.now() + DAY, sessionExpiry.getTime());
  const sealed = Buffer.from(seal(JSON.stringify({ ...grant, expires }), 'offline')).toString('base64url');
  if (sealed.length > 8192) throw Object.assign(new Error('chapter_id_too_long'), { statusCode: 422 });
  return sealed;
}

export function readTransferGrant(authorization?: string): Grant | null {
  const basic = /^Basic ([A-Za-z0-9+/=]{1,11000})$/i.exec(authorization ?? '');
  if (!basic) return null;
  const credentials = Buffer.from(basic[1], 'base64').toString('utf8');
  const match = /^offline:([\w-]{40,8192})$/.exec(credentials);
  if (!match) return null;
  const envelope = Buffer.from(match[1], 'base64url').toString('utf8');
  // Require the complete nonce and authentication tag before opening an untrusted grant.
  if (!/^v1:[\w-]{16}:[\w-]{22}:[\w-]+$/.test(envelope)) return null;
  const plaintext = open(envelope, 'offline');
  if (!plaintext) return null;
  const grant = JSON.parse(plaintext) as Grant & { expires: number };
  return grant.expires > Date.now() ? grant : null;
}

export interface BundlePage { number: number; contentVersion?: string }
interface BundleManifest { pages: BundlePage[]; pageCount: number; ownerId: string; bookId: string }

function lengthFrame(length: number): Buffer {
  const frame = Buffer.alloc(4);
  frame.writeUInt32BE(length);
  return frame;
}

export function chapterBundle(
  manifest: BundleManifest,
  readPage: (page: BundlePage) => Promise<Buffer>,
  sizes?: number[],
) {
  const pages = manifest.pages;
  if (!pages.length || pages.length !== manifest.pageCount || pages.length > MAX_ARCHIVE_ENTRIES ||
      pages.some((page, index) => page.number !== index + 1))
    throw Object.assign(new Error('invalid_chapter_pages'), { statusCode: 422 });
  const json = Buffer.from(JSON.stringify(manifest), 'utf8');
  if (json.length > MAX_META_BYTES) throw Object.assign(new Error('manifest_too_large'), { statusCode: 413 });

  // UYO1 + the framed UTF-8 manifest + one length frame per original image.
  // Leave the response unsized if this reader cannot know its output in advance.
  let contentLength: number | undefined;
  if (sizes) {
    if (sizes.length !== pages.length || sizes.some(n => !Number.isSafeInteger(n) || n <= 0 || n > MAX_PAGE_BYTES))
      throw Object.assign(new Error('invalid_chapter_pages'), { statusCode: 422 });
    contentLength = sizes.reduce((sum, n) => sum + 4 + n, 8 + json.length);
    if (contentLength > MAX_BUNDLE_BYTES) throw Object.assign(new Error('invalid_chapter_size'), { statusCode: 413 });
  }

  // Produce one complete page at a time under downstream backpressure. A read or version error
  // terminates the stream. Consumers accept it only after every declared frame and EOF.
  async function* frames() {
    yield Buffer.from('UYO1');
    yield lengthFrame(json.length);
    yield json;
    let size = 8 + json.length;
    for (const page of pages) {
      const bytes = await readPage(page);
      size += 4 + bytes.length;
      if (!bytes.length || bytes.length > MAX_PAGE_BYTES || size > MAX_BUNDLE_BYTES ||
          (sizes && bytes.length !== sizes[page.number - 1]))
        throw new Error('invalid_chapter_size');
      yield lengthFrame(bytes.length);
      yield bytes;
    }
  }
  return { contentLength, frames: frames() };
}

export async function chapterStream(manifest: BundleManifest, reader: {
  pageSizes(first: BundlePage): Promise<number[] | undefined>;
  read(page: BundlePage): Promise<Buffer>;
  close(): Promise<void>;
}) {
  try {
    const sizes = manifest.pages.length ? await reader.pageSizes(manifest.pages[0]) : undefined;
    const { contentLength, frames } = chapterBundle(manifest, reader.read, sizes);
    const stream = Readable.from(frames, { objectMode: false });
    // The directory can already be open if the client disconnects before the first read.
    stream.once('close', () => { void reader.close().catch(() => {}); });
    return { contentLength, stream };
  } catch (error) {
    await reader.close();
    throw error;
  }
}
