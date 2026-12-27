'use client';
import { useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '@/lib/api';
import { safeColor } from '@/lib/safeColor';
import { selectedText } from '@/lib/counted';
import { t as tr } from '@/lib/i18n';
import { Modal } from './ConfirmDialog';
import { useToast } from './Toast';

interface PickedList { id: string; name: string; accent: string | null; item_count: number }

/**
 * Add the Library's selection to a list (#546): the reader's own hand-picked lists, one press each, or a new one. Only
 * adds. A selection can be half in a list already, so the series page's ticks would have nothing true to show; series
 * already in the list stay as they are.
 */
export function AddToListDialog({ count, busy, onPick, onClose }: {
  count: number; busy: boolean; onPick: (list: Pick<PickedList, 'id' | 'name'>) => void; onClose: () => void;
}) {
  const toast = useToast();
  const qc = useQueryClient();
  const [name, setName] = useState('');
  const [creating, setCreating] = useState(false);
  const inFlight = useRef(false);
  const { data, isLoading, isError, refetch } = useQuery({
    queryKey: ['collections'], queryFn: () => api<{ content: PickedList[] }>('/api/collections'),
  });
  const create = async () => {
    const n = name.trim();
    if (!n || inFlight.current || busy) return;
    inFlight.current = true; setCreating(true);
    try {
      const made = await api<PickedList>('/api/collections', { json: { name: n } });
      for (const key of [['collections'], ['lists-all']]) void qc.invalidateQueries({ queryKey: key });
      onPick(made);
    } catch { toast(tr('Could not create the list'), 'error'); }
    finally { inFlight.current = false; setCreating(false); }
  };
  const off = busy || creating;
  return (
    <Modal title={tr('Add to list')} onClose={onClose} fieldFocus={false}>
      <p className="mb-3 text-xs text-fog-400">{selectedText(count)}</p>
      {isLoading ? <div className="skeleton h-24 rounded-xl" /> : isError ? (
        <div className="py-3 text-sm text-fog-400">{tr('Could not load lists')}
          <button type="button" className="btn-key ms-2" onClick={() => void refetch()}>{tr('Try again')}</button>
        </div>
      ) : (
        <div data-lenis-prevent className="max-h-64 space-y-1.5 overflow-y-auto">
          {(data?.content ?? []).map((c) => (
            <button key={c.id} type="button" disabled={off} data-add-selected-to={c.id} onClick={() => onPick(c)}
              className="flex w-full items-center gap-2.5 rounded-xl border border-ink-700 px-3 py-2.5 text-start transition hover:border-accent/50 disabled:opacity-50">
              <span aria-hidden className="h-4 w-1.5 shrink-0 rounded-full" style={{ background: safeColor(c.accent, 'rgb(var(--accent))') }} />
              <span dir="auto" className="min-w-0 truncate text-sm text-fog-100">{c.name}</span>
              <span className="ms-auto shrink-0 text-[11px] text-fog-500">{c.item_count}</span>
            </button>
          ))}
          {!(data?.content ?? []).length && <p className="py-2 text-center text-xs text-fog-500">{tr('No lists yet — create one below.')}</p>}
        </div>
      )}
      <div className="mt-3 flex gap-2 border-t border-ink-800 pt-3">
        <input value={name} onChange={(e) => setName(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter') void create(); }}
          maxLength={120} disabled={off} aria-label={tr('New list…')} placeholder={tr('New list…')}
          className="w-full min-w-0 flex-1 rounded-lg border border-ink-700 bg-ink-900/60 px-3 py-2 text-sm text-fog-100 outline-hidden transition focus:border-accent/60" />
        <button type="button" onClick={() => void create()} disabled={!name.trim() || off} className="btn-accent px-3 text-xs disabled:opacity-50">{tr('Create')}</button>
      </div>
    </Modal>
  );
}
