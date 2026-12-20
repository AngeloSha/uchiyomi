'use client';

import { useMemo, useRef, useState } from 'react';
import { inReadingOrder, type ContinueChoice } from '@/lib/continueLabel';
import { selectedText } from '@/lib/counted';
import { chapterLabel, chapterName } from '@/lib/format';
import { t as tr } from '@/lib/i18n';
import { chaptersToSave, rememberOfflineSelection, savedOfflineSelection, type OfflineRange } from '@/lib/offlineSelection';
import type { Book } from '@/lib/types';
import { IcCheck, IcChevronLeft, IcChevronRight, IcDownload, IcSearch } from './icons';
import { Sheet } from './ui';

interface ChapterListProps {
  books: readonly Book[];
  ascending: boolean;
  saved: ReadonlySet<string>;
  queued: ReadonlySet<string>;
}

function ChapterChecklist({ books, ascending, saved, queued, picked, onToggle }: ChapterListProps & {
  picked: ReadonlySet<string>;
  onToggle: (id: string) => void;
}) {
  const [filter, setFilter] = useState('');
  const list = useRef<HTMLDivElement>(null);
  const chapters = useMemo(() => {
    const ordered = inReadingOrder(books);
    return ascending ? ordered : ordered.reverse();
  }, [books, ascending]);
  const term = filter.trim().toLocaleLowerCase();
  const visible = term ? chapters.filter(book =>
    `${chapterLabel(book)} ${chapterName(book)}`.toLocaleLowerCase().includes(term)) : chapters;

  return (
    <div className="flex h-full min-h-28 flex-col">
      <label className="relative flex shrink-0 items-center gap-2 pb-2">
        <IcSearch width={16} height={16} aria-hidden className="pointer-events-none absolute start-3 text-fog-400" />
        <input type="search" aria-label={tr('Filter chapters')} placeholder={tr('Filter chapters')}
          value={filter} className="field h-11 max-w-none ps-10 text-base" onChange={event => {
            setFilter(event.target.value);
            list.current?.scrollTo(0, 0);
          }} />
      </label>
      <div ref={list} data-lenis-prevent className="min-h-0 flex-1 overflow-y-auto overscroll-contain">
        {!visible.length && <p className="py-6 text-center text-sm text-fog-400">{tr('No matching chapters')}</p>}
        {visible.map(book => {
          const blocked = saved.has(book.id) ? tr('Saved') : queued.has(book.id) ? tr('Queued') : book.pruned ? tr('Not available') : null;
          const checked = !blocked && picked.has(book.id);
          const name = chapterName(book);
          return (
            <label key={book.id} className={`flex min-h-12 items-center gap-3 border-b border-ink-700/60 px-2 py-2 text-sm ${blocked
              ? 'text-fog-400' : checked ? 'cursor-pointer bg-accent-soft text-accent' : 'cursor-pointer text-fog-100'}`}>
              <input type="checkbox" data-offline-book={book.id} checked={checked} disabled={!!blocked}
                onChange={() => onToggle(book.id)} className="size-5 shrink-0 accent-accent" />
              <span className="min-w-0 flex-1">
                <span className="font-medium">{chapterLabel(book)}</span>
                {name && <span className="block truncate text-xs text-fog-300">{name}</span>}
              </span>
              {blocked && <span className="text-xs">{blocked}</span>}
            </label>
          );
        })}
      </div>
    </div>
  );
}

function chapterCount(draft: string) {
  const count = Number(draft);
  return Number.isSafeInteger(count) && count > 0 ? count : 0;
}

export function OfflineSelectionSheet({ title, books, ascending, reading, saved, queued, onSave, onClose }: ChapterListProps & {
  title: string;
  reading: ContinueChoice;
  onSave: (bookIds: string[]) => Promise<boolean>;
  onClose: () => void;
}) {
  const [initial] = useState(savedOfflineSelection);
  const [range, setRange] = useState(initial.range);
  const [drafts, setDrafts] = useState(() => ({ next: String(initial.next), first: String(initial.first) }));
  const [saving, setSaving] = useState(false);
  const [manual, setManual] = useState(false);
  const [picked, setPicked] = useState<Set<string>>(() => new Set());
  const initialFocus = useRef<HTMLInputElement>(null);
  const switchButton = useRef<HTMLButtonElement>(null);
  const switchView = () => {
    setManual(!manual);
    requestAnimationFrame(() => switchButton.current?.focus({ preventScroll: true }));
  };
  const toggle = (id: string) => setPicked(previous => {
    const next = new Set(previous);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    return next;
  });
  const limited = range === 'next' || range === 'first';
  const next = chapterCount(drafts.next);
  const first = chapterCount(drafts.first);
  const count = range === 'first' ? first : next;
  const valid = count > 0;
  const setDraft = (text: string) => {
    if (limited) setDrafts(previous => ({ ...previous, [range]: text }));
  };
  const todo = chaptersToSave(books, reading, saved, queued, manual ? { range: 'manual', picked } : { range, count });
  const choices: [OfflineRange, string][] = [
    ['next', next === 1 ? tr('Next chapter') : tr('Next {n} chapters', { n: next || '…' })],
    ['first', first === 1 ? tr('First chapter') : tr('First {n} chapters', { n: first || '…' })],
    ['unread', tr('All unread')], ['all', tr('All chapters')],
  ];
  const save = async () => {
    if (saving || !todo.length) return;
    setSaving(true);
    if (await onSave(todo.map(book => book.id))) {
      if (!manual) rememberOfflineSelection({ range, next, first });
      onClose();
    } else {
      setSaving(false);
    }
  };

  return (
    <Sheet initialFocus={initialFocus} expanded={manual} title={manual ? tr('Choose chapters') : tr('Save offline')} overBottomNav
      subtitle={<span className="truncate">{title}</span>} onClose={onClose}
      lead={manual && <button ref={switchButton} type="button" aria-label={tr('Back')} onClick={switchView} disabled={saving}
        className="btn-key size-11 shrink-0"><IcChevronLeft width={18} height={18} aria-hidden className="rtl:rotate-180" /></button>}
      footer={
        <div className="pb-2" aria-live="polite">
          <p className="mb-2 truncate text-center text-xs text-fog-300" data-offline-preview>
            {manual ? selectedText(todo.length)
              : limited && !valid ? tr('Enter a positive whole number') : todo.length
                ? tr('Starting with {chapter}', { chapter: chapterLabel(todo[0]) }) : tr('Nothing to save in this selection')}
          </p>
          <button type="button" data-offline-save-confirm disabled={!todo.length || saving} onClick={save}
            className="btn-key btn-key-primary h-auto min-h-11 w-full py-2 text-sm">
            <IcDownload width={16} height={16} aria-hidden />
            {saving ? tr('Saving…') : !todo.length ? tr('Save offline')
              : todo.length === 1 ? tr('Save 1 chapter') : tr('Save {n} chapters', { n: todo.length })}
          </button>
        </div>
      }>
      <fieldset disabled={saving} className={manual ? 'h-full min-w-0' : 'min-w-0 [@media(min-height:620px)]:space-y-1 [@media(min-height:620px)]:pb-1.5'}>
        <legend className="sr-only">{tr('Chapters')}</legend>
        {manual ? (
          <ChapterChecklist books={books} ascending={ascending} saved={saved} queued={queued} picked={picked} onToggle={toggle} />
        ) : <>
          <div className="divide-y divide-ink-600/80 overflow-hidden rounded-2xl border border-ink-700 bg-ink-800">
            {choices.map(([value, label]) => {
              const selected = range === value;
              const adjustable = value === 'next' || value === 'first';
              return (
                <div key={value} className={`relative flex min-h-[45px] items-center gap-2 ps-3 text-sm leading-5 min-[350px]:gap-2.5 min-[350px]:text-[15px]
                  [@media(min-height:620px)]:min-h-13 has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-inset has-[:focus-visible]:ring-accent
                  ${adjustable ? 'pe-26' : 'pe-3'} ${selected ? 'bg-accent/10 font-semibold text-fog-50' : 'text-fog-200 hover:bg-fog-50/5'}`}>
                  <input ref={selected ? initialFocus : undefined} type="radio" name="offline-range" value={value}
                    aria-label={label} checked={selected} className="absolute inset-0 size-full cursor-pointer opacity-0"
                    onChange={() => {
                      if (limited && !valid) setDraft(String(initial[range]));
                      setRange(value);
                    }} />
                  <IcCheck width={18} height={18} strokeWidth={2.5} aria-hidden
                    className={`pointer-events-none shrink-0 text-accent ${selected ? '' : 'invisible'}`} />
                  {selected && adjustable ? <>
                    {/* The selected phrase doubles as a direct-entry target. Keep its space while editing. */}
                    <span className="relative flex min-h-11 min-w-0 items-center">
                      <input id="offline-count" type="number" aria-label={tr('Number of chapters')} min={1} step="1" inputMode="numeric"
                        value={drafts[value]} onChange={event => setDraft(event.target.value)} aria-invalid={!valid}
                        onFocus={event => event.currentTarget.select()}
                        onKeyDown={event => { if (event.key === 'Enter') initialFocus.current?.focus(); }}
                        className="field peer absolute inset-0 h-11 px-2 text-base opacity-0 focus:opacity-100" />
                      <span aria-hidden className="pointer-events-none [overflow-wrap:anywhere] peer-focus:invisible peer-hover:underline">{label}</span>
                    </span>
                    <div className="absolute end-2.5 flex h-8.5 items-center rtl:flex-row-reverse rounded-xl bg-fog-50/[0.06] text-lg font-normal text-fog-100 ring-1 ring-inset ring-fog-50/5">
                      <button type="button" aria-label={tr('Less')} disabled={!valid || count <= 1}
                        className="size-11 rounded-xl hover:text-accent disabled:opacity-40" onClick={() => setDraft(String(count - 1))}>−</button>
                      <span aria-hidden className="h-4 w-px bg-fog-50/15" />
                      <button type="button" aria-label={tr('More')} disabled={!valid || count >= books.length}
                        className="size-11 rounded-xl hover:text-accent disabled:opacity-40" onClick={() => setDraft(String(count + 1))}>+</button>
                    </div>
                  </> : <span aria-hidden className="pointer-events-none min-w-0 [overflow-wrap:anywhere]">{label}</span>}
                </div>
              );
            })}
          </div>
          <button type="button" ref={switchButton} className="flex min-h-11 w-full items-center justify-between gap-2 px-1 text-start text-sm font-medium text-accent" onClick={switchView}>
            {tr('Choose chapters')}<IcChevronRight width={16} height={16} aria-hidden className="rtl:rotate-180" />
          </button>
        </>}
      </fieldset>
    </Sheet>
  );
}
