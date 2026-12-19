'use client';
import { useEffect, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { api, ApiError } from '@/lib/api';
import { t as tr } from '@/lib/i18n';
import { activeLocale } from '@/lib/format';
import { loadSeriesPrefs, saveSeriesPrefs } from '@/lib/readerPrefs';
import { AHEAD_CHOICES, aheadProgress, textMode, textQuery, type AheadStatus } from '@/lib/readerTranslate';
import { useToast } from '@/components/Toast';
import { ConfirmDialog, actionFailure } from '@/components/ConfirmDialog';
import { ProgressRing } from '@/components/ProgressRing';

/**
 * Translate ahead (#519): chapters of a series translated before they are opened, from the series page -- a chapter's
 * menu, the select bar, or More's "Translate next unread chapters". The server queues them behind every reader, one page
 * at a time, into the same stored translations the reader shows (lib/translate/queue.ts), so opening one later shows its
 * pages translated at once. Nothing is translated ahead unless someone asks; the band shows what waits, with Cancel.
 *
 * Queueing also turns Translate pages on for the series in this reader's memory, as the reader's own switch does: a
 * chapter translated ahead and opened with the switch off would show the original pages, and look like it had not worked.
 */

const aheadKey = (seriesId: string, lang: string, all: boolean) => ['translate-ahead', seriesId, lang, all] as const;

export function useTranslateAhead(seriesId: string) {
  const qc = useQueryClient();
  const toast = useToast();
  const lang = activeLocale();
  const { data: offer } = useQuery({
    queryKey: ['translate-available'],
    queryFn: () => api<{ available: boolean }>('/api/translate'),
    staleTime: 5 * 60_000,
    enabled: !!seriesId,
  });
  const available = !!offer?.available;
  // The title's own memory (the reader's "Also translate text outside speech bubbles"): the mode chapters are queued in.
  const [all, setAllState] = useState(() => loadSeriesPrefs(seriesId).translateAll === true);
  // Another series opened in the app keeps this page mounted: its own memory, not the last one's.
  useEffect(() => { setAllState(loadSeriesPrefs(seriesId).translateAll === true); }, [seriesId]);
  const setAll = (v: boolean) => { setAllState(v); saveSeriesPrefs(seriesId, { translateAll: v }); };
  const { data: status } = useQuery({
    queryKey: aheadKey(seriesId, lang, all),
    queryFn: () => api<AheadStatus>(`/api/series/${encodeURIComponent(seriesId)}/translations?lang=${encodeURIComponent(lang)}${textQuery(all)}`),
    enabled: available && !!seriesId,
    // Every 5 s while something waits (the reader's own pace), and not at all otherwise.
    refetchInterval: (q) => ((q.state.data as AheadStatus | undefined)?.chapters.length ? 5000 : false),
  });

  const queue = async (books: string[], mode = all) => {
    if (!books.length) return;
    try {
      const r = await api<AheadStatus & { queued: number; already: number; full: number }>(
        `/api/series/${encodeURIComponent(seriesId)}/translations`, { method: 'POST', json: { lang, books, ...textMode(mode) } });
      saveSeriesPrefs(seriesId, { translate: true });
      qc.setQueryData(aheadKey(seriesId, lang, mode), r);
      if (r.queued) {
        toast(r.queued === 1 ? tr('1 chapter queued for translation') : tr('{n} chapters queued for translation', { n: r.queued }), 'success');
      } else if (r.already) {
        toast(tr('Already translated'), 'info');
      }
      if (r.full) toast(tr('The translation queue is full. The rest was not queued.'), 'info');
    } catch (e) {
      if (e instanceof ApiError && e.status === 429) toast(tr('The translation queue is full. Try again later.'), 'error');
      else toast(actionFailure(e, tr('Could not queue the translation.')), 'error');
    }
  };
  const cancel = async () => {
    try {
      const r = await api<AheadStatus>(`/api/series/${encodeURIComponent(seriesId)}/translations?lang=${encodeURIComponent(lang)}${textQuery(all)}`, { method: 'DELETE' });
      qc.setQueryData(aheadKey(seriesId, lang, all), r);
    } catch (e) { toast(actionFailure(e, tr('Could not cancel the translation.')), 'error'); }
  };
  return { available, all, setAll, status, queue, cancel };
}

/** The band above the chapter list while chapters of this series wait to be translated ahead. Nothing otherwise. */
export function TranslateAheadBand({ status, onCancel }: { status: AheadStatus | undefined; onCancel: () => void }) {
  const p = aheadProgress(status);
  if (!p) return null;
  const sentence = p.chapters === 1 ? tr('Translating 1 chapter ahead') : tr('Translating {n} chapters ahead', { n: p.chapters });
  return (
    <div data-translate-ahead className="card mb-3 flex items-center gap-3 px-3 py-2.5">
      <ProgressRing progress={p.total ? p.done / p.total : 'spin'} size={28} label={sentence} valueText={`${p.done}/${p.total}`} />
      <div className="min-w-0 flex-1">
        <p className="text-[13px] leading-snug text-fog-200">
          {sentence}
          <span className="ms-1.5 tabular-nums text-fog-500 [unicode-bidi:isolate]">{tr('{done}/{total} pages', { done: p.done, total: p.total })}</span>
        </p>
        {status?.problem && <p dir="auto" className="text-[11px] leading-snug text-amber-300">{status.problem}</p>}
      </div>
      {p.mine && <button type="button" onClick={onCancel} className="btn-key">{tr('Cancel')}</button>}
    </div>
  );
}

/** More's "Translate next unread chapters": how many, and whether to take the text outside speech bubbles too. */
export function TranslateAheadDialog({ unread, all, onConfirm, onClose }: {
  /** How many unread chapters there are to translate. */
  unread: number;
  all: boolean;
  onConfirm: (n: number, all: boolean) => void;
  onClose: () => void;
}) {
  const choices: number[] = AHEAD_CHOICES.filter((n) => n <= Math.max(1, unread));
  const [n, setN] = useState<number>(choices.includes(3) ? 3 : choices[choices.length - 1]);
  const [withAll, setWithAll] = useState(all);
  return (
    <ConfirmDialog
      title={tr('Translate next unread chapters')}
      confirmLabel={tr('Translate')}
      onClose={onClose}
      onConfirm={() => onConfirm(n, withAll)}
      body={(
        <div className="space-y-3" data-translate-ahead-dialog>
          <p>{tr('The server translates them in the background, after anything being read now, so they open translated.')}</p>
          <div className="flex flex-wrap gap-2" role="radiogroup" aria-label={tr('Chapters')}>
            {choices.map((c) => (
              <button key={c} type="button" role="radio" aria-checked={n === c} onClick={() => setN(c)}
                className={`rounded-xl border px-3 py-1.5 text-sm ${n === c ? 'border-accent bg-accent-soft text-accent' : 'border-ink-700 text-fog-300'}`}>
                {c === 1 ? tr('1 chapter') : tr('{n} chapters', { n: c })}
              </button>
            ))}
          </div>
          <label className="flex items-start gap-2 text-sm text-fog-300">
            <input type="checkbox" className="mt-0.5" checked={withAll} onChange={(e) => setWithAll(e.target.checked)} />
            <span>{tr('Also translate text outside speech bubbles')}</span>
          </label>
        </div>
      )}
    />
  );
}
