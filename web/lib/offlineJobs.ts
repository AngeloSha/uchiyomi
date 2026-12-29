import { openDB, type DBSchema, type IDBPDatabase } from 'idb';
import { useSyncExternalStore } from 'react';
import { ApiError, getCurrentUser } from './api';
import { serverReachableHint } from './desktop';
import { nativeTransfers } from './native';
import { clearOfflineAttempt, downloadChapter, flushOfflineDownloadReports, invalidateDownloadedSeries, isDownloaded, offlineAttemptId } from './downloads';
import {
  DeviceDownloaderUnavailable, inspectTransfer, InvalidChapterBundle, releaseTransfer, stagedChapter, submitTransfer,
  transferStatusReader,
} from './offlineTransfer';
import { batchBytes, type ChapterBytes, DownloadRates } from './offlineDownloadProgress';

export type OfflineFailure = 'storage' | 'network' | 'transfer' | 'device' | 'import';
type Finished = (result: { id: string; saved: number; total: number; error: OfflineFailure | null }) => void;
type Control = 'pausing' | 'paused' | 'cancelling';
type State = Control | 'queued' | 'saving' | 'transferring' | 'preparing' | 'reconnecting' | 'failed';
export interface OfflineJob {
  id: string; ownerId: string; seriesId: string; seriesTitle: string; bookIds: string[];
  saved: number; state: State; pagesDone: number; pagesTotal: number;
  received: number; totalBytes: number | null; bytesPerSecond: number | null; error: OfflineFailure | null;
}
interface Chapter extends ChapterBytes {
  bookId: string; handle: string; submitted: boolean; problem?: OfflineFailure | 'corrupt'; importRetries?: number;
}
interface Batch {
  id: string; ownerId: string; seriesId: string; seriesTitle: string; chapters: Chapter[];
  error: OfflineFailure | null; control?: Control;
  // Older web-only batches have no flag or transfer handles. Keep those on the browser path.
  foreground?: boolean;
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
    .map(bookId => ({ bookId, saved: false, handle: offlineAttemptId(), submitted: false }));
  if (chapters.length) await tx.store.add({ id: offlineAttemptId(), ownerId, seriesId, seriesTitle, chapters,
    foreground: !nativeTransfers(), error: null });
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

// Use this fallback only for existing transfers. Submission still requires
// a complete preflight so an ambiguous reply cannot start another download.
async function existingTransfers(owner: string, chapters: Chapter[]) {
  if (nativeTransfers()?.batchStatus === true) {
    try {
      const inspect = await transferStatusReader(owner, chapters.map(c => c.handle));
      return { inspect, individual: false };
    } catch (error) {
      if (!(error instanceof DeviceDownloaderUnavailable) || readerIsHidden()) throw error;
    }
  }
  return { inspect: (id: string) => inspectTransfer(owner, id), individual: true };
}

// Under the same job lock as advance(). Ready bundles can resume offline.
// A partial native transfer restarts under a new handle so late delegate
// callbacks from the cancelled task cannot affect its replacement.
async function settleNativeControl(db: IDBPDatabase<JobsDB>, batch: Batch) {
  const owner = batch.ownerId;
  const cancelling = batch.control === 'cancelling';
  // Cancellation can release a handle directly, even if a submission reply was lost.
  const transfers = cancelling ? null : await existingTransfers(owner, batch.chapters.filter(c => !c.saved));
  for (const chapter of batch.chapters) {
    if (chapter.saved) continue;
    requireOwner(owner);
    await clearOfflineAttempt(chapter.bookId, owner, chapter.handle);
    const status = await transfers?.inspect(chapter.handle);
    if (status?.state === 'ready') {
      chapter.submitted = true;
      continue;
    }
    if (cancelling || status) await releaseTransfer(owner, chapter.handle);
    chapter.handle = offlineAttemptId();
    chapter.submitted = false;
    delete chapter.received;
    delete chapter.expected;
  }
  requireOwner(owner);
  const tx = db.transaction('jobs', 'readwrite');
  const latest = await tx.store.get(batch.id);
  if (latest?.control !== batch.control || latest?.ownerId !== owner || latest.lease?.token !== batch.lease?.token) return;
  requireOwner(owner);
  if (cancelling) await tx.store.delete(batch.id);
  else await tx.store.put({ ...batch, lease: latest.lease, control: 'paused' });
  await tx.done;
}

// The foreground worker writes one chapter at a time. If the tab was closed, any
// unpublished bytes can only belong to the first unfinished chapter of this batch.
async function settleControl(db: IDBPDatabase<JobsDB>, batch: Batch) {
  if (batch.foreground === false) {
    const row = await db.get('jobs', batch.id);
    if (!row?.control || row.control === 'paused' || row.ownerId !== batch.ownerId || row.lease?.token !== batch.lease?.token) return;
    return settleNativeControl(db, row);
  }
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
  const pending = await db.get('jobs', jobId);
  if (pending?.foreground === false && pending.ownerId === ownerId && pending.error) {
    // Serialize native cleanup with any last checkpoint or retry on the same job.
    await exclusive(pending, () => {}, async (db, row) => {
      if (!row.error || row.ownerId !== ownerId) return;
      requireOwner(ownerId);
      const remaining = row.chapters.filter(c => !c.saved);
      // Readers before automatic reconnection marked an accepted batch as failed
      // after 30 seconds. Resume observation by handle, even if the batch POST is
      // still failing. No new ticket or deletion is needed to check these files.
      if (!dismiss && row.error === 'device' && handedOff(row)) {
        row.error = null;
        await db.put('jobs', row);
        if (current?.owner === ownerId) current.changed();
        return;
      }
      const inspect = await transferStatusReader(ownerId, dismiss ? [] : remaining.filter(c => c.submitted).map(c => c.handle));
      for (const chapter of remaining) {
        // Preserve healthy files and outstanding transfers on retry. Corrupt files need a new copy.
        const status = chapter.submitted && !dismiss ? await inspect(chapter.handle) : null;
        const keep = status && status.state !== 'failed' && chapter.problem !== 'corrupt';
        if (!keep) {
          await clearOfflineAttempt(chapter.bookId, ownerId, chapter.handle);
          // A lost submission reply leaves submitted false even if iOS accepted the handle.
          if (chapter.submitted || dismiss) await releaseTransfer(ownerId, chapter.handle);
          chapter.submitted = false;
          delete chapter.received;
          delete chapter.expected;
        }
      }
      requireOwner(ownerId);
      if (dismiss) await db.delete('jobs', jobId);
      else {
        row.error = null;
        for (const chapter of row.chapters) {
          delete chapter.problem;
          delete chapter.importRetries;
        }
        await db.put('jobs', row);
      }
      if (current?.owner === ownerId) current.changed();
    }, true);
    return;
  }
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

async function exclusive(job: Batch, interrupt: () => void, run: (db: IDBPDatabase<JobsDB>, batch: Batch) => Promise<void>, wait = false) {
  const db = await database();
  if (navigator.locks) {
    return navigator.locks.request('uchiyomi-offline-' + job.id, { ifAvailable: !wait }, async lock => {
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

function classify(error: unknown, usesServer: boolean): OfflineFailure {
  if (error instanceof DOMException && error.name === 'QuotaExceededError') return 'storage';
  if (error instanceof DeviceDownloaderUnavailable) return 'device';
  if (usesServer && (!serverReachableHint() || error instanceof TypeError || (error instanceof ApiError && error.status >= 500))) return 'network';
  return 'transfer';
}

// WebKit can interrupt a local IndexedDB transaction across suspension. Retry only
// the import of an already downloaded file; quota and validation errors need action.
function isInterruptedImport(error: unknown) {
  return error instanceof DOMException && ['UnknownError', 'AbortError', 'TransactionInactiveError'].includes(error.name);
}

function isControlled(state: State) {
  return state === 'paused' || state === 'pausing' || state === 'cancelling';
}

function readerIsHidden() { return document.visibilityState === 'hidden'; }

function handedOff(batch: Batch) {
  return batch.foreground === false && batch.chapters.some(c => !c.saved && c.submitted && !c.problem)
    && batch.chapters.every(c => c.saved || c.submitted || c.problem);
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
  // Give the reader's on-device connection time to recover after unlock. Only count time
  // spent trying in the foreground; suspending the reader doesn't cancel URLSession.
  private reconnectSince = new Map<string, number>();
  private pollFrom = new Map<string, number>();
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
    this.reconnectSince.delete(id);
    this.pollFrom.delete(id);
    if (notify) this.channel?.postMessage({ owner: this.owner, interrupt: id });
  }
  resetAfterVisibilityChange() {
    this.reconnectSince.clear();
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
      for (const id of this.reconnectSince.keys()) if (!ids.has(id)) this.reconnectSince.delete(id);
      for (const id of this.pollFrom.keys()) if (!ids.has(id)) this.pollFrom.delete(id);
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
      // Native bundles can finish importing without the server. Browser-only queues wait for online.
      else if (!unavailable && (serverReachableHint() || nativeTransfers())
          && view.some(job => !job.error && job.state !== 'paused')) {
        const recovering = view.every(job => job.error || job.state === 'paused' || job.state === 'reconnecting');
        this.timer = setTimeout(this.wake, recovering ? 5000 : 1500);
      }
    });
  };
  private async process() {
    for (const row of await this.refresh()) {
      if (!this.active) return;
      if (row.error || row.control === 'paused') continue;
      // A stop request and imports from the device can both settle offline.
      if (!row.control && !serverReachableHint() && row.foreground !== false) continue;
      await exclusive(row, () => this.interrupt(row.id, false), async (db, batch) => {
        if (!this.active || batch.error || batch.ownerId !== this.owner || batch.control === 'paused') return;
        const controller = new AbortController();
        this.activeRequest = { id: batch.id, controller };
        try {
          if (!batch.control) {
            if (batch.foreground === false) {
              if (readerIsHidden() && this.reconnectSince.has(row.id)) return;
              await this.advanceNative(db, batch, controller.signal);
              this.reconnectSince.delete(row.id);
            } else await this.advance(db, batch, controller.signal);
          }
        } catch (error) {
          if (!this.active || controller.signal.aborted) return;
          if (error instanceof DeviceDownloaderUnavailable) {
            const now = performance.now();
            const since = this.reconnectSince.get(row.id) ?? now;
            this.reconnectSince.set(row.id, since);
            // A lost status response says nothing about progress in URLSession.
            // Only a confirmed failure should end monitoring of accepted transfers.
            if (readerIsHidden() || handedOff(batch) || now - since < 30_000) {
              this.update(row.id, { state: 'reconnecting', pagesDone: 0, pagesTotal: 0,
                ...batchBytes(batch.chapters), bytesPerSecond: null });
              return;
            }
            this.reconnectSince.delete(row.id);
          }
          batch.error = classify(error, batch.foreground !== false);
          this.interrupt(batch.id, false);
          if (!await checkpoint(db, batch)) return;
          await this.refresh();
          this.finished(batch);
          if (this.active) this.channel?.postMessage({ owner: this.owner });
        } finally {
          this.activeRequest = undefined;
          // Finish a stop under this job's lock, before another batch can block the worker.
          if (this.active && !batch.error && (batch.control || controller.signal.aborted)) {
            try { await settleControl(db, batch); }
            catch (error) {
              // A suspended gateway may take a moment to accept a pending pause or cancellation.
              if (error instanceof DeviceDownloaderUnavailable) return;
              throw error;
            }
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

  private async advanceNative(db: IDBPDatabase<JobsDB>, batch: Batch, signal: AbortSignal) {
    const owner = this.owner;
    const rates = this.rates.get(batch.id) ?? new DownloadRates();
    this.rates.set(batch.id, rates);
    const progress = (state: State, pagesDone = 0, pagesTotal = 0) => this.update(batch.id, {
      state, pagesDone, pagesTotal, ...batchBytes(batch.chapters),
      bytesPerSecond: state === 'preparing' ? null : rates.recent(performance.now()),
    });
    const save = async (chaptersChanged = false) => {
      if (!await checkpoint(db, batch)) return;
      if (this.active) { await this.refresh(); if (this.active) this.channel?.postMessage({ owner, chaptersChanged }); }
    };
    {
      // Hand over every selected chapter before waiting for any transfer to finish.
      const waiting = batch.chapters.filter(c => !c.submitted && !c.saved && !c.problem);
      const inspect = await transferStatusReader(owner, waiting.map(c => c.handle));
      for (let i = 0; i < waiting.length && !batch.foreground; i += 4) {
        if (!this.active || batch.control || signal.aborted) return;
        const outcomes = await Promise.allSettled(waiting.slice(i, i + 4).map(async c => {
          // Recover a lost acknowledgement first. Even a chapter saved by another
          // writer needs its native file released by the normal completion path.
          if (await inspect(c.handle)) { c.submitted = true; return; }
          if (await isDownloaded(c.bookId, owner)) { c.saved = true; c.received = 0; return; }
          if (!serverReachableHint()) return;
          await submitTransfer(owner, c.bookId, c.handle, signal);
          rates.observe(c.handle, 0, performance.now());
          c.submitted = true;
        }));
        if (signal.aborted) return;
        const rejected = outcomes.filter(r => r.status === 'rejected');
        if (rejected.length) {
          // One missing book can also return 404. Never abandon a sibling whose
          // device POST may have succeeded before its response was interrupted.
          const unsupported = rejected.every(({ reason }) => reason instanceof ApiError && [404, 405].includes(reason.status));
          if (unsupported && !batch.chapters.some(c => c.submitted || c.problem)) {
            batch.foreground = true;
          } else {
            // Jobs already handed to iOS can still finish and be imported without a connection.
            outcomes.forEach((result, n) => {
              if (result.status === 'rejected' && !(result.reason instanceof DeviceDownloaderUnavailable))
                waiting[i + n].problem = classify(result.reason, true);
            });
          }
        }
        await save();
        // Keep successful submissions from this group. A lost POST response is reconciled
        // by inspecting the same handle next time, before requesting another ticket.
        const disconnected = outcomes.find(r => r.status === 'rejected' && r.reason instanceof DeviceDownloaderUnavailable);
        if (!batch.foreground && disconnected?.status === 'rejected') throw disconnected.reason;
      }
    }
    if (!this.active || signal.aborted || batch.control) return;
    if (batch.foreground) {
      if (serverReachableHint()) await this.advance(db, batch, signal);
      return;
    }
    const outstanding = batch.chapters.filter(c => c.submitted && !c.saved && !c.problem);
    const { inspect, individual } = await existingTransfers(owner, outstanding);
    // Bound individual checks on older wrappers and during recovery. Rotate
    // the first handle too so a broken record cannot starve later chapters.
    let checking = outstanding;
    if (outstanding.length && (individual || this.pollFrom.has(batch.id))) {
      const start = (this.pollFrom.get(batch.id) ?? 0) % outstanding.length;
      checking = [...outstanding.slice(start), ...outstanding.slice(0, start)];
      if (individual) {
        checking = checking.slice(0, 16);
        this.pollFrom.set(batch.id, start + checking.length);
      } else this.pollFrom.delete(batch.id);
    }
    let disconnected: DeviceDownloaderUnavailable | undefined;
    let misses = 0;
    let pending = false;
    let bytesChanged = false;
    for (const c of checking) {
      if (!this.active || batch.control || signal.aborted) return;
      try {
        if (!await isDownloaded(c.bookId, owner)) {
          const status = await inspect(c.handle);
          if (!status || status.state === 'failed') throw new Error('Background transfer interrupted');
          const received = Math.max(c.received ?? 0, status.received);
          const expected = status.total ?? c.expected;
          if (received !== c.received || expected !== c.expected) bytesChanged = true;
          c.received = received;
          c.expected = expected;
          rates.observe(c.handle, status.received, performance.now());
          if (status.state !== 'ready') {
            misses = 0;
            pending = true;
            continue;
          }
          rates.finish(c.handle);
          progress('preparing');
          // iOS continues transferring while the reader is suspended. Import the file
          // when WebKit can open a fresh transaction, using the same handle on every try.
          if (readerIsHidden()) continue;
          const source = await stagedChapter(owner, c.bookId, batch.seriesId, c.handle);
          try {
            await downloadChapter(c.bookId, (p, n) => progress('preparing', p, n), owner,
                { source, attempt: c.handle, signal, ifMissing: true });
          } catch (error) {
            if (signal.aborted) return;
            if (!isInterruptedImport(error)) throw error;
            if (!this.active) return;
            if (!readerIsHidden()) {
              if ((c.importRetries ?? 0) >= 3) c.problem = 'import';
              else c.importRetries = (c.importRetries ?? 0) + 1;
              await save();
            }
            continue;
          }
        }
        if (!this.active) return;
        rates.finish(c.handle);
        // The committed chapter makes replay after a crash idempotent.
        if (c.submitted) { await releaseTransfer(owner, c.handle); c.submitted = false; }
        c.saved = true;
        c.received ??= 0;
        await save(true);
        misses = 0;
        bytesChanged = false;
      } catch (error) {
        rates.finish(c.handle);
        if (!this.active || signal.aborted) return;
        if (error instanceof DeviceDownloaderUnavailable) {
          disconnected = error;
          if (readerIsHidden() || ++misses >= 2) {
            this.pollFrom.set(batch.id, outstanding.indexOf(c) + 1);
            break;
          }
          continue;
        }
        const reason = classify(error, false);
        if (reason === 'storage') throw error;
        c.problem = error instanceof InvalidChapterBundle ? 'corrupt' : reason;
        await save();
        bytesChanged = false;
      }
    }
    if (batch.control || signal.aborted) return;
    if (disconnected && !pending) {
      if (bytesChanged) await save();
      throw disconnected;
    }
    if (pending) {
      progress('transferring');
      // Checkpoint one poll at a time, retaining completed and unsampled transfers across tabs or relaunch.
      if (bytesChanged) await checkpoint(db, batch);
    }
    if (batch.chapters.some(c => !c.saved && !c.problem)) return;
    const failed = batch.chapters.find(c => c.problem);
    if (failed?.problem) {
      batch.error = failed.problem === 'corrupt' ? 'transfer' : failed.problem;
      await save();
      if (!batch.control) this.finished(batch);
    }
    else if (batch.chapters.every(c => c.saved)) {
      if (!this.active || !await checkpoint(db, batch, true)) return;
      this.finished(batch);
      if (this.active) { await this.refresh(); if (this.active) this.channel?.postMessage({ owner }); }
    }
  }
}

export function startOfflineWorker(owner: string, onFinished?: Finished) {
  current?.stop();
  const worker = new Worker(owner, onFinished);
  current = worker;
  publish(empty);
  const resume = () => {
    worker.wake();
    if (worker.active && nativeTransfers() && !readerIsHidden() && serverReachableHint())
      void flushOfflineDownloadReports(owner).catch(() => {});
  };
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
