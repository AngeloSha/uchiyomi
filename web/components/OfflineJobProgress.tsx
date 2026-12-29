import { bytes } from '@/lib/format';
import { t as tr } from '@/lib/i18n';
import type { OfflineJob } from '@/lib/offlineJobs';

export function offlineSavedCount(saved: number, total: number): string {
  return total === 1 ? tr('{done} of 1 chapter saved.', { done: saved }) : tr('{done} of {n} chapters saved.', { done: saved, n: total });
}

export function offlineFailureText(error: OfflineJob['error']): string {
  if (error === 'storage') return tr('Free up space on this device and try again.');
  if (error === 'import') return tr('Couldn’t save the chapter for offline reading. Retry to use the copy already on this device.');
  if (error === 'network') return tr('The connection to the server failed. Check your connection and try again.');
  return tr('The download could not be completed.');
}

function transferSize(n: number): string {
  return n === 0 ? '0 B' : bytes(n);
}

function speedText(job: OfflineJob): string {
  switch (job.state) {
    case 'pausing': return tr('Pausing…');
    case 'paused': return tr('Paused');
    case 'cancelling': return tr('Cancelling…');
    default: return job.bytesPerSecond == null ? tr('Not available') : tr('{rate}/s', { rate: transferSize(job.bytesPerSecond) });
  }
}

function ProgressTrack({ label, text, done, total, compact = false }: {
  label: string; text: string; done: number; total: number | null; compact?: boolean;
}) {
  if (!total || done > total) return null;
  return (
    <div className={`${compact ? 'mt-1 h-1' : 'h-1.5'} overflow-hidden rounded-full bg-ink-800`}
      role="progressbar" aria-label={label} aria-valuetext={text} aria-valuemin={0} aria-valuemax={total} aria-valuenow={done}>
      <div className="h-full rounded-full bg-accent" style={{ width: `${100 * done / total}%` }} />
    </div>
  );
}

export function OfflineJobProgress({ job, onRetry, onDismiss, onControl }: {
  job: OfflineJob; onRetry?: () => void; onDismiss?: () => void;
  onControl?: (action: 'pause' | 'resume' | 'cancel') => void;
}) {
  const paused = job.state === 'paused';
  const pending = job.state === 'pausing' || job.state === 'cancelling';
  const count = job.bookIds.length;
  const chapters = offlineSavedCount(job.saved, count);
  const showPages = (job.state === 'saving' || job.state === 'preparing') && job.pagesTotal > 0;
  const pages = tr('{done}/{total} pages', { done: job.pagesDone, total: job.pagesTotal });
  const received = transferSize(job.received);
  const downloaded = job.totalBytes == null ? received : tr('{done} of {total}', { done: received, total: transferSize(job.totalBytes) });

  return (
    <article data-offline-job={job.id} aria-label={job.seriesTitle} className="card @container space-y-3 p-3">
      <div className="space-y-1.5">
        <h3 className="break-words font-display text-base font-semibold leading-tight text-fog-100">{job.seriesTitle}</h3>
        <p className="text-sm tabular-nums text-fog-200" role="status">{chapters}</p>
        <ProgressTrack label={tr('Chapters saved for {series}', { series: job.seriesTitle })}
          text={chapters} done={job.saved} total={count} />
      </div>
      <dl className="grid min-h-20 max-w-md grid-cols-2 content-start gap-x-2 text-xs wrap-anywhere @[15rem]:min-h-14 @[15rem]:grid-cols-3 @[23rem]:min-h-10 @[26rem]:gap-x-6">
        <div>
          <dt className="text-fog-400">{tr('Downloaded')}</dt>
          <dd className="text-balance tabular-nums text-fog-200">
            {downloaded}
            <ProgressTrack compact label={tr('Downloaded')} text={downloaded} done={job.received} total={job.totalBytes} />
          </dd>
        </div>
        <div>
          <dt className="text-fog-400">{tr('Download speed')}</dt>
          <dd className="tabular-nums text-fog-200" aria-live={pending || paused ? 'polite' : 'off'}>{speedText(job)}</dd>
        </div>
        {showPages && <div className="col-span-full flex justify-between @[15rem]:col-span-1 @[15rem]:block">
          <dt className="text-fog-400">{tr('Current chapter')}</dt>
          <dd className="tabular-nums text-fog-200">
            {pages}
            <ProgressTrack compact label={tr('Current chapter')} text={pages} done={job.pagesDone} total={job.pagesTotal} />
          </dd>
        </div>}
      </dl>
      {onControl && !job.error && (
        <div className="grid max-w-56 grid-cols-[2fr_3fr] gap-2">
          <button type="button" className="btn-key h-auto min-h-8 px-2 wrap-anywhere disabled:opacity-80" disabled={pending}
            onClick={() => onControl(paused ? 'resume' : 'pause')}>{paused ? tr('Resume') : tr('Pause')}</button>
          <button type="button" className="btn-key btn-key-danger h-auto min-h-8 px-2 wrap-anywhere disabled:opacity-80" disabled={pending}
            onClick={() => onControl('cancel')}>{tr('Cancel download')}</button>
        </div>
      )}
      {job.state === 'failed' && <p className="text-sm text-fog-300" role="status">{offlineFailureText(job.error)}</p>}
      {job.state === 'failed' && (onRetry || onDismiss) && (
        <div className="flex flex-wrap gap-2">
          {onRetry && <button type="button" className="btn-key" onClick={onRetry}>{tr('Retry remaining')}</button>}
          {onDismiss && <button type="button" className="btn-key" onClick={onDismiss}>{tr('Dismiss')}</button>}
        </div>
      )}
    </article>
  );
}
