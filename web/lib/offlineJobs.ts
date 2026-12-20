import { openDB, type DBSchema, type IDBPDatabase } from 'idb';
import { useSyncExternalStore } from 'react';
import { ApiError, getCurrentUser } from './api';
import { serverReachableHint } from './desktop';
import { clearOfflineAttempt, downloadChapter, invalidateDownloadedSeries, offlineAttemptId } from './downloads';
import { batchBytes, type ChapterBytes, DownloadRates } from './offlineDownloadProgress';

export type OfflineFailure = 'storage' | 'network' | 'transfer';
type Finished = (result: { id: string; saved: number; total: number; error: OfflineFailure | null }) => void;
type Control = 'pausing' | 'paused' | 'cancelling';
type State = Control | 'queued' | 'saving' | 'failed';
export interface OfflineJob {
  id: string; ownerId: string; seriesId: string; seriesTitle: string; bookIds: string[];
  saved: number; state: State; pagesDone: number; pagesTotal: number;
  received: number; totalBytes: number | null; bytesPerSecond: number | null; error: OfflineFailure | null;
}
interface Chapter extends ChapterBytes {
  bookId: string;
}
interface Batch {
  id: string; ownerId: string; seriesId: string; seriesTitle: string; chapters: Chapter[];
  error: OfflineFailure | null; control?: Control;
  lease?: { token: string; expires: number };
}
interface JobsDB extends DBSchema {
  jobs: { key: string; value: Batch; indexes: { owner: string } };
}
let opening: Promise<IDBPDatabase<JobsDB>> | undefined;
function database() {
  // Keep jobs separate so existing tabs and service workers can keep the chapter database open.
  return opening ??= openDB<JobsDB>('uchiyomi-offline-jobs', 1, {
    terminated() { opening = undefined; },
    upgrade(db) { db.createObjectStore('jobs', { keyPath: 'id' }).createIndex('owner', 'ownerId'); },
  }).catch(error => { opening = undefined; throw error; });
}

const empty: OfflineJob[] = [];
const listeners = new Set<() => void>();
const subscribe = (fn: () => void) => { listeners.add(fn); return () => { listeners.delete(fn); }; };
let view: OfflineJob[] = empty;
let current: Worker | undefined;
export function useOfflineJobs(ownerId: string | null) {
  return useSyncExternalStore(subscribe, () => ownerId && current?.owner === ownerId && getCurrentUser() === ownerId ? view : empty, () => empty);
}
const isOwner = (owner: string) => owner === getCurrentUser();
function requireOwner(owner: string) { if (!isOwner(owner)) throw new Error('Offline download account changed'); }

function publish(jobs: OfflineJob[]) {
  view = jobs;
  listeners.forEach(fn => fn());
}
type Detail = Pick<OfflineJob, 'state' | 'pagesDone' | 'pagesTotal' | 'received' | 'totalBytes' | 'bytesPerSecond'>;
function summary(batch: Batch, detail?: Detail): OfflineJob {
  if (batch.control || batch.error) detail = undefined;
  return { id: batch.id, ownerId: batch.ownerId, seriesId: batch.seriesId, seriesTitle: batch.seriesTitle,
    bookIds: batch.chapters.map(c => c.bookId), saved: batch.chapters.filter(c => c.saved).length,
    pagesDone: 0, pagesTotal: 0, ...batchBytes(batch.chapters), ...detail,
    bytesPerSecond: detail?.bytesPerSecond ?? null,
    state: batch.control ?? (batch.error ? 'failed' : detail?.state ?? 'queued'), error: batch.error };
}

function reservedBookIds(batches: Batch[]) {
  return new Set(batches.flatMap(b => b.chapters.map(c => c.bookId)));
}

// Read every outstanding batch, independent of the worker or this tab's progress snapshot.
export async function reservedOfflineBookIds(ownerId: string): Promise<ReadonlySet<string>> {
  requireOwner(ownerId);
  const db = await database();
  const batches = await db.getAllFromIndex('jobs', 'owner', ownerId);
  requireOwner(ownerId);
  return reservedBookIds(batches);
}

export async function queueOfflineChapters(ownerId: string, seriesId: string, seriesTitle: string, bookIds: string[]) {
  requireOwner(ownerId);
  const db = await database();
  const tx = db.transaction('jobs', 'readwrite');
  const batches = await tx.store.index('owner').getAll(ownerId);
  requireOwner(ownerId);
  // One transaction keeps repeated taps and separate tabs from scheduling the same chapter twice.
  const scheduled = reservedBookIds(batches);
  const chapters = [...new Set(bookIds)].filter(id => !scheduled.has(id))
    .map(bookId => ({ bookId, saved: false }));
  if (chapters.length) await tx.store.add({ id: offlineAttemptId(), ownerId, seriesId, seriesTitle, chapters, error: null });
  await tx.done;
  if (current?.owner === ownerId) current.changed();
}

// A stop request must survive a reload, even if the tab saving a chapter holds
// the job lock. Store it first and let the lock holder finish its atomic commit.
export async function controlOfflineJob(owner: string, id: string, action: 'pause' | 'resume' | 'cancel') {
  requireOwner(owner);
  const db = await database();
  const tx = db.transaction('jobs', 'readwrite');
  const row = await tx.store.get(id);
  requireOwner(owner);
  if (!row || row.ownerId !== owner || row.error || row.control === 'cancelling') return;
  if (action === 'resume') {
    if (row.control !== 'paused') return;
    delete row.control;
  } else {
    if (action === 'pause' && row.control) return;
    row.control = action === 'pause' ? 'pausing' : 'cancelling';
  }
  await tx.store.put(row);
  await tx.done;
  if (current?.owner !== owner || !isOwner(owner)) return;
  if (action !== 'resume') current.interrupt(id);
  current.changed();
}

// The worker may be saving a checkpoint while another tab requests a pause.
// Never resurrect a removed job or overwrite the newer request.
async function checkpoint(db: IDBPDatabase<JobsDB>, batch: Batch, complete = false) {
  const tx = db.transaction('jobs', 'readwrite');
  const stored = await tx.store.get(batch.id);
  requireOwner(batch.ownerId);
  if (!stored || stored.ownerId !== batch.ownerId || stored.error || stored.control === 'paused'
      || stored.lease?.token !== batch.lease?.token) return false;
  batch.control = stored.control;
  if (batch.control) batch.error = null;
  if (complete && !batch.control) await tx.store.delete(batch.id);
  else await tx.store.put({ ...batch, lease: stored.lease });
  await tx.done;
  return !batch.control;
}

// The foreground worker writes one chapter at a time. If the tab was closed, any
// unpublished bytes can only belong to the first unfinished chapter of this batch.
async function settleControl(db: IDBPDatabase<JobsDB>, batch: Batch) {
  const pending = batch.chapters.find(c => !c.saved);
  if (pending) await clearOfflineAttempt(pending.bookId, batch.ownerId, batch.lease?.token ?? batch.id);
  const tx = db.transaction('jobs', 'readwrite');
  const row = await tx.store.get(batch.id);
  requireOwner(batch.ownerId);
  // An abort can arrive before the next checkpoint, and Cancel can supersede Pause.
  if (!row || row.ownerId !== batch.ownerId || row.lease?.token !== batch.lease?.token) return;
  if (!row.control || row.control === 'paused') return;
  if (row.control === 'cancelling') await tx.store.delete(row.id);
  else await tx.store.put({ ...row, control: 'paused' });
  await tx.done;
}

async function editFailed(ownerId: string, jobId: string, dismiss: boolean) {
  requireOwner(ownerId);
  const db = await database();
  const tx = db.transaction('jobs', 'readwrite');
  const row = await tx.store.get(jobId);
  requireOwner(ownerId);
  if (!row?.error || row.ownerId !== ownerId) return;
  if (dismiss) await tx.store.delete(jobId);
  else {
    // Retrying starts the unfinished chapter from scratch.
    for (const chapter of row.chapters) if (!chapter.saved) {
      delete chapter.received;
      delete chapter.expected;
    }
    await tx.store.put({ ...row, error: null });
  }
  await tx.done;
  if (current?.owner === ownerId) current.changed();
}
export const retryOfflineJob = (owner: string, id: string) => editFailed(owner, id, false);
export const dismissOfflineJob = (owner: string, id: string) => editFailed(owner, id, true);

// On a local HTTP origin Web Locks are unavailable. Claim the job in a single
// read/write transaction instead. A crashed tab stops renewing, so another tab can
// take over. Late writes from the old tab must still match the token in checkpoint.
async function lease(db: IDBPDatabase<JobsDB>, job: Batch, token: string, action: 'claim' | 'renew' | 'release') {
  const tx = db.transaction('jobs', 'readwrite');
  const row = await tx.store.get(job.id);
  if (!row || row.ownerId !== job.ownerId) return;
  if (action === 'claim' ? (row.lease?.expires ?? 0) > Date.now() : row.lease?.token !== token) return;
  if (action === 'release') delete row.lease;
  else row.lease = { token, expires: Date.now() + 30_000 };
  await tx.store.put(row);
  await tx.done;
  return row;
}

async function exclusive(job: Batch, interrupt: () => void, run: (db: IDBPDatabase<JobsDB>, batch: Batch) => Promise<void>) {
  const db = await database();
  if (navigator.locks) {
    return navigator.locks.request('uchiyomi-offline-' + job.id, { ifAvailable: true }, async lock => {
      if (!lock) return;
      const batch = await db.get('jobs', job.id);
      if (batch) await run(db, batch);
    });
  }
  const token = offlineAttemptId();
  const batch = await lease(db, job, token, 'claim');
  if (!batch) return;
  const timer = setInterval(() => {
    void lease(db, job, token, 'renew').then(row => { if (!row) interrupt(); }, interrupt);
  }, 10_000);
  try {
    const pending = batch.chapters.find(c => !c.saved);
    if (job.lease && pending) await clearOfflineAttempt(pending.bookId, job.ownerId, job.lease.token);
    await run(db, batch);
  } finally {
    clearInterval(timer);
    await lease(db, job, token, 'release');
  }
}

function classify(error: unknown): OfflineFailure {
  if (error instanceof DOMException && error.name === 'QuotaExceededError') return 'storage';
  if (!serverReachableHint() || error instanceof TypeError || (error instanceof ApiError && error.status >= 500)) return 'network';
  return 'transfer';
}

function isControlled(state: State) {
  return state === 'paused' || state === 'pausing' || state === 'cancelling';
}

class Worker {
  readonly channel: BroadcastChannel | null;
  private running = false;
  private activeRequest?: { id: string; controller: AbortController };
  private again = false;
  private timer?: ReturnType<typeof setTimeout>;
  private foregroundRateTimer?: ReturnType<typeof setInterval>;
  private build = 0;
  private details = new Map<string, Detail>();
  private rates = new Map<string, DownloadRates>();
  constructor(readonly owner: string, private readonly onFinished?: Finished) {
    this.channel = typeof BroadcastChannel === 'undefined' ? null : new BroadcastChannel('uchiyomi-offline-jobs');
    if (this.channel) this.channel.onmessage = event => {
      if (event.data?.owner !== owner) return;
      if (event.data.interrupt) this.interrupt(event.data.interrupt, false);
      if (event.data.chaptersChanged) invalidateDownloadedSeries();
      if (event.data.detail && event.data.id) {
        this.update(event.data.id, event.data.detail, false);
      } else this.changed(false);
    };
  }
  get active() { return current === this && isOwner(this.owner); }
  stop() {
    this.activeRequest?.controller.abort();
    clearTimeout(this.timer);
    clearInterval(this.foregroundRateTimer);
    this.channel?.close();
  }
  interrupt(id: string, notify = true) {
    if (this.activeRequest?.id === id) this.activeRequest.controller.abort();
    this.details.delete(id);
    this.rates.delete(id);
    if (notify) this.channel?.postMessage({ owner: this.owner, interrupt: id });
  }
  resetAfterVisibilityChange() {
    for (const rates of this.rates.values()) rates.reset();
    for (const [id, detail] of this.details) {
      if (detail.bytesPerSecond != null) this.update(id, { ...detail, bytesPerSecond: null }, false);
    }
  }
  private finished(batch: Batch) {
    if (this.active) this.onFinished?.({ id: batch.id, saved: batch.chapters.filter(c => c.saved).length,
      total: batch.chapters.length, error: batch.error });
  }
  changed(notify = true) {
    if (!this.active) return;
    if (notify) this.channel?.postMessage({ owner: this.owner });
    if (this.running) void this.refresh().catch(() => {});
    this.wake();
  }
  update(id: string, detail: Detail, notify = true) {
    if (!this.active) return;
    this.details.set(id, detail);
    publish(view.map(job => job.id === id && !job.error && !isControlled(job.state) ? { ...job, ...detail } : job));
    if (notify) this.channel?.postMessage({ owner: this.owner, id, detail });
  }
  async refresh() {
    const version = ++this.build;
    const db = await database();
    const rows = await db.getAllFromIndex('jobs', 'owner', this.owner);
    if (this.active && version === this.build) {
      const ids = new Set(rows.map(r => r.id));
      for (const id of this.details.keys()) if (!ids.has(id)) this.details.delete(id);
      for (const id of this.rates.keys()) if (!ids.has(id)) this.rates.delete(id);
      publish(rows.map(r => summary(r, this.details.get(r.id))));
    }
    return rows;
  }
  wake = () => {
    if (!this.active) return;
    if (this.running) { this.again = true; return; }
    clearTimeout(this.timer);
    this.running = true;
    let unavailable = false;
    void this.process().catch(() => { unavailable = true; }).finally(() => {
      this.running = false;
      if (!this.active) return;
      if (this.again) { this.again = false; this.wake(); }
      // No poll while the device is offline: nothing can start, and the `online` listener wakes the worker.
      else if (!unavailable && serverReachableHint() && view.some(job => !job.error && job.state !== 'paused')) {
        // Another tab may hold the lock and close without broadcasting completion.
        this.timer = setTimeout(this.wake, 1500);
      }
    });
  };
  private async process() {
    for (const row of await this.refresh()) {
      if (!this.active) return;
      if (row.error || row.control === 'paused') continue;
      // ⚠️ Opening the app with no connection must leave the queue waiting, not fail it: every batch would turn into
      // "The connection to the server failed" with a toast each, and need Retry by hand once the network is back.
      // A stop request still settles offline (it only touches this device), so only a download waits for `online`.
      if (!row.control && !serverReachableHint()) continue;
      await exclusive(row, () => this.interrupt(row.id, false), async (db, batch) => {
        if (!this.active || batch.error || batch.ownerId !== this.owner || batch.control === 'paused') return;
        const controller = new AbortController();
        this.activeRequest = { id: batch.id, controller };
        try {
          if (!batch.control) await this.advance(db, batch, controller.signal);
        } catch (error) {
          if (!this.active || controller.signal.aborted) return;
          batch.error = classify(error);
          this.interrupt(batch.id, false);
          if (!await checkpoint(db, batch)) return;
          await this.refresh();
          this.finished(batch);
          if (this.active) this.channel?.postMessage({ owner: this.owner });
        } finally {
          this.activeRequest = undefined;
          // Finish a stop under this job's lock, before another batch can block the worker.
          if (this.active && !batch.error && (batch.control || controller.signal.aborted)) {
            await settleControl(db, batch);
            if (this.active) {
              this.interrupt(batch.id, false);
              await this.refresh();
              if (this.active) this.channel?.postMessage({ owner: this.owner });
            }
          }
        }
      });
    }
  }

  private async downloadForeground(batch: Batch, chapter: Chapter, rates: DownloadRates, signal: AbortSignal, onPages: (done: number, total: number) => void) {
    const { id } = batch;
    // The main polling loop waits for this download. Keep its rate current even when a page
    // receives nothing for a while, when there are no chunk events to refresh the display.
    const timer = this.foregroundRateTimer = setInterval(() => {
      const detail = this.details.get(id);
      if (!this.active || !detail?.pagesTotal) return;
      const now = performance.now();
      rates.observe(chapter.bookId, chapter.received ?? 0, now);
      const bytesPerSecond = rates.recent(now);
      if (detail.bytesPerSecond !== bytesPerSecond) this.update(id, { ...detail, bytesPerSecond });
    }, 1000);
    try {
      await downloadChapter(chapter.bookId, (p, n, received, expected) => {
        if (signal.aborted) return;
        chapter.received = received;
        chapter.expected = expected;
        rates.observe(chapter.bookId, received, performance.now());
        onPages(p, n);
      }, this.owner, { ifMissing: true, attempt: batch.lease?.token ?? id, signal });
    } finally { clearInterval(timer); this.foregroundRateTimer = undefined; }
  }

  private async advance(db: IDBPDatabase<JobsDB>, batch: Batch, signal: AbortSignal) {
    const owner = this.owner;
    const rates = this.rates.get(batch.id) ?? new DownloadRates();
    this.rates.set(batch.id, rates);
    const progress = (pagesDone = 0, pagesTotal = 0) => this.update(batch.id, {
      state: 'saving', pagesDone, pagesTotal, ...batchBytes(batch.chapters),
      bytesPerSecond: rates.recent(performance.now()),
    });
    for (const chapter of batch.chapters) {
      if (!this.active || signal.aborted) return;
      if (chapter.saved) continue;
      chapter.received = 0;
      delete chapter.expected;
      progress();
      await this.downloadForeground(batch, chapter, rates, signal, progress);
      rates.finish(chapter.bookId);
      chapter.saved = true;
      if (!this.active || !await checkpoint(db, batch)) return;
      await this.refresh();
      if (this.active) this.channel?.postMessage({ owner, chaptersChanged: true });
    }
    if (!this.active || signal.aborted) return;
    if (!await checkpoint(db, batch, true)) return;
    this.finished(batch);
    if (this.active) {
      await this.refresh();
      if (this.active) this.channel?.postMessage({ owner });
    }
  }
}

export function startOfflineWorker(owner: string, onFinished?: Finished) {
  current?.stop();
  const worker = new Worker(owner, onFinished);
  current = worker;
  publish(empty);
  const resume = worker.wake;
  const visibilityChanged = () => { worker.resetAfterVisibilityChange(); resume(); };
  resume();
  window.addEventListener('online', resume);
  document.addEventListener('visibilitychange', visibilityChanged);
  return () => {
    window.removeEventListener('online', resume);
    document.removeEventListener('visibilitychange', visibilityChanged);
    worker.stop();
    if (current === worker) { current = undefined; publish(empty); }
  };
}
