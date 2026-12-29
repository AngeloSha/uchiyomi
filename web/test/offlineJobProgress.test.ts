import test from 'node:test';
import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { OfflineJobProgress } from '../components/OfflineJobProgress';
import type { OfflineJob } from '../lib/offlineJobs';

const batch: OfflineJob = {
  id: 'batch', ownerId: 'owner', seriesId: 'series', seriesTitle: 'Test Series',
  bookIds: ['a', 'b', 'c', 'd'], saved: 0, state: 'queued', error: null,
  pagesDone: 0, pagesTotal: 0, received: 0, totalBytes: null, bytesPerSecond: null,
};

function render(details: Partial<OfflineJob> = {}) {
  const job = { ...batch, ...details };
  const html = renderToStaticMarkup(createElement(OfflineJobProgress, {
    job, onRetry() {}, onDismiss() {}, onControl() {},
  }));
  const bars: string[] = html.match(/<[^>]+role="progressbar"[^>]*>/g) ?? [];
  assert.equal(bars.filter(bar => bar.includes('Chapters saved for Test Series')).length, 1);
  assert.match(bars[0], /aria-label="Chapters saved for Test Series"/);
  assert.match(bars[0], new RegExp(`aria-valuenow="${job.saved}"`));
  assert.match(bars[0], new RegExp(`aria-valuemax="${job.bookIds.length}"`));
  if (job.bookIds.length === 4) assert.match(bars[0], new RegExp(`aria-valuetext="${job.saved} of 4 chapters saved\\."`));
  assert.ok(html.includes(`width:${100 * job.saved / job.bookIds.length}%`));
  const stats = Object.fromEntries([...html.matchAll(/<dt[^>]*>([^<]*)<\/dt><dd[^>]*>([^<]*)/g)].map(([, label, value]) => [label, value]));
  return { html, stats, bars };
}

test('queued chapters show the saved count before the first byte or speed measurement', () => {
  // Reintroduce by drawing the bytes bar before a total is known: `bars.length` is 2 and the card claims a size it
  // does not have.
  const { html, stats, bars } = render();
  assert.equal(bars.length, 1);
  assert.match(html, /role="status">0 of 4 chapters saved\.<\/p>/);
  assert.deepEqual(stats, { Downloaded: '0 B', 'Download speed': 'Not available' });
});

test('routine transitions keep the saved count directly under the title', () => {
  // Reintroduce by moving the status line below the bars, or showing Retry remaining for a healthy job: the
  // title-then-count match or the doesNotMatch fails.
  for (const state of ['queued', 'transferring', 'saving', 'preparing', 'reconnecting'] as const) {
    const { html } = render({ state, saved: 2 });
    assert.match(html, /Test Series<\/h3><p[^>]*role="status">2 of 4 chapters saved\.<\/p>/);
    assert.doesNotMatch(html, /downloader|background|checking progress|retry remaining|dismiss/i);
  }
});

test('a failed transfer offers recovery without naming the downloader', () => {
  // Reintroduce by dropping the Retry remaining button for 'transfer' errors: the last match fails and a failed
  // batch has no way forward but Dismiss.
  const { html } = render({ state: 'failed', error: 'transfer', saved: 2 });
  assert.doesNotMatch(html, /downloader|reconnect/i);
  assert.match(html, /The download could not be completed\./);
  assert.match(html, />Retry remaining<\/button>/);
});

test('a temporary interruption keeps the same progress bars and download size', () => {
  const progress = { saved: 2, received: 4096, totalBytes: 8192 };
  const active = render({ ...progress, state: 'transferring' });
  const waiting = render({ ...progress, state: 'reconnecting' });
  assert.equal(waiting.stats.Downloaded, '4.0 KB of 8.0 KB');
  assert.deepEqual(waiting.bars, active.bars);
});

test('a device failure offers recovery without naming the downloader', () => {
  const { html } = render({ state: 'failed', error: 'device', saved: 2 });
  assert.doesNotMatch(html, /downloader|reconnect/i);
  assert.match(html, /The download could not be completed\./);
  assert.match(html, />Retry remaining<\/button>/);
});

test('batch bytes and speed stay separate when the total size is unknown or becomes known', () => {
  // Reintroduce by hiding the speed when `totalBytes` is null, or folding speed into the bytes bar: the stats of the
  // unknown-size job lose 'Download speed'.
  const active = { state: 'saving', saved: 1, received: 2 * 1024 * 1024, bytesPerSecond: 128 * 1024 } as const;
  const unknown = render(active);
  assert.equal(unknown.bars.length, 1);
  assert.deepEqual(unknown.stats, { Downloaded: '2.0 MB', 'Download speed': '128 KB/s' });
  const known = render({ ...active, totalBytes: 8 * 1024 * 1024, bytesPerSecond: 0 });
  assert.equal(known.bars.length, 2);
  assert.match(known.bars[1], /aria-label="Downloaded" aria-valuetext="2.0 MB of 8.0 MB"/);
  assert.match(known.bars[1], /aria-valuemax="8388608" aria-valuenow="2097152"/);
  assert.deepEqual(known.stats, {
    Downloaded: '2.0 MB of 8.0 MB', 'Download speed': '0 B/s',
  });
});

test('page counts apply only to the current chapter and do not replace the batch counters', () => {
  // Reintroduce by feeding pagesDone/pagesTotal into the chapters bar: bars[0] reads 5/12 instead of '0 of 1 chapter
  // saved.'
  const { stats, bars } = render({ state: 'saving', bookIds: ['only'], pagesDone: 5, pagesTotal: 12, received: 512 });
  assert.equal(bars.length, 2);
  assert.match(bars[0], /aria-valuetext="0 of 1 chapter saved\."/);
  assert.match(bars[1], /aria-label="Current chapter" aria-valuetext="5\/12 pages"/);
  assert.match(bars[1], /aria-valuemax="12" aria-valuenow="5"/);
  assert.deepEqual(stats, { Downloaded: '512 B', 'Download speed': 'Not available', 'Current chapter': '5/12 pages' });
});

test('failed batches retain saved progress, downloaded bytes, and recovery actions', () => {
  // Reintroduce by drawing the current chapter's page bar for a failed job (drop `job.state === 'saving' &&` from
  // showPages): `bars.length` is 2 and a stopped job still shows 5/12 pages.
  const { html, stats, bars } = render({ state: 'failed', saved: 3, error: 'storage', received: 1200, pagesDone: 5, pagesTotal: 12 });
  assert.equal(bars.length, 1);
  assert.match(html, /role="status">Free up space on this device and try again\.</);
  assert.deepEqual(stats, { Downloaded: '1.2 KB', 'Download speed': 'Not available' });
  assert.match(html, /<button[^>]*>Retry remaining<\/button>/);
  assert.match(html, /<button[^>]*>Dismiss<\/button>/);
});

test('pause, resume and cancel stay in place while the request settles', () => {
  // Reintroduce by unmounting Pause and Cancel while 'pausing'/'cancelling' instead of disabling them: the buttons
  // shift and the disabled matches fail.
  const progress = { saved: 2, received: 4096, totalBytes: 8192 };
  const active = render({ ...progress, state: 'saving' });
  for (const state of ['queued', 'saving', 'paused'] as const) {
    const { html, stats } = render({ ...progress, state });
    assert.match(html, state === 'paused' ? />Resume<\/button>/ : />Pause<\/button>/);
    assert.match(html, />Cancel download<\/button>/);
    assert.doesNotMatch(html, /<button[^>]* disabled=""/);
    if (state === 'paused') assert.equal(stats['Download speed'], 'Paused');
  }
  for (const [state, label] of [['pausing', 'Pausing…'], ['cancelling', 'Cancelling…']] as const) {
    const { html, stats, bars } = render({ ...progress, state });
    assert.match(html, /<button[^>]* disabled=""[^>]*>Pause<\/button>/);
    assert.match(html, /<button[^>]* disabled=""[^>]*>Cancel download<\/button>/);
    assert.equal(stats['Download speed'], label);
    assert.deepEqual(bars, active.bars);
  }
});

test('pause shows only retained bytes when the unfinished chapter is discarded', () => {
  // Reintroduce by drawing the bytes bar for a paused job with no known total, or dropping the 'paused' case in
  // speedText: `bars.length` is 2, or Download speed shows a rate for a job that is not moving.
  const { stats, bars, html } = render({ state: 'paused', saved: 2, received: 2048 });
  assert.equal(bars.length, 1);
  assert.deepEqual(stats, { Downloaded: '2.0 KB', 'Download speed': 'Paused' });
  assert.match(html, />Resume<\/button>/);
});
