import { api, apiResponse, getCurrentUser, img } from './api';
import { listDownloads, removeSavedCopies, type OfflineChapter } from './downloads';
import { fetchAllBooks } from './seriesBooks';
import { serverReachableHint } from './desktop';

export type OfflineSort = 'recent' | 'size' | 'title';

export function savedSeries(items: readonly OfflineChapter[], sort: OfflineSort) {
  const groups = new Map<string, OfflineChapter[]>();
  for (const chapter of items) {
    let group = groups.get(chapter.seriesId);
    if (!group) {
      group = [];
      groups.set(chapter.seriesId, group);
    }
    group.push(chapter);
  }
  const rows = Array.from(groups, ([id, chapters]) => ({
    id, chapters, title: chapters[0].seriesTitle,
    latest: chapters.reduce((date, c) => Math.max(date, c.savedAt), 0),
    size: chapters.every(c => c.sizeMeasured) ? chapters.reduce((n, c) => n + c.totalBytes, 0) : null,
  }));
  const names = new Intl.Collator(undefined, { numeric: true });
  return rows.sort((a, b) => {
    if (sort === 'size' && a.size !== b.size) return (b.size ?? -1) - (a.size ?? -1);
    if (sort === 'recent' && a.latest !== b.latest) return b.latest - a.latest;
    return names.compare(a.title, b.title) || a.id.localeCompare(b.id);
  });
}

export type Retention = 'off' | 'leave' | 'day' | 'week';
const delay = { leave: 0, day: 86_400_000, week: 7 * 86_400_000 };
interface Policy { retention: Retention; since: number }
const prefKey = (owner: string) => 'uchiyomi.remove-finished.' + owner;
const changed = 'uchiyomi-offline-retention';

export function removalPolicy(owner: string): Policy {
  try {
    const value = JSON.parse(localStorage.getItem(prefKey(owner)) ?? 'null');
    if (value && typeof value.retention === 'string' && Object.hasOwn(delay, value.retention) && Number.isSafeInteger(value.since) && value.since > 0)
      return value;
  } catch { /* A missing or inaccessible preference never enables deletion. */ }
  return { retention: 'off', since: 0 };
}

export function setRemovalPolicy(owner: string, retention: Retention) {
  if (getCurrentUser() !== owner) throw new Error('Offline download account changed');
  const previous = removalPolicy(owner);
  if (previous.retention === retention) return;
  if (retention === 'off') localStorage.removeItem(prefKey(owner));
  else localStorage.setItem(prefKey(owner), JSON.stringify({ retention, since: previous.since || Date.now() }));
  window.dispatchEvent(new Event(changed));
}

// The reader can keep several chapters open as it scrolls. Protect the account's
// copies until it unmounts, even in a hidden tab or with the network disconnected.
const readerLock = (owner: string) => 'uchiyomi.offline-reader.' + owner;

export function holdOfflineReader(owner: string, ready: () => void) {
  const controller = new AbortController();
  const { signal } = controller;
  if (!navigator.locks) ready();
  else void navigator.locks.request(readerLock(owner), { mode: 'shared', signal }, () => {
    if (signal.aborted) return;
    const closed = new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }));
    ready();
    return closed;
  }).catch(() => {
    // A browser that disallows locks must still be able to read downloads.
    if (!signal.aborted) ready();
  });
  return () => controller.abort();
}

// A fresh catalogue can still say READY after the archive disappears. The page route
// checks the file on disk and its version before looking in the image cache. HEAD
// bypasses the service worker and checks the saved archive without fetching the image.
async function stillOnServer(chapter: OfflineChapter, signal: AbortSignal, now: number) {
  const last = chapter.pages.at(-1);
  const version = last?.contentVersion;
  if (!version || last.number !== chapter.pageCount || chapter.pages.some(p => p.contentVersion !== version)) return false;
  try {
    const url = img.page(chapter.bookId, last.number, undefined, version);
    const response = await apiResponse(url + '&offlineCleanup=' + now, {
      method: 'HEAD', expectedOwnerId: chapter.userId, signal, headers: { 'Cache-Control': 'no-store' },
    });
    return response.status === 200 && !response.redirected && response.headers.get('content-type')?.startsWith('image/');
  } catch {
    return false;
  }
}

export async function removeFinishedWhenSynced(owner: string, signal: AbortSignal, now = Date.now()) {
  const { retention, since } = removalPolicy(owner);
  if (retention === 'off' || !navigator.locks || getCurrentUser() !== owner || !serverReachableHint() || signal.aborted) return 0;
  const due = (await listDownloads(owner)).filter(c => c.lastCompleted && c.lastPageAt != null &&
    c.lastPageAt >= Math.max(since, c.savedAt) && now - c.lastPageAt >= delay[retention]);
  let removed = 0;
  for (const { id, chapters } of savedSeries(due, 'recent')) {
    if (signal.aborted || getCurrentUser() !== owner) break;
    // If a server pruned the file after the download, this device may have the only copy.
    // A failed or stale progress sync also leaves the local copy available for the reader.
    let books;
    try {
      // A previous worker may still be serving ordinary book lists from its offline cache.
      // Give each check a fresh URL so an outage can never confirm an old server copy.
      books = await fetchAllBooks(id, url => api(url + '&offlineCleanup=' + now, {
        expectedOwnerId: owner, signal, headers: { 'Cache-Control': 'no-store' },
      }));
    } catch {
      // An unavailable series can't prove the local copy is safe to remove.
      continue;
    }
    // A reread keeps the completed flag. Match the server's chapter cleanup rule.
    const available = new Map(books.content.filter(book => {
      const pages = book.media?.pagesCount;
      const progress = book.readProgress;
      if (book.pruned || book.missingPages?.length || (book.media?.status && book.media.status !== 'READY')) return false;
      return book.seriesId === id && pages > 0 && progress?.completed &&
        (pages <= 1 || progress.page >= pages - 1);
    }).map(book => [book.id, book.media.pagesCount]));
    for (const chapter of chapters) {
      if (signal.aborted || getCurrentUser() !== owner) return removed;
      if (available.get(chapter.bookId) !== chapter.pageCount || !await stillOnServer(chapter, signal, now)) continue;
      // Never make a reader wait for the network. If a reader opened during the
      // checks, skip this pass instead of queuing deletion on a stale answer.
      const count = await navigator.locks.request(readerLock(owner), { ifAvailable: true }, lock => {
        const policy = removalPolicy(owner);
        if (!lock || signal.aborted || policy.since !== since || policy.retention !== retention) return null;
        return removeSavedCopies(owner, [chapter], signal);
      });
      if (count === null) return removed;
      removed += count;
    }
  }
  return removed;
}

// Only mounted outside the reader. Abort the server checks and any uncommitted
// removals immediately when a chapter opens or the active account changes.
export function watchOfflineCleanup(owner: string) {
  let controller: AbortController | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const stop = () => {
    clearTimeout(timer);
    controller?.abort();
  };
  const schedule = () => {
    stop();
    if (document.visibilityState === 'hidden' || removalPolicy(owner).retention === 'off') return;
    const { signal } = controller = new AbortController();
    let retry = 30_000;
    const run = async () => {
      try { await removeFinishedWhenSynced(owner, signal); }
      catch { /* Keep the copies until connectivity, storage, and the account are available. */ }
      // Retry briefly after reconnect while the progress outbox drains, then
      // back off. A pruned series can stay on a device for months.
      if (!signal.aborted) {
        timer = setTimeout(run, retry);
        retry = Math.min(30 * 60_000, retry * 4);
      }
    };
    timer = setTimeout(run, 1000);
  };
  const onStorage = (e: StorageEvent) => { if (!e.key || e.key === prefKey(owner)) schedule(); };
  window.addEventListener(changed, schedule);
  window.addEventListener('storage', onStorage);
  window.addEventListener('online', schedule);
  document.addEventListener('visibilitychange', schedule);
  schedule();
  return () => {
    stop();
    window.removeEventListener(changed, schedule);
    window.removeEventListener('storage', onStorage);
    window.removeEventListener('online', schedule);
    document.removeEventListener('visibilitychange', schedule);
  };
}
