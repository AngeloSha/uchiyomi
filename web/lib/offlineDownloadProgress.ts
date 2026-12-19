/** Chapters without manifests have no known length. Already-cached copies add no network bytes. */
export interface ChapterBytes {
  received?: number;
  expected?: number;
  saved: boolean;
}

export function batchBytes(chapters: ChapterBytes[]) {
  let received = 0;
  let totalBytes: number | null = 0;
  for (const chapter of chapters) {
    const bytes = chapter.received ?? 0;
    received += bytes;
    const expected = chapter.saved ? chapter.received : chapter.expected;
    if (expected == null || expected < bytes) totalBytes = null;
    else if (totalBytes !== null) totalBytes += expected;
  }
  return { received, totalBytes };
}

const rateWindowMs = 5000;

/** Count newly observed bytes over a short shared window. Consecutive small chapters still
 * contribute after finishing, and a first observation after relaunch is only a baseline. */
export class DownloadRates {
  private readings = new Map<string, { bytes: number; time: number }>();
  private intervals: { bytes: number; start: number; end: number }[] = [];
  private start: number | null = null;
  private lastObservation: number | null = null;

  observe(handle: string, bytes: number, now: number) {
    this.start ??= now;
    const previous = this.readings.get(handle);
    this.readings.set(handle, { bytes, time: now });
    if (previous && bytes >= previous.bytes) {
      this.lastObservation = now;
      if (bytes > previous.bytes) this.intervals.push({ bytes: bytes - previous.bytes, start: previous.time, end: now });
    }
  }

  finish(handle: string) { this.readings.delete(handle); }

  reset() {
    this.readings.clear();
    this.intervals = [];
    this.start = this.lastObservation = null;
  }

  recent(now: number) {
    if (this.start === null || this.lastObservation === null || now - this.lastObservation > rateWindowMs) return null;
    const start = Math.max(this.start, now - rateWindowMs);
    if (now - start < 1000) return null;
    this.intervals = this.intervals.filter(sample => sample.end >= start);
    let bytes = 0;
    for (const sample of this.intervals) {
      // When a large queue takes longer than one window to poll, apportion the delta to its
      // observation interval instead of treating the whole difference as a single burst.
      bytes += sample.start >= start ? sample.bytes : sample.bytes * (sample.end - start) / (sample.end - sample.start);
    }
    return bytes * 1000 / (now - start);
  }
}
