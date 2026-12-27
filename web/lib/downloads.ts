// Offline chapter store (IndexedDB): page blobs + chapter metadata + a progress outbox.
import { openDB, IDBPDatabase } from 'idb';
import { usesNativeCache } from './native';
import { api, apiResponse, ApiError, getCurrentUser } from './api';
import { orderOfflineChapters } from './offlineReading';
import type { DownloadManifest, OfflineSeriesMetadata } from './types';
import { deviceId } from './device';
import { serverReachableHint } from './desktop';

const DB_NAME = 'yomi-offline';
/**
 * v2 scopes every record to the account that downloaded it.
 *
 * v1 keyed `chapters` by bookId alone and `pages` by `bookId:n`, with no account anywhere. The reader
 * consults this store BEFORE any server call (`loadChapter` in app/reader/page.tsx returns the offline copy
 * and never asks), so on a shared device the next person to sign in could open the previous person's
 * downloads by navigating to those book ids, with `visible()` never consulted and the age cap and library
 * grants both bypassed. That is the same hole the v0.11.0 sign-out purge closed for cached API responses,
 * left open on the larger and more permanent store beside it.
 *
 * The v1 records are dropped rather than migrated: nothing in them records who saved them, so there is no
 * honest owner to assign. Losing a re-downloadable cache is the right side of that trade.
 */
const VERSION = 2;

export interface OfflineChapter {
  /** Optional on pre-existing copies and downloads from older servers. */
  seriesMetadata?: OfflineSeriesMetadata;
  scanlator?: string;
  releaseDate?: string;
  chapterTitle?: string;
  /** Optional device Library thumbnail, shared by the saved chapters of the series. */
  cover?: Blob;
  /** Relative thumbnail URL, including the revision of any custom artwork. */
  coverSource?: string;
  /** `${userId}:${bookId}` — the primary key, and the whole point of v2. */
  key: string;
  /** Native bundles and earlier device builds publish a set of immutable pages by reference. */
  pageSet?: string;
  pendingDownloadReport?: string;
  /** Who downloaded it. Indexed, so listing is a lookup rather than a filter over everyone's records. */
  userId: string;
  bookId: string;
  seriesId: string;
  seriesTitle: string;
  title: string;
  number: string;
  numberSort?: number;
  pageCount: number;
  readingDirection?: string;
  totalBytes: number;
  /** Older records copied the server's estimate, which can omit some or all page sizes. */
  sizeMeasured?: true;
  savedAt: number;
  /**
   * Where this reader last was in this chapter, and when.
   *
   * Written alongside every progress ping so a downloaded chapter can resume with no network. The server is
   * still the source of truth when it answers -- progress is cross-device and the outbox pushes this value up
   * -- so the reader consults it only after a live read fails.
   *
   * ADDED WITHOUT A VERSION BUMP, on purpose. IndexedDB records are schemaless: an older record simply lacks
   * the field and falls through to page 1, exactly as before. Bumping VERSION to add a number would re-enter
   * the upgrade hazard documented above, where the service worker's open connection blocked the v1 -> v2
   * upgrade and every reader hung on "Loading chapter...".
   */
  lastPage?: number;
  lastPageAt?: number;
  lastCompleted?: boolean;
  /**
   * `junk` is captured at download time so an offline chapter skips exactly what the online one does.
   * `missing` (v0.40.0) likewise: the placeholder bytes download like any page, and the caption over them
   * is drawn from this flag, so a chapter saved short still explains itself with no network.
   */
  pages: { number: number; width: number | null; height: number | null; junk?: boolean; missing?: true; removed?: true; restorable?: boolean; contentVersion?: string; join?: 'rtl' | 'ltr'; mark?: 'join' | 'split' }[];
}

/**
 * The account these records belong to. `anon` is a deliberate dead end rather than a shared bucket: if
 * nobody is signed in there is nothing legitimate to read, and writing under a shared key would recreate
 * exactly the leak this file is fixing.
 */
const actorOf = (expected?:string|null) => expected===undefined?getCurrentUser():expected;
const sameActor = (actor:string|null):actor is string => !!actor && getCurrentUser()===actor;
const chapterKey = (bookId:string,actor:string) => `${actor}:${bookId}`;
const pagePrefix = (chapter: Pick<OfflineChapter, 'key' | 'pageSet'>) =>
  chapter.pageSet ? chapter.key + ':copy:' + chapter.pageSet + ':' : chapter.key + ':';
const pageKey = (bookId:string,n:number,actor:string) => `${actor}:${bookId}:${n}`;
const changedAccount = () => new ApiError(409,JSON.stringify({error:'account_changed'}));
function assertActor(actor:string|null):asserts actor is string {if(!sameActor(actor))throw changedAccount();}
export const offlineAccountChanged = (error:unknown) => error instanceof ApiError && error.status===409 && /"error"\s*:\s*"account_changed"/.test(error.body);

/**
 * Opening this database must never be able to hang, and v0.11.1 proved why.
 *
 * An IndexedDB version change waits for every OTHER open connection to close first. The service worker held
 * one (it opened `yomi-offline` for the outbox flush and never closed it), so the page's v1 to v2 upgrade
 * fired `blocked` and, with no handler, the promise never settled. `loadChapter` awaits the offline lookup
 * before it does anything else, so the reader sat on "Loading chapter..." forever, for every chapter, for
 * anyone who already had the old database. A fresh browser creates v2 directly and never blocks, which is
 * exactly why the browser end-to-end pass did not catch it.
 *
 * Two defences, because either alone is thin. `blocked` gives up rather than waiting, and the deadline makes
 * "the store is unavailable" a bounded answer rather than a state the app can wait in.
 */
const DB_OPEN_TIMEOUT = 4000;

let dbp: Promise<IDBPDatabase> | null = null;
function db(): Promise<IDBPDatabase> {
  if (!dbp) {
    // `blocked` REJECTS this, it does not throw. Throwing inside the callback escapes as an uncaught
    // exception (idb dispatches it through an event target) instead of settling the open, which is a
    // different way of not answering.
    let refuse!: (e: Error) => void;
    const blocked = new Promise<never>((_, rej) => { refuse = rej; });

    const open = openDB(DB_NAME, VERSION, {
      blocked() {
        refuse(new Error('offline store upgrade blocked by another connection'));
      },
      blocking() {
        // We are holding up somebody ELSE's upgrade. Let go at once and drop the handle, so the next call
        // reopens cleanly at the new version.
        dbp = null;
        void open.then((d) => d.close()).catch(() => {});
      },
      terminated() {
        dbp = null; // the browser dropped it; reopen on next use rather than failing forever
      },
      upgrade(d, oldVersion) {
        // Unattributable v1 content goes. The outbox is deliberately NOT dropped: it holds reading that has
        // not reached the server yet, and losing it would be exactly the data loss v0.11.0 was spent closing.
        if (oldVersion < 2) {
          if (d.objectStoreNames.contains('chapters')) d.deleteObjectStore('chapters');
          if (d.objectStoreNames.contains('pages')) d.deleteObjectStore('pages');
        }
        if (!d.objectStoreNames.contains('chapters')) {
          d.createObjectStore('chapters', { keyPath: 'key' }).createIndex('byUser', 'userId');
        }
        if (!d.objectStoreNames.contains('pages')) d.createObjectStore('pages');
        if (!d.objectStoreNames.contains('outbox')) d.createObjectStore('outbox', { keyPath: 'id', autoIncrement: true });
      },
    });
    // If the open later succeeds after we already gave up, close it rather than leaking the handle, and
    // never let its rejection surface unhandled.
    void open.then((d) => { if (dbp === null) d.close(); }).catch(() => {});

    dbp = Promise.race([
      open,
      blocked,
      new Promise<never>((_, rej) =>
        setTimeout(() => rej(new Error('offline store did not open in time')), DB_OPEN_TIMEOUT)),
    ]).catch((e) => {
      dbp = null; // never cache the failure: a block clears the moment the other connection goes away
      throw e;
    });
  }
  return dbp;
}

export async function isDownloaded(bookId: string,expectedOwnerId?:string|null): Promise<boolean> {
  const actor=actorOf(expectedOwnerId);if(!sameActor(actor))return false;
  try {
    const d = await db();
    const result=await d.get('chapters',chapterKey(bookId,actor));return sameActor(actor)&&!!result;
  } catch { return false; }
}

/**
 * The ids of every series with at least one chapter saved on this device.
 *
 * One index read for a whole grid, rather than `isDownloaded()` per tile -- a library page renders hundreds
 * of cards, and that would be hundreds of IndexedDB round trips to answer one boolean each.
 *
 * ⚠️ The cache lives HERE, beside the writes that invalidate it, and not in the hook that reads it. It was
 * in the hook first, with an exported invalidator that nothing ever called -- so the badge set was cached
 * for the life of the tab and went stale the moment you downloaded or deleted anything. Putting it next to
 * `downloadChapter` and `deleteDownload` is what makes forgetting to invalidate it hard: the cache and the
 * only two things that can falsify it are now in the same file, a few lines apart. (The hook cannot own
 * this and also be called from here -- it imports this module, so the dependency only goes one way.)
 */
let seriesIdCache: {actor:string;ids:Set<string>} | null = null;

export async function downloadedSeriesIds(expectedOwnerId?:string|null): Promise<Set<string>> {
  const actor=actorOf(expectedOwnerId);if(!sameActor(actor))return new Set();
  if(seriesIdCache?.actor===actor)return seriesIdCache.ids;
  // Every tile on a page mounts at once, before the first read answers: they share that one read rather than each
  // starting its own index walk.
  if(seriesIdRead?.actor!==actor){
    const read={actor,p:listDownloads(actor).then((rows)=>{
      if(seriesIdRead===read)seriesIdRead=null;
      if(!sameActor(actor))return new Set<string>();
      const ids=new Set(rows.map(c=>c.seriesId));
      // An invalidation while this read was out drops it from seriesIdRead: what it found may be stale, so it is
      // answered to its callers but not cached.
      if(stale.has(read)){stale.delete(read);return ids;}
      seriesIdCache={actor,ids};return ids;
    })};
    seriesIdRead=read;
  }
  return seriesIdRead.p;
}
let seriesIdRead: {actor:string;p:Promise<Set<string>>} | null = null;
const stale = new WeakSet<object>();

/** The cached set, if this account's is already read: lets a card mount with its badge instead of re-rendering for it. */
export function peekDownloadedSeriesIds(): Set<string> | null {
  const actor=actorOf();
  return sameActor(actor)&&seriesIdCache?.actor===actor?seriesIdCache.ids:null;
}

/** Called by every write below. Reintroduce by dropping a call: the badges lie until the tab is reloaded. */
export function invalidateDownloadedSeries(): void {
  seriesIdCache = null;
  if (seriesIdRead) { stale.add(seriesIdRead); seriesIdRead = null; }
  if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
    window.dispatchEvent(new Event('uchiyomi-offline-chapters-changed'));
  }
}

export async function listDownloads(expectedOwnerId?:string|null): Promise<OfflineChapter[]> {
  const actor=actorOf(expectedOwnerId);if(!sameActor(actor))return [];
  try {
    const d = await db();
    // From the index, not the whole store: another account's downloads must not appear even in a count.
    const all = (await d.getAllFromIndex('chapters', 'byUser', actor)) as OfflineChapter[];
    if(!sameActor(actor))return [];
    return all.sort((a, b) => b.savedAt - a.savedAt);
  } catch { return []; }
}

/** Only the Offline page needs the sizes. Show its chapter links immediately while measuring older copies. */
export async function listDownloadsWithSizes(owner: string, onListed?: (items: OfflineChapter[]) => void, signal?: AbortSignal): Promise<OfflineChapter[]> {
  const items = await listDownloads(owner);
  if (!sameActor(owner) || signal?.aborted) return [];
  if (items.every(c => c.sizeMeasured)) return items;
  onListed?.(items);

  const result: OfflineChapter[] = [];
  for (const chapter of items) {
    if (!sameActor(owner) || signal?.aborted) return [];
    if (chapter.sizeMeasured) result.push(chapter);
    else {
      try {
        const measured = await measureSavedChapter(owner, chapter.bookId, signal);
        if (measured) result.push(measured);
      } catch {
        // A storage error must not take away the link to a saved chapter.
        result.push(chapter);
      }
    }
  }
  return sameActor(owner) && !signal?.aborted ? result : [];
}

async function measureSavedChapter(owner: string, bookId: string, signal?: AbortSignal): Promise<OfflineChapter | undefined> {
  const d = await db();
  assertActor(owner);
  signal?.throwIfAborted();
  // Read the current copy and update only its metadata in one transaction. A concurrent delete,
  // re-download or reading-position change cannot be overwritten by an older list snapshot.
  const tx = d.transaction(['chapters', 'pages'], 'readwrite');
  let measured: OfflineChapter | undefined;
  try {
    const chapters = tx.objectStore('chapters');
    const chapter: OfflineChapter | undefined = await chapters.get(chapterKey(bookId, owner));
    if (chapter && !chapter.sizeMeasured) {
      let totalBytes = 0;
      const pages = tx.objectStore('pages');
      for (const page of chapter.pages) {
        assertActor(owner);
        signal?.throwIfAborted();
        const blob: Blob | undefined = await pages.get(pagePrefix(chapter) + page.number);
        totalBytes += blob?.size ?? 0;
      }
      assertActor(owner);
      signal?.throwIfAborted();
      measured = { ...chapter, totalBytes, sizeMeasured: true };
      await chapters.put(measured);
    }
    assertActor(owner);
    signal?.throwIfAborted();
    await tx.done;
    return measured ?? chapter;
  } catch (error) {
    try { tx.abort(); } catch { /* already finished */ }
    await tx.done.catch(() => {});
    // At quota, the size we just read is still usable even if it could not be cached.
    if (measured && sameActor(owner) && !signal?.aborted) return measured;
    throw error;
  }
}

// Keep progress, page corrections and size measurements from overwriting one another across tabs.
async function updateChapter(owner: string, bookId: string, change: (current: OfflineChapter) => OfflineChapter | undefined) {
  const d = await db();
  assertActor(owner);
  const tx = d.transaction('chapters', 'readwrite');
  try {
    const current: OfflineChapter | undefined = await tx.store.get(chapterKey(bookId, owner));
    assertActor(owner);
    const next = current && change(current);
    if (next) { await tx.store.put(next); assertActor(owner); }
    await tx.done;
  } catch (error) {
    try { tx.abort(); } catch { /* already finished */ }
    await tx.done.catch(() => {});
    throw error;
  }
}

/** Keep metadata on each copy so deleting any one chapter still leaves the series usable.
 * Only touch changed records, in short transactions that leave room for progress and saves. */
export async function rememberSeriesMetadata(
  owner: string, updates: readonly { chapter: OfflineChapter; metadata: OfflineSeriesMetadata }[], signal: AbortSignal,
): Promise<boolean> {
  if (!updates.length || signal.aborted || !sameActor(owner)) return false;
  const d = await db();
  let changed = false;
  for (let start = 0; start < updates.length; start += 64) {
    assertActor(owner);
    signal.throwIfAborted();
    const tx = d.transaction('chapters', 'readwrite');
    try {
      for (const { chapter, metadata } of updates.slice(start, start + 64)) {
        const current: OfflineChapter | undefined = await tx.store.get(chapterKey(chapter.bookId, owner));
        assertActor(owner);
        signal.throwIfAborted();
        // An old reply must never recreate a removed copy, overwrite another refresh or undo a page turn.
        if (!current || chapter.userId !== owner || current.userId !== owner || current.seriesId !== chapter.seriesId ||
            current.savedAt !== chapter.savedAt || JSON.stringify(current.seriesMetadata) !== JSON.stringify(chapter.seriesMetadata)) continue;
        await tx.store.put({ ...current, seriesMetadata: metadata });
        changed = true;
      }
      assertActor(owner);
      signal.throwIfAborted();
      await tx.done;
    } catch (error) {
      try { tx.abort(); } catch { /* already finished */ }
      await tx.done.catch(() => {});
      throw error;
    }
  }
  return changed;
}

/**
 * Keep one thumbnail alongside a saved chapter while browsing this device online. Removing the
 * chapter frees the image too. Never recreate a deleted copy or overwrite more recent progress.
 */
export async function rememberOfflineCover(chapter: OfflineChapter, source: string, cover: Blob): Promise<void> {
  const { userId, seriesId, bookId, savedAt } = chapter;
  if (!sameActor(userId) || !cover.size || cover.size > 2 * 1024 * 1024 || !cover.type.startsWith('image/')) return;
  await updateChapter(userId, bookId, current => {
    if (current.savedAt !== savedAt || current.pageSet !== chapter.pageSet || current.seriesId !== seriesId || current.coverSource !== chapter.coverSource) return;
    if (current.cover && current.coverSource === source) return;
    return { ...current, cover, coverSource: source };
  });
}

/**
 * Remember where the reader is in a downloaded chapter.
 *
 * A no-op for a chapter that was never downloaded -- there is nothing to annotate, and inventing a record
 * would put a chapter in the Downloads list that holds no pages. Never throws: this rides along with a page
 * turn and must not be able to interrupt one.
 */
export async function noteOfflineProgress(bookId: string, page: number, completed: boolean,expectedOwnerId?:string|null): Promise<void> {
  const actor=actorOf(expectedOwnerId);if(!sameActor(actor))return;
  try {
    const at = Date.now();
    await updateChapter(actor, bookId, rec => {
      if (rec.lastPageAt != null && at < rec.lastPageAt) return;
      return { ...rec, lastPage: page, lastPageAt: at, lastCompleted: completed };
    });
  } catch { /* a convenience, never a blocker */ }
}

/**
 * Carry a by-hand skip decision into the downloaded copy of a chapter.
 *
 * ⚠️ Without this the correction appears to work and then silently undoes itself. `loadChapter` consults the
 * offline record BEFORE the server, so for a downloaded chapter the stored `junk` flag is what the reader
 * actually reads -- the server would have the decision and never be asked. The page grid is the one place a
 * person states an intent about a page, so it has to reach both copies.
 *
 * No VERSION bump: `junk` is just another field on a schemaless record, exactly like `lastPage` above.
 */
export async function setOfflinePageJunk(bookId: string, pageNumber: number, junk: boolean,expectedOwnerId?:string|null): Promise<void> {
  const actor=actorOf(expectedOwnerId);if(!sameActor(actor))return;
  try {
    await updateChapter(actor, bookId, rec => ({
      ...rec, pages: rec.pages.map(p => p.number === pageNumber ? { ...p, junk } : p),
    }));
  } catch { /* the server still has the decision; this is the local mirror */ }
}

/**
 * Carry a reader's own merges and splits (v0.89.0, #262, lib/spreadMarks.ts) into the downloaded copy, for the reason
 * setOfflinePageJunk does: the reader reads a downloaded chapter's pages from here, before the server. `marks` is the
 * chapter's whole set as the server answered it, so the copy ends up holding exactly that.
 */
export async function setOfflineSpreadMarks(bookId: string, marks: ReadonlyMap<number, 'join' | 'split'>,expectedOwnerId?:string|null): Promise<void> {
  const actor=actorOf(expectedOwnerId);if(!sameActor(actor))return;
  try {
    await updateChapter(actor, bookId, rec => ({
      ...rec, pages: rec.pages.map(p => ({ ...p, mark: marks.get(p.number) })),
    }));
  } catch { /* the server still has them; this is the local mirror */ }
}

/**
 * The chapters of one series that are actually on this device, in reading order.
 *
 * This is what lets the reader move between chapters offline. `number` is a string off the manifest, so the
 * sort is numeric -- lexicographically "10" sorts before "9" and the reader would walk them out of order.
 */
export async function listSeriesDownloads(seriesId: string,expectedOwnerId?:string|null): Promise<OfflineChapter[]> {
  const actor=actorOf(expectedOwnerId),all = await listDownloads(actor);
  if(!sameActor(actor))return [];
  return orderOfflineChapters(all.filter((c) => c.seriesId === seriesId));
}

export async function getOfflineChapter(bookId: string,expectedOwnerId?:string|null): Promise<OfflineChapter | undefined> {
  const actor=actorOf(expectedOwnerId);if(!sameActor(actor))return;
  try {
    const d = await db();
    const result=await d.get('chapters',chapterKey(bookId,actor));return sameActor(actor)?result:undefined;
  } catch { return undefined; }
}

export async function getPageBlob(bookId: string, n: number,expectedOwnerId?:string|null): Promise<Blob | undefined> {
  const actor=actorOf(expectedOwnerId);if(!sameActor(actor))return;
  try {
    const d = await db();
    // Read both keys from one snapshot so a concurrent replacement cannot retire this page mid-read.
    const tx = d.transaction(['chapters', 'pages']);
    const chapter: OfflineChapter | undefined = await tx.objectStore('chapters').get(chapterKey(bookId, actor));
    if (!chapter || !sameActor(actor)) return;
    const result = await tx.objectStore('pages').get(pagePrefix(chapter) + n);
    return sameActor(actor) ? result : undefined;
  } catch { return undefined; }
}

// Page counts advance after local writes. Byte counts include the current in-flight page.
type PageProgress = (done: number, total: number, received: number, expected?: number) => void;
export interface StagedChapter {
  manifest: DownloadManifest;
  readPage: () => Promise<Blob>;
}
interface SaveOptions { ifMissing?: boolean; signal?: AbortSignal; attempt?: string; source?: StagedChapter }
const activeDownloads = new Map<string, { attempt: string; pending: Promise<OfflineChapter>; listeners: Set<PageProgress> }>();

// Local HTTP servers lack randomUUID. These are storage keys, not credentials.
export function offlineAttemptId() {
  return crypto.randomUUID?.() ?? Array.from(crypto.getRandomValues(new Uint8Array(16)), byte => byte.toString(16).padStart(2, '0')).join('');
}

function pageRange(prefix: string) {
  return IDBKeyRange.bound(prefix + '0', prefix + '9\uffff');
}

function storedPageKeys(chapter: OfflineChapter) {
  const prefix = pagePrefix(chapter);
  // Legacy keys had no unique copy prefix. A range could also match another book with a longer ID.
  return chapter.pageSet ? [pageRange(prefix)] : chapter.pages.map(p => prefix + p.number);
}

// The queue reuses its handle after a crash. It may have stopped either side of the publish
// transaction, so cleanup must preserve the copy the chapter currently points to.
export async function clearOfflineAttempt(bookId: string, owner: string, attemptId: string): Promise<void> {
  assertActor(owner);
  const d = await db();
  assertActor(owner);
  const key = chapterKey(bookId, owner);
  const root = key + ':copy:' + attemptId + ':';
  const tx = d.transaction(['chapters', 'pages'], 'readwrite');
  try {
    const current: OfflineChapter | undefined = await tx.objectStore('chapters').get(key);
    assertActor(owner);
    const live = current && pagePrefix(current);
    const pages = tx.objectStore('pages');
    if (live?.startsWith(root)) {
      await pages.delete(IDBKeyRange.bound(root, live));
      await pages.delete(IDBKeyRange.bound(live + '\uffff', root + '\uffff'));
    } else {
      await pages.delete(IDBKeyRange.bound(root, root + '\uffff'));
    }
    // Unfinished imports from before page sets were introduced.
    await pages.delete(pageRange(key + ':pending:' + attemptId + ':'));
    assertActor(owner);
    await tx.done;
  } catch (error) {
    try { tx.abort(); } catch { /* already finished */ }
    await tx.done.catch(() => {});
    throw error;
  }
}

const reporting = new Map<string, Promise<void>>();
async function sendDownloadReport(chapter: OfflineChapter): Promise<void> {
  const token = chapter.pendingDownloadReport;
  if (!token || !sameActor(chapter.userId) || !serverReachableHint()) return;
  const existing = reporting.get(token);
  if (existing) return existing;
  const send = async () => {
    const live = await getOfflineChapter(chapter.bookId, chapter.userId);
    if (!live || live.pendingDownloadReport !== token) return;
    await api('/api/downloads', { expectedOwnerId: chapter.userId, json: {
      bookId: live.bookId, seriesId: live.seriesId, deviceId: deviceId(), status: 'complete',
      pageCount: live.pageCount, bytes: live.totalBytes,
    } });
    await updateChapter(chapter.userId, chapter.bookId, current => {
      if (current.pendingDownloadReport !== token) return;
      delete current.pendingDownloadReport;
      return current;
    });
  };
  // Foreground and reconnect notifications may race in one tab or across tabs. A failed
  // report retains its token. Server writes are idempotent if a tab exits between POST and acknowledgement.
  const promise = (globalThis.navigator?.locks
    ? navigator.locks.request('uchiyomi-offline-report-' + token, send)
    : send()).catch(() => {}).finally(() => reporting.delete(token));
  reporting.set(token, promise);
  return promise;
}

export async function flushOfflineDownloadReports(owner: string): Promise<void> {
  if (!sameActor(owner) || !serverReachableHint()) return;
  for (const chapter of await listDownloads(owner)) {
    if (!sameActor(owner)) return;
    if (chapter.pendingDownloadReport) await sendDownloadReport(chapter);
  }
}

export async function downloadChapter(
  bookId: string, onProgress?: PageProgress, expectedOwnerId?: string | null, options: SaveOptions = {},
): Promise<OfflineChapter> {
  const owner = actorOf(expectedOwnerId);
  assertActor(owner);
  const key = chapterKey(bookId, owner);
  let active = activeDownloads.get(key);
  if (active && options.attempt && options.attempt !== active.attempt) {
    // The queue can join a Smart Offline save already in progress. Reclaim only
    // the abandoned pages from this queue entry, never the active writer's copy.
    await clearOfflineAttempt(bookId, owner, options.attempt);
    assertActor(owner);
  }
  if (active && options.signal) {
    // A manual batch can stop waiting for a Smart Offline save while the
    // original transfer continues. Each caller owns its progress listener.
    const { signal } = options;
    signal.throwIfAborted();
    const progress: PageProgress = (...args) => onProgress?.(...args);
    active.listeners.add(progress);
    let abort!: () => void;
    const stopped = new Promise<never>((_, reject) => { abort = () => reject(signal.reason); });
    signal.addEventListener('abort', abort, { once: true });
    try { return await Promise.race([active.pending, stopped]); }
    finally {
      signal.removeEventListener('abort', abort);
      active.listeners.delete(progress);
    }
  }
  if (!active) {
    const listeners = new Set<PageProgress>();
    const progress: PageProgress = (...args) => listeners.forEach(fn => fn(...args));
    const attempt = options.attempt ?? (globalThis.navigator?.locks ? 'direct' : offlineAttemptId());
    const save = () => saveChapter(bookId, owner, progress, attempt, options);
    // Queue attempts are scoped to a job lock or a single fallback lease. A
    // direct download without Web Locks needs its own staging area too.
    const pending = (globalThis.navigator?.locks
      ? navigator.locks.request('uchiyomi-offline-chapter-' + key, { signal: options.signal }, save)
      : save()).finally(() => activeDownloads.delete(key));
    active = { attempt, pending, listeners };
    activeDownloads.set(key, active);
  }
  if (onProgress) active.listeners.add(onProgress);
  return active.pending;
}

async function saveChapter(bookId: string, actor: string, onProgress: PageProgress, attempt: string, { signal, ifMissing, source }: SaveOptions): Promise<OfflineChapter> {
  const d = await db();
  const key = chapterKey(bookId, actor);
  // Keep normal browser saves on their existing keys. Native imports write a page set
  // once, then publish its key atomically without copying each blob a second time.
  const pageSet = source ? attempt + ':' + offlineAttemptId() : undefined;
  const prefix = pageSet ? pagePrefix({ key, pageSet }) : key + ':pending:' + attempt + ':';
  const staged = (number: number) => prefix + number;
  const range = pageRange(prefix);
  const cleanup = () => d.delete('pages', range);
  await clearOfflineAttempt(bookId, actor, attempt);
  assertActor(actor);
  signal?.throwIfAborted();
  // A different tab or Smart Offline may already have published this chapter while
  // we waited for the lock, or the last tab closed just before updating the job.
  if (ifMissing) {
    const copy = await getOfflineChapter(bookId, actor);
    assertActor(actor);
    if (copy) {
      invalidateDownloadedSeries();
      return copy;
    }
  }
  const requestedAt = Date.now();
  const manifest = source?.manifest ?? await api<DownloadManifest>(`/api/books/${bookId}/download-manifest`, { expectedOwnerId: actor, signal });
  assertActor(actor);
  const dev = deviceId();
  if (!source) await api('/api/downloads', {
    expectedOwnerId: actor, signal,
    json: { bookId, seriesId: manifest.seriesId, deviceId: dev, status: 'downloading', pageCount: manifest.pageCount, bytes: manifest.totalBytes },
  }).catch(() => {});

  // The server sum skips pages of unknown size. Show a total only when every
  // length is present, and stop trusting it if the actual image differs.
  let expected = manifest.pages.every(p => p.bytes != null && p.bytes > 0) ? manifest.totalBytes : undefined;
  let done = 0, received = 0;
  try {
    assertActor(actor);
    signal?.throwIfAborted();
    onProgress(0, manifest.pages.length, 0, expected);
    for (const p of manifest.pages) {
      assertActor(actor);
      signal?.throwIfAborted();
      const blob = source ? await source.readPage() : await readNetworkPage(p.url, actor, size => {
        onProgress(done, manifest.pages.length, received + size, expected);
      }, signal);
      assertActor(actor);
      signal?.throwIfAborted();
      await d.put('pages', blob, staged(p.number));
      if (blob.size !== p.bytes) expected = undefined;
      received += blob.size;
      done++;
      assertActor(actor);
      onProgress(done, manifest.pages.length, received, expected);
    }
  } catch (error) {
    await cleanup().catch(() => {});
    throw error;
  }

  const meta: OfflineChapter = {
    key,
    ...(pageSet ? { pageSet, pendingDownloadReport: offlineAttemptId() } : {}),
    userId: actor,
    bookId,
    seriesId: manifest.seriesId,
    seriesTitle: manifest.seriesTitle,
    seriesMetadata: manifest.seriesMetadata,
    scanlator: manifest.scanlator,
    releaseDate: manifest.releaseDate,
    chapterTitle: manifest.chapterTitle,
    title: manifest.title,
    number: manifest.number,
    numberSort: manifest.numberSort,
    pageCount: manifest.pageCount,
    readingDirection: manifest.readingDirection,
    totalBytes: received,
    sizeMeasured: true,
    savedAt: Date.now(),
    // ⚠️ `missing` is copied beside `junk` or the offline reader loses it: this record is what the reader
    // consults BEFORE the server for a downloaded chapter, so a flag that only lives in the manifest is a
    // flag the reader never sees. Reintroduce by dropping `missing` here: a chapter saved short, downloaded,
    // shows a blank grey page offline where online it shows the caption.
    // v0.89.0 (#262): the account's own merges and splits (`mark`) ride along for the same reason.
    pages: manifest.pages.map((p) => ({ number: p.number, width: p.width, height: p.height, junk: p.junk, missing: p.missing, removed: p.removed, restorable: p.restorable, contentVersion: p.contentVersion, join: p.join, mark: p.mark })),
  };
  // Publish the complete set atomically. A failed retry or an owner switch cannot destroy an existing
  // completed copy, and no incomplete blob is ever associated with the next account's metadata.
  try{
    assertActor(actor);
    const tx=d.transaction(['pages','chapters'],'readwrite');
    try{
      // Check the previous copy inside the publish transaction. It may have been read while the
      // transfer was in flight. Downloading a chapter must never count as reading it again.
      const chapters = tx.objectStore('chapters');
      const current: OfflineChapter | undefined = await chapters.get(meta.key);
      assertActor(actor);
      if (ifMissing && current) {
        // Browsers without Web Locks may have raced another tab. Keep its committed copy.
        await tx.objectStore('pages').delete(range);
        await tx.done;
        assertActor(actor);
        invalidateDownloadedSeries();
        return current;
      }
      // Refreshing the chapter should keep its local thumbnail and previously synced details
      // if the series lookup was unavailable while the server prepared the manifest.
      if (current?.userId === actor && current.seriesId === meta.seriesId) {
        meta.seriesMetadata ??= current.seriesMetadata;
        if (current.cover) {
          meta.cover = current.cover;
          meta.coverSource = current.coverSource;
        }
      }
      const pages = tx.objectStore('pages');
      if (pageSet && await pages.count(range) !== manifest.pages.length) throw new Error('offline staged page missing');
      if (current && (current.pageSet || pageSet)) {
        for (const id of storedPageKeys(current)) await pages.delete(id);
        assertActor(actor);
      }
      if (!pageSet) for(const p of manifest.pages){
        signal?.throwIfAborted();
        const blob=await tx.objectStore('pages').get(staged(p.number));assertActor(actor);
        if(!blob)throw new Error('offline staged page missing');
        await tx.objectStore('pages').put(blob,pageKey(bookId,p.number,actor));
        await tx.objectStore('pages').delete(staged(p.number));
      }
      const progress = manifest.readProgress;
      // Even with a fast server clock, imported progress always predates this save.
      // A chapter already read elsewhere must never qualify for cleanup just by downloading it.
      const at = Math.min(Date.parse(progress?.lastModified ?? ''), requestedAt - 1);
      if (progress && Number.isFinite(at) && at > (current?.lastPageAt ?? -Infinity)) {
        meta.lastPage = progress.page;
        meta.lastPageAt = at;
        meta.lastCompleted = progress.completed;
      } else if (current) {
        meta.lastPage = current.lastPage;
        meta.lastPageAt = current.lastPageAt;
        meta.lastCompleted = current.lastCompleted;
      }
      signal?.throwIfAborted();
      await chapters.put(meta);
      assertActor(actor);
      signal?.throwIfAborted();
      await tx.done;
    }catch(error){try{tx.abort();}catch{}await tx.done.catch(()=>{});throw error;}
  }catch(error){await cleanup().catch(() => {});throw error;}
  invalidateDownloadedSeries();
  assertActor(actor);
  if (source) void sendDownloadReport(meta);
  else await api('/api/downloads', {
    expectedOwnerId: actor, signal,
    json: { bookId, seriesId: manifest.seriesId, deviceId: dev, status: 'complete', pageCount: manifest.pageCount, bytes: meta.totalBytes },
  }).catch(() => {});
  assertActor(actor);
  return meta;
}

async function readNetworkPage(url: string, owner: string, onBytes: (received: number) => void, signal?: AbortSignal) {
  const response = await apiResponse(url, { expectedOwnerId: owner, signal });
  if (!response.body || typeof TransformStream === 'undefined') return response.blob();
  let received = 0;
  let lastUpdate = performance.now();
  const body = response.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      assertActor(owner);
      received += chunk.byteLength;
      const now = performance.now();
      if (now - lastUpdate >= 250) {
        onBytes(received);
        lastUpdate = now;
      }
      controller.enqueue(chunk);
    },
  }), { signal });
  return new Response(body, { headers: response.headers }).blob();
}

export async function deleteDownload(bookId: string, expectedOwnerId?: string | null): Promise<void> {
  const actor = actorOf(expectedOwnerId);
  assertActor(actor);
  if (await removeCopy(bookId, actor)) invalidateDownloadedSeries();
}

// The confirmation or server check can outlive a re-download or a new reading
// session. Recheck the snapshot in the transaction that owns the page bytes.
async function removeCopy(bookId: string, actor: string, snapshot?: OfflineChapter, automatic?: AbortSignal): Promise<boolean> {
  const d = await db();
  assertActor(actor);
  const tx = d.transaction(automatic ? ['chapters', 'pages', 'outbox'] : ['chapters', 'pages'], 'readwrite');
  try {
    const meta = await tx.objectStore('chapters').get(chapterKey(bookId, actor)) as OfflineChapter | undefined;
    assertActor(actor);
    if (!meta || (snapshot && (snapshot.userId !== actor || meta.savedAt !== snapshot.savedAt || meta.pageSet !== snapshot.pageSet))) return false;
    if (automatic) {
      if (!meta.lastCompleted || meta.lastPageAt !== snapshot?.lastPageAt || meta.pendingDownloadReport) return false;
      const pending = await tx.objectStore('outbox').getAll();
      if (pending.some(event => event.userId === actor && event.bookId === bookId)) return false;
    }
    assertActor(actor);
    automatic?.throwIfAborted();
    for (const id of storedPageKeys(meta)) {
      await tx.objectStore('pages').delete(id);
      assertActor(actor);
      automatic?.throwIfAborted();
    }
    await tx.objectStore('chapters').delete(chapterKey(bookId, actor));
    assertActor(actor);
    automatic?.throwIfAborted();
    await tx.done;
  } catch (error) {
    try { tx.abort(); } catch { /* transaction already closed */ }
    await tx.done.catch(() => {});
    throw error;
  }
  api(`/api/downloads/${bookId}?deviceId=${deviceId()}`, { method: 'DELETE', expectedOwnerId: actor }).catch(() => {});
  return true;
}

export async function removeSavedCopies(owner: string, copies: readonly OfflineChapter[], automatic?: AbortSignal) {
  let count = 0;
  try {
    for (const copy of copies) {
      assertActor(owner);
      automatic?.throwIfAborted();
      if (await removeCopy(copy.bookId, owner, copy, automatic)) count++;
    }
    return count;
  } finally {
    if (count) invalidateDownloadedSeries();
  }
}

/** Remove every offline chapter of one series. Returns how many were deleted. */
export async function deleteSeriesDownloads(seriesId: string,expectedOwnerId?:string|null): Promise<number> {
  const actor=actorOf(expectedOwnerId);assertActor(actor);
  const all = await listDownloads(actor);assertActor(actor);
  const mine = all.filter((c) => c.seriesId === seriesId);
  return removeSavedCopies(actor, mine);
}

/** Remove all offline chapters on this device. Returns how many were deleted. */
export async function clearAllDownloads(expectedOwnerId?:string|null): Promise<number> {
  const actor=actorOf(expectedOwnerId);assertActor(actor);
  const all = await listDownloads(actor);assertActor(actor);
  return removeSavedCopies(actor, all);
}

export async function storageEstimate(): Promise<{ usage: number; quota: number }> {
  if (typeof navigator !== 'undefined' && navigator.storage?.estimate) {
    const e = await navigator.storage.estimate();
    return { usage: e.usage || 0, quota: e.quota || 0 };
  }
  return { usage: 0, quota: 0 };
}

export async function requestPersist(): Promise<boolean> {
  try {
    return navigator.storage?.persist ? await navigator.storage.persist() : false;
  } catch {
    return false;
  }
}

// ---- progress outbox (queued while offline, flushed on reconnect) ----
export interface ProgressEvent {
  bookId: string;
  seriesId?: string;
  page: number;
  completed: boolean;
  deviceId?: string;
  at?:number;
  /**
   * v0.61.0: read under Incognito reading (lib/incognito.ts). Kept with the event and sent with it, so a page read while
   * it was on stays out of history even when the queue flushes after it was turned off.
   */
  incognito?: boolean;
}

export async function queueProgress(ev: ProgressEvent,expectedOwnerId?:string|null): Promise<void> {
  // Refuse anonymous or stale callbacks before queuing. Neither flush guesses the owner of older
  // unattributed records; those stay quarantined instead of entering the next account's history.
  const actor=actorOf(expectedOwnerId),at=ev.at??Date.now();if(!sameActor(actor))return;
  const d = await db();
  if(!sameActor(actor))return;
  // Stamped with the owner because the flush authenticates as whoever is signed in AT THAT MOMENT, which is
  // not necessarily who read the pages. On a shared device, A's queued chapters would otherwise be filed
  // against B's reading history, streaks and leaderboard position.
  await d.add('outbox', { ...ev, userId:actor, ts:at, tries: 0 });
  if(!sameActor(actor))return;
  if(usesNativeCache())return;
  // background sync: the SW flushes the outbox when connectivity returns, even if the app is closed
  try {
    // Bounded: `serviceWorker.ready` never resolves when no worker becomes active, and this is awaited on
    // every page turn. The event is already in the outbox by this point, so the worst a timeout costs is the
    // background-sync hint, which the foreground flush covers anyway.
    const reg = await Promise.race([
      navigator.serviceWorker?.ready,
      new Promise<undefined>((r) => setTimeout(() => r(undefined), 1500)),
    ]);
    await (reg as any)?.sync?.register('yomi-progress');
  } catch { /* no background-sync support — the foreground online/timer flush still runs */ }
}

/**
 * A queued event may only be discarded when the server has PERMANENTLY rejected it.
 *
 * `api()` throws the same way for a dead network, a 401 mid-refresh, a 429 and a 500 as it does for a bad
 * payload, so counting attempts and dropping at five treated "the server is down" as "this entry is
 * poisoned". Read twenty chapters on a plane, land, let the phone flap between cellular and a captive portal,
 * and the queue was deleted with no message: progress, streaks and Continue Reading all rewound.
 *
 * The service worker's copy of this same queue (public/sw.js) has always drawn the line here instead, and
 * the two disagreeing is what showed this one up. A genuinely poisoned entry still leaves immediately, as a
 * 4xx; nothing else is a reason to throw away something somebody read.
 */
function permanentlyRejected(e: unknown): boolean {
  const status = e instanceof ApiError ? e.status : 0;
  return status >= 400 && status < 500 && status !== 401 && status !== 429 && !offlineAccountChanged(e);
}

export async function flushOutbox(): Promise<number> {
  const me=getCurrentUser();if(!sameActor(me))return 0;
  let d;
  try { d = await db(); } catch { return 0; } // unavailable store: the queue waits, nothing is lost
  // One read, and the key comes off the record, which carries it (`keyPath: 'id'`). Reading `getAllKeys` and
  // `getAll` separately meant two IDB transactions: the service worker flushing between them shifted the
  // arrays out of step, after which a failure on one entry deleted a different, unrelated one.
  const all = (await d.getAll('outbox')) as Array<ProgressEvent & { id?: number; tries?: number; ts?: number; userId?: string }>;
  if(!sameActor(me))return 0;
  let sent = 0;
  for (const ev of all) {
    if (ev.id == null) continue; // written before autoIncrement keys existed; nothing safe to delete by
    if(!sameActor(me))break;
    // An unattributed legacy event is retained for review, never guessed to belong to whoever signs in next.
    if (ev.userId !== me) continue;
    try {
      await api(`/api/books/${ev.bookId}/progress`, {
        method: 'PUT',
        expectedOwnerId:me,
        json: { page: ev.page, completed: ev.completed, seriesId: ev.seriesId, deviceId: ev.deviceId, at: ev.ts, ...(ev.incognito ? { incognito: true } : {}) },
      });
      if(!sameActor(me))break;
      await d.delete('outbox', ev.id);
      sent++;
    } catch (e) {
      if(!sameActor(me) || offlineAccountChanged(e))break;
      if (permanentlyRejected(e)) await d.delete('outbox', ev.id);
      // Otherwise it stays queued. `tries` is kept for diagnostics only: it must never again decide whether
      // someone's reading survives. A failing entry does not block the others -- this loop moves on regardless.
      else await d.put('outbox', { ...ev, tries: (ev.tries ?? 0) + 1 });
    }
  }
  return sent;
}
