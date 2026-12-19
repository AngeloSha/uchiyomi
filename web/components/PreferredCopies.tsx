'use client';
// "Replace with preferred copies" (#530, bff lib/repair.ts stepPreferredCopies): a series' chapters whose file has no
// group, replaced by the copy a group the preferences rank released on another source. The nightly group upgrade never
// looks at such a file -- it could already be the preferred group's copy -- so this is a one-off press, for admins, under
// "Translated by" in the Sources & translations sheet, where the groups are ranked.
//
// Three steps, each in place (a dialog opened from a Sheet would sit under it, as BlockedChapters.tsx says):
//   1. the key, with one line on what it does;
//   2. pressed, the dry run: how many chapters it would replace, which ones, how many one press takes -- and Replace /
//      Cancel, or why there is nothing to do;
//   3. confirmed, the run itself, followed on the repair status every 2 s (it is a repair run, so Library -> Downloads
//      shows it with its own Cancel as well), and then what it did, from the run's record.
import { useEffect, useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { api } from '@/lib/api';
import { t as tr } from '@/lib/i18n';
import { msgOf } from '@/components/ConfirmDialog';
import { useToast } from '@/components/Toast';
import { blockedNumbersText } from '@/components/BlockedChapters';
import { refusalLine } from '@/lib/healthCopy';
import type { RepairStatus } from '@/lib/repairRun';

/** GET /api/admin/series/:id/preferred-copies. */
export interface PreferredCopiesPlan {
  chapters: number;
  numbers: number[];
  waiting: number;
  max: number;
  paused: boolean;
  ranked: boolean;
}

/** What the run did: the groups step's counts from its record, and whether it was stopped. */
export interface PreferredCopiesDone { replaced: number; left: number; stopped: boolean }

type Phase =
  | { kind: 'idle' }
  | { kind: 'counting' }
  | { kind: 'ask'; plan: PreferredCopiesPlan }
  | { kind: 'starting'; plan: PreferredCopiesPlan }
  | { kind: 'running'; run: string; done: number; of: number; number?: number; stopping?: boolean }
  | { kind: 'ended'; done: PreferredCopiesDone | null }
  | { kind: 'refused'; text: string };

/** Why a dry run that found nothing found nothing, in the order the server's own refusals are checked. */
export function nothingText(p: Pick<PreferredCopiesPlan, 'ranked' | 'paused' | 'chapters'>): string | null {
  if (!p.ranked) return tr('Prefer a group first: only a group you rank can replace a chapter.');
  if (p.paused) return tr('Updates are paused for this series, so its chapters are not replaced.');
  if (!p.chapters) return tr('Nothing to replace: no chapter here without a group has a copy from a group you prefer on another source.');
  return null;
}

/** The question: how many, which, how many this press takes, and how many wait out a failed try. */
export function askText(p: PreferredCopiesPlan): string[] {
  const lines = [
    p.chapters === 1
      ? tr('1 chapter with no group has a copy from a group you prefer on another source.')
      : tr('{n} chapters with no group have a copy from a group you prefer on another source.', { n: p.chapters }),
  ];
  if (p.chapters > p.max) lines.push(tr('One press replaces at most {max} of them; press again for the rest.', { max: p.max }));
  lines.push(tr('Each is downloaded again and written over the old file; reading progress stays.'));
  return lines;
}

/** "1 more waits a week after a failed try", or nothing. */
export function waitingText(n: number): string {
  if (!n) return '';
  return n === 1 ? tr('1 more waits a week after a failed try.') : tr('{n} more wait a week after a failed try.', { n });
}

/** What the run did, in one line. */
export function doneText(d: PreferredCopiesDone | null): string {
  if (!d) return tr('Replacement finished');
  const parts = [
    d.replaced === 1 ? tr('Replaced 1 chapter') : tr('Replaced {n} chapters', { n: d.replaced }),
    ...(d.left === 1 ? [tr('1 chapter kept unchanged')] : d.left > 1 ? [tr('{n} chapters kept unchanged', { n: d.left })] : []),
    ...(d.stopped ? [tr('Stopped')] : []),
  ];
  return parts.join(' · ');
}

const POLL_MS = 2000;

export function PreferredCopies({ seriesId, onDone }: { seriesId: string; onDone?: () => void }) {
  const qc = useQueryClient();
  const toast = useToast();
  const [phase, setPhase] = useState<Phase>({ kind: 'idle' });
  const alive = useRef(true);
  useEffect(() => () => { alive.current = false; }, []);

  const count = async () => {
    setPhase({ kind: 'counting' });
    try {
      const plan = await api<PreferredCopiesPlan>(`/api/admin/series/${encodeURIComponent(seriesId)}/preferred-copies`);
      const none = nothingText(plan);
      setPhase(none ? { kind: 'refused', text: [none, waitingText(plan.waiting)].filter(Boolean).join(' ') } : { kind: 'ask', plan });
    } catch (e) { setPhase({ kind: 'refused', text: msgOf(e, tr('Could not count the chapters')) }); }
  };

  /** Follow the run until the status no longer names it, then read what it did from its record. */
  const follow = async (run: string, of: number) => {
    setPhase({ kind: 'running', run, done: 0, of });
    for (;;) {
      await new Promise((r) => setTimeout(r, POLL_MS));
      if (!alive.current) return;
      const st = await api<RepairStatus>('/api/admin/tasks/repair/status').catch(() => null);
      if (!st) continue;
      if (st.run?.id === run) {
        const cur = st.run.current;
        setPhase((p) => ({
          kind: 'running', run, stopping: p.kind === 'running' ? p.stopping || st.run!.cancelRequested : false,
          done: cur?.done ?? 0, of: cur?.of ?? st.run!.planned?.groups ?? of, number: cur?.kind === 'chapter' ? cur.number : undefined,
        }));
        continue;
      }
      const rec = await api<{ content: Array<{ status: string; result: any }> }>(`/api/admin/tasks/repair/runs?id=${encodeURIComponent(run)}`)
        .then((r) => r.content[0] ?? null).catch(() => null);
      const g = rec?.result?.groups;
      if (!alive.current) return;
      setPhase({ kind: 'ended', done: g ? { replaced: g.replaced ?? 0, left: g.left ?? 0, stopped: rec?.status === 'stopped' } : null });
      for (const k of ['series-books', 'series-listing', 'series-versions', 'series-groups', 'series-scanlators']) void qc.invalidateQueries({ queryKey: [k, seriesId] });
      onDone?.();
      return;
    }
  };

  const start = async (plan: PreferredCopiesPlan) => {
    setPhase({ kind: 'starting', plan });
    try {
      const r = await api<{ ok?: boolean; error?: string; run?: string; chapters?: number }>(
        `/api/admin/series/${encodeURIComponent(seriesId)}/preferred-copies`, { method: 'POST' },
      );
      if (r?.ok === false || !r?.run) {
        const text = r?.error === 'unranked' || r?.error === 'paused' || r?.error === 'nothing'
          ? nothingText({ ranked: r.error !== 'unranked', paused: r.error === 'paused', chapters: 0 }) ?? ''
          : refusalLine(r?.error);
        setPhase({ kind: 'refused', text });
        return;
      }
      void follow(r.run, r.chapters ?? Math.min(plan.chapters, plan.max));
    } catch (e) { setPhase({ kind: 'refused', text: msgOf(e, tr('Could not start the replacement')) }); }
  };

  const stop = async () => {
    setPhase((p) => (p.kind === 'running' ? { ...p, stopping: true } : p));
    try { await api('/api/sources/runs/repair/cancel', { method: 'POST' }); }
    catch (e) {
      // The run goes on, and its line keeps following it.
      setPhase((p) => (p.kind === 'running' ? { ...p, stopping: false } : p));
      toast(msgOf(e, tr('Could not stop the repair')), 'error');
    }
  };

  const busy = phase.kind === 'counting' || phase.kind === 'starting' || phase.kind === 'running';
  return (
    <div className="mt-3" data-preferred-copies>
      <p className="mb-1.5 max-w-prose text-[11px] leading-relaxed text-fog-500">
        {tr('Chapters downloaded with no group can be replaced by the copy a group you prefer released on another source. Only chapters whose own source names no group either are replaced.')}
      </p>
      {phase.kind !== 'ask' && phase.kind !== 'starting' && (
        <button type="button" onClick={() => void count()} disabled={busy} className="btn-key" data-preferred-copies-key>
          {phase.kind === 'counting' ? tr('Working…') : tr('Replace with preferred copies')}
        </button>
      )}
      {(phase.kind === 'ask' || phase.kind === 'starting') && (
        <div role="alertdialog" aria-label={tr('Replace with preferred copies')} data-preferred-copies-ask
          className="mt-2 border-s-2 border-accent/70 bg-ink-850/80 py-2 pe-2 ps-2.5">
          {askText(phase.plan).map((line) => <p key={line} className="text-[12px] leading-relaxed text-fog-100">{line}</p>)}
          <p className="mt-1 text-[12px] leading-relaxed text-fog-300" data-preferred-copies-numbers>
            {blockedNumbersText(phase.plan.numbers.map((number) => ({ seriesId, seriesTitle: '', number })), false)}
          </p>
          {phase.plan.waiting > 0 && <p className="mt-1 text-[11px] text-fog-500">{waitingText(phase.plan.waiting)}</p>}
          <div className="mt-2 flex flex-wrap gap-2">
            <button type="button" autoFocus disabled={phase.kind === 'starting'} onClick={() => void start(phase.plan)}
              className="btn-key" data-preferred-copies-yes>
              {phase.kind === 'starting' ? tr('Working…') : tr('Replace')}
            </button>
            <button type="button" disabled={phase.kind === 'starting'} onClick={() => setPhase({ kind: 'idle' })} className="btn-key">{tr('Cancel')}</button>
          </div>
        </div>
      )}
      {phase.kind === 'running' && (
        <div role="status" className="mt-2 flex flex-wrap items-center gap-2 text-[12px] text-fog-300" data-preferred-copies-running>
          <span>
            {[tr('Replacing…'), phase.of > 0 ? tr('{done} of {of}', { done: Math.min(phase.of, phase.done + 1), of: phase.of }) : '',
              phase.number != null ? tr('Ch. {n}', { n: phase.number }) : ''].filter(Boolean).join(' · ')}
          </span>
          <button type="button" onClick={() => void stop()} disabled={phase.stopping} className="btn-key">
            {phase.stopping ? tr('Stopping…') : tr('Stop')}
          </button>
        </div>
      )}
      {phase.kind === 'ended' && <p role="status" className="mt-2 text-[12px] text-fog-300" data-preferred-copies-done>{doneText(phase.done)}</p>}
      {phase.kind === 'refused' && <p role="status" className="mt-2 text-[12px] text-fog-400" data-preferred-copies-refused>{phase.text}</p>}
    </div>
  );
}
