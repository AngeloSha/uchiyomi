import { api, getCurrentUser } from './api';
import type { DownloadManifest } from './types';
import { deviceId } from './device';
import { nativeTransfers } from './native';

export type TransferStatus = { state: 'queued' | 'transferring' | 'ready' | 'failed'; received: number; total: number | null };

// WebKit can lose a loopback connection during suspension, including halfway through
// reading its body. The iOS transfer and staged file outlive that connection.
export class DeviceDownloaderUnavailable extends Error {}
export class InvalidChapterBundle extends Error {}

async function deviceIO<T>(operation: Promise<T>): Promise<T> {
  try { return await operation; }
  catch (error) {
    if (error instanceof TypeError || error instanceof SyntaxError ||
      (error instanceof DOMException && (error.name === 'AbortError' || error.name === 'TimeoutError')))
      throw new DeviceDownloaderUnavailable('Lost connection to the on-device downloader', { cause: error });
    throw error;
  }
}

/** The gateway authenticates these local requests with its own cookie. */
async function localTransfer(owner: string, id: string, suffix = '', init?: RequestInit) {
  if (getCurrentUser() !== owner) throw new Error('Offline download account changed');
  const response = await deviceIO(fetch('/__uchiyomi/offline-transfer/' + encodeURIComponent(id) + suffix, {
    // A stalled loopback read must not hold the queue lock indefinitely. This
    // deadline includes the body and never cancels the native chapter download.
    ...init, signal: AbortSignal.timeout(10_000), credentials: 'same-origin', cache: 'no-store', redirect: 'error',
    headers: { 'X-Uchiyomi-Owner': owner, ...(init?.body ? { 'Content-Type': 'application/json' } : {}) },
  }));
  if (getCurrentUser() !== owner) throw new Error('Offline download account changed');
  return response;
}

function validStatus(s: TransferStatus | null): s is TransferStatus {
  return s != null && ['queued', 'transferring', 'ready', 'failed'].includes(s.state) &&
    Number.isSafeInteger(s.received) && s.received >= 0 &&
    (s.total === null || (Number.isSafeInteger(s.total) && s.total >= 0));
}

export async function inspectTransfer(owner: string, id: string): Promise<TransferStatus | null> {
  const response = await localTransfer(owner, id);
  if (response.status === 404) return null;
  if (response.status >= 500 || response.status === 408 || response.status === 429)
    throw new DeviceDownloaderUnavailable('Cannot read the background transfer');
  if (!response.ok) throw new Error('Background transfer request rejected');
  const status = await deviceIO(response.json());
  if (!validStatus(status)) throw new DeviceDownloaderUnavailable('Invalid background transfer status');
  return status;
}

// Capture only this pass's handles. Older wrappers still inspect one transfer at a time.
const statusBatchSize = 128;
export async function transferStatusReader(owner: string, handles: string[]) {
  if (nativeTransfers()?.batchStatus !== true) return (id: string) => inspectTransfer(owner, id);
  const snapshot = new Map<string, TransferStatus | null>();
  for (let i = 0; i < handles.length; i += statusBatchSize) {
    const group = handles.slice(i, i + statusBatchSize);
    const response = await localTransfer(owner, 'status', '', { method: 'POST', body: JSON.stringify({ handles: group }) });
    if (!response.ok) throw new DeviceDownloaderUnavailable('Cannot read the background transfers');
    const statuses = await response.json().catch(error => {
      throw new DeviceDownloaderUnavailable('Incomplete background transfer status', { cause: error });
    });
    // A missing result is explicit. Never treat a truncated snapshot as permission to resubmit.
    if (!Array.isArray(statuses) || statuses.length !== group.length || !statuses.every(s => s === null || validStatus(s)))
      throw new DeviceDownloaderUnavailable('Invalid background transfer status');
    group.forEach((id, index) => snapshot.set(id, statuses[index]));
  }
  return async (id: string) => {
    const value = snapshot.get(id);
    if (value === undefined) throw new DeviceDownloaderUnavailable('Missing background transfer status');
    return value;
  };
}

export async function submitTransfer(owner: string, bookId: string, id: string, signal?: AbortSignal) {
  const ticket = await api<{ path: string; grant: string }>('/api/books/' + encodeURIComponent(bookId) + '/offline-transfer', {
    json: { deviceId: deviceId() }, expectedOwnerId: owner, signal,
  });
  signal?.throwIfAborted();
  if (ticket.path !== '/api/offline-transfer' || typeof ticket.grant !== 'string' || !ticket.grant) throw new Error('Invalid offline transfer ticket');
  const response = await localTransfer(owner, id, '', { method: 'POST', body: JSON.stringify({ ownerId: owner, bookId, grant: ticket.grant }) });
  if (!response.ok) throw new Error('Cannot start the background transfer');
}

export async function releaseTransfer(owner: string, id: string) {
  const response = await localTransfer(owner, id, '', { method: 'DELETE' });
  if (response.status >= 500) throw new DeviceDownloaderUnavailable('Cannot release the staged chapter');
  if (!response.ok && response.status !== 404) throw new Error('Cannot clear the background transfer');
}

// A Blob URL needs the image type that an HTTP response normally supplies.
async function imageBlob(bytes: Blob): Promise<Blob> {
  const magic = String.fromCharCode(...new Uint8Array(await bytes.slice(0, 12).arrayBuffer()));
  let type = 'application/octet-stream';
  if (magic.startsWith('\xff\xd8\xff')) type = 'image/jpeg';
  else if (magic.startsWith('\x89PNG\r\n\x1a\n')) type = 'image/png';
  else if (magic.startsWith('GIF87a') || magic.startsWith('GIF89a')) type = 'image/gif';
  else if (magic.startsWith('RIFF') && magic.slice(8) === 'WEBP') type = 'image/webp';
  else if (/^ftypavi[fs]$/.test(magic.slice(4))) type = 'image/avif';
  return bytes.slice(0, bytes.size, type);
}

/** Read the staged file a chunk at a time; keep at most a page plus lookahead in memory. */
export async function openChapterBundle(owner: string, bookId: string, seriesId: string,
  chunkAt: (offset: number) => Promise<ArrayBuffer>) {
  let offset = 0, pos = 0, chunk = new Uint8Array(0);
  const next = async () => {
    chunk = new Uint8Array(await chunkAt(offset));
    pos = 0;
    offset += chunk.byteLength;
    if (chunk.byteLength > 1024 * 1024 || offset > 2 ** 31) throw new InvalidChapterBundle('Oversized offline bundle');
    return chunk.length > 0;
  };
  const take = async (count: number) => {
    const parts: Uint8Array<ArrayBuffer>[] = [];
    while (count > 0) {
      if (pos === chunk.length && !await next()) throw new InvalidChapterBundle('Incomplete offline bundle');
      const part = chunk.subarray(pos, pos + count);
      parts.push(part);
      pos += part.length;
      count -= part.length;
    }
    return new Blob(parts);
  };
  const length = async (limit: number) => {
    const size = new DataView(await (await take(4)).arrayBuffer()).getUint32(0);
    if (size === 0 || size > limit) throw new InvalidChapterBundle('Invalid offline bundle length');
    return size;
  };
  if (await (await take(4)).text() !== 'UYO1') throw new InvalidChapterBundle('Unrecognized offline bundle');
  const header = await (await take(await length(4 * 1024 ** 2))).text();
  let manifest: DownloadManifest & { ownerId: string };
  try { manifest = JSON.parse(header); }
  catch { throw new InvalidChapterBundle('Invalid offline manifest'); }
  if (!manifest || manifest.ownerId !== owner || manifest.bookId !== bookId || manifest.seriesId !== seriesId ||
    !Array.isArray(manifest.pages) || !manifest.pages.length || manifest.pages.length > 2000 || manifest.pageCount !== manifest.pages.length ||
    !manifest.pages.every((p, i) => p && p.number === i + 1)) throw new InvalidChapterBundle('Mismatched offline manifest');
  let page = 0;
  return { manifest, readPage: async () => {
    if (page >= manifest.pageCount) throw new InvalidChapterBundle('Unexpected offline page');
    const bytes = await take(await length(64 * 1024 ** 2));
    page++;
    if (page === manifest.pageCount && (pos < chunk.length || await next())) throw new InvalidChapterBundle('Trailing offline data');
    return imageBlob(bytes);
  } };
}

export function stagedChapter(owner: string, bookId: string, seriesId: string, id: string) {
  return openChapterBundle(owner, bookId, seriesId, async offset => {
    const response = await localTransfer(owner, id, '/data?offset=' + offset);
    if (response.status >= 500) throw new DeviceDownloaderUnavailable('Cannot reach the staged chapter');
    if (!response.ok) throw new Error('Cannot read the staged chapter');
    return deviceIO(response.arrayBuffer());
  });
}
