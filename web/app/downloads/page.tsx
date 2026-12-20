'use client';
import { useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import { getCurrentUser } from '@/lib/api';
import { useLayer, useLayers } from '@/lib/layers';
import { controlOfflineJob, dismissOfflineJob, retryOfflineJob, useOfflineJobs } from '@/lib/offlineJobs';
import { OfflineJobProgress } from '@/components/OfflineJobProgress';
import { chapterOrderAsc } from '@/lib/chapterOrder';
import { offlineContinue, offlineProgress, orderOfflineChapters } from '@/lib/offlineReading';
import { readerHref } from '@/lib/healthLinks';
import { listDownloadsWithSizes, removeSavedCopies, storageEstimate, OfflineChapter } from '@/lib/downloads';
import { savedSeries, type OfflineSort } from '@/lib/offlineManagement';
import { OfflineCover } from '@/components/OfflineCover';
import { ConfirmDialog } from '@/components/ConfirmDialog';
import { runSmartOffline } from '@/lib/offlineSync';
import { bytes } from '@/lib/format';
import { useToast } from '@/components/Toast';
import { EmptyState } from '@/components/EmptyState';
import { ART } from '@/lib/art';
import { IcCheck, IcTrash, IcPlay, IcWifiOff, IcRefresh, IcChevronRight } from '@/components/icons';
import { t as tr } from '@/lib/i18n';
import { useRouter } from 'next/navigation';
import { isDesktop, serverReachableHint } from '@/lib/desktop';
import { canDownload, useAuth } from '@/lib/auth';
import { downloadsHref } from '@/lib/libraryView';

function hasSize(chapter: OfflineChapter): boolean {
  return chapter.sizeMeasured === true;
}

function savedSize(chapters: OfflineChapter[]): number | null {
  if (!chapters.every(hasSize)) return null;
  return chapters.reduce((total, chapter) => total + chapter.totalBytes, 0);
}

export default function DownloadsPage() {
  const { user, status } = useAuth();
  return <DeviceDownloads key={user?.id} user={user} status={status} />;
}

function DeviceDownloads({ user, status }: Pick<ReturnType<typeof useAuth>, 'user' | 'status'>) {
  const [items, setItems] = useState<OfflineChapter[]>([]);
  const [usage, setUsage] = useState({ usage: 0, quota: 0 });
  const [loaded, setLoaded] = useState(false);
  const [online, setOnline] = useState(true);
  const [syncing, setSyncing] = useState(false);
  const toolbarRef = useRef<HTMLDivElement>(null);
  const [expandedSeries, setExpandedSeries] = useState<Set<string>>(() => new Set());
  const [sort, setSort] = useState<OfflineSort>('recent');
  const [picking, setPicking] = useState(false);
  const [picked, setPicked] = useState<Set<string>>(() => new Set());
  const selecting = picking && items.length > 0;
  useLayer('toolbar', selecting, { ref: toolbarRef });
  const [asking, setAsking] = useState<{ copies: OfflineChapter[]; title?: string } | null>(null);
  const [removing, setRemoving] = useState(false);
  const toast = useToast();
  const router = useRouter();
  const ownerId = user?.id ?? null;
  const [revision, setRevision] = useState(0);
  const refresh = () => setRevision(value => value + 1);
  // Desktop hides the Offline tab and "Save offline" (the chapters are on this disk already), so this page there
  // is an empty "No downloads yet" pointing at controls the app does not show. A deep link to it -- the reader's
  // end-of-downloads button, an old bookmark -- goes to what "downloads" means on a desktop: what the app
  // fetched onto this PC, Library -> Downloads (v0.49.0; the library itself before there was such a view).
  const desktop = isDesktop();
  useEffect(() => { if (desktop) router.replace('/library/?view=downloads'); }, [desktop, router]);

  const jobs = useOfflineJobs(desktop ? null : ownerId);
  useEffect(() => {
    if (desktop || !ownerId) return;
    const controller = new AbortController();
    const isCurrent = () => !controller.signal.aborted && getCurrentUser() === ownerId;
    const showChapters = (chapters: OfflineChapter[]) => {
      if (!isCurrent()) return;
      setItems(chapters);
      if (!chapters.length) {
        setPicking(false);
        setPicked(new Set());
      }
      setLoaded(true);
    };
    void listDownloadsWithSizes(ownerId, showChapters, controller.signal).then(showChapters);
    void storageEstimate().then(u => { if (isCurrent()) setUsage(u); });
    return () => controller.abort();
  }, [desktop, ownerId, revision]);
  useEffect(() => {
    setOnline(serverReachableHint());
    const on = () => setOnline(true);
    const off = () => setOnline(false);
    const onVisibilityChange = () => { if (document.visibilityState === 'visible') refresh(); };
    window.addEventListener('online', on);
    window.addEventListener('offline', off);
    window.addEventListener('uchiyomi-offline-chapters-changed', refresh);
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => {
      window.removeEventListener('online', on);
      window.removeEventListener('offline', off);
      window.removeEventListener('uchiyomi-offline-chapters-changed', refresh);
      document.removeEventListener('visibilitychange', onVisibilityChange);
    };
  }, []);

  if (desktop) return null;

  const changeJob = async (id: string, action: 'retry' | 'dismiss' | 'pause' | 'resume' | 'cancel') => {
    if (!ownerId || getCurrentUser() !== ownerId) return;
    try {
      if (action === 'retry') await retryOfflineJob(ownerId, id);
      else if (action === 'dismiss') await dismissOfflineJob(ownerId, id);
      else await controlOfflineJob(ownerId, id, action);
    } catch {
      if (getCurrentUser() === ownerId)
        toast(tr('Could not update this download'), 'error');
    }
  };

  const toggleSeries = (id: string) => {
    setExpandedSeries(previous => {
      const next = new Set(previous);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const selected = items.filter(item => picked.has(item.bookId));
  const finished = items.filter(item => item.lastCompleted);
  const togglePicked = (copies: OfflineChapter[]) => {
    setPicked(current => {
      const next = new Set(current);
      const checked = copies.every(c => current.has(c.bookId));
      for (const copy of copies) {
        if (checked) next.delete(copy.bookId);
        else next.add(copy.bookId);
      }
      return next;
    });
  };

  const remove = async () => {
    if (!asking || removing || !ownerId) return;
    setRemoving(true);
    try {
      const n = await removeSavedCopies(ownerId, asking.copies);
      if (getCurrentUser() !== ownerId) return;
      if (!n) refresh();
      toast(n === 1 ? tr('Deleted 1 chapter') : tr('Deleted {n} chapters', { n }), 'success');
      setPicked(new Set());
      setPicking(false);
    } catch {
      if (getCurrentUser() === ownerId) toast(tr('Could not remove all selected chapters'), 'error');
    } finally {
      setRemoving(false);
      setAsking(null);
    }
  };

  const sync = async () => {
    if (syncing || !ownerId || getCurrentUser() !== ownerId) return;
    setSyncing(true);
    // One card, in one language: the result takes the busy card's place (the same key).
    toast(tr('Syncing favorites…'), 'info', { busy: true, key: 'sync' });
    const n = await runSmartOffline(5);
    if (getCurrentUser() !== ownerId) return;
    toast(!n ? tr('Already up to date') : n === 1 ? tr('Downloaded 1 chapter') : tr('Downloaded {n} chapters', { n }), 'success', { key: 'sync' });
    refresh();
    setSyncing(false);
  };

  const groups = savedSeries(items, sort);
  const totalBytes = savedSize(items);
  const ascending = chapterOrderAsc(user?.settings);
  // The server's covers only while it answers this account; else the saved pages (components/OfflineCover.tsx).
  const coverOnline = online && status === 'authed';

  return (
    <div className="min-h-screen-d">
      <header className="safe-top sticky top-0 z-30 bg-ink-950/85 px-5 pb-3 backdrop-blur-xl lg:static lg:bg-transparent lg:px-0 lg:pt-6 lg:backdrop-blur-none">
        <div className="flex items-center justify-between">
          <h1 className="font-display text-2xl font-bold tracking-tight lg:text-3xl">{tr('Offline')}</h1>
          <button onClick={sync} disabled={syncing || !online} className="btn-key h-9">
            <IcRefresh width={15} height={15} className={syncing ? 'animate-spin text-accent' : ''} /> {syncing ? tr('Syncing…') : tr('Sync now')}
          </button>
        </div>
        {/* Reserve the Delete all button's height while a save is queued, so the first chapter landing does not push
            the page down. Only then: an Offline page with nothing saved or queued keeps its old, shorter header. */}
        <div className={`mt-1 flex items-center gap-2 text-xs text-fog-500${jobs.length > 0 ? ' min-h-8' : ''}`}>
          <span data-offline-summary>{items.length === 1 ? tr('1 chapter') : tr('{n} chapters', { n: items.length })}
            {items.length > 0 && totalBytes != null && <> · {bytes(totalBytes)}</>}</span>
          {!online && <span className="inline-flex items-center gap-1 text-accent"><IcWifiOff width={13} height={13} /> {tr('offline')}</span>}
          {/* ⚠️ Hidden while selecting, but its space is kept: unmounting it shrinks the header and every saved series
              under it jumps up the moment Select is pressed (e2e "selecting chapters moved the series or its rows"). */}
          {items.length > 0 && (
            <button onClick={() => setAsking({ copies: items })} disabled={selecting} aria-hidden={selecting || undefined}
              tabIndex={selecting ? -1 : undefined} className={`btn-key btn-key-danger ms-auto${selecting ? ' invisible' : ''}`}>
              <IcTrash width={13} height={13} />{tr('Delete all')}</button>
          )}
        </div>
        {usage.quota > 0 && (
          <div className="mt-3">
            <div className="h-1.5 overflow-hidden rounded-[2px] bg-ink-700">
              <div className="h-full bg-accent" style={{ width: `${Math.min(100, (usage.usage / usage.quota) * 100)}%` }} />
            </div>
            <p className="mt-1 text-[11px] text-fog-500">{tr('{used} of {total} device storage used', { used: bytes(usage.usage), total: bytes(usage.quota) })}</p>
          </div>
        )}
      </header>

      {/* This page is this device's copies, and only them (v0.49.0). What the server fetches moved to Library ->
          Downloads; one line says so, for whoever learned to look here since v0.48.1 -- and only online and
          signed in, since offline there is no server to show, and it asks the server nothing itself. */}
      {online && status === 'authed' && canDownload(user) && (
        <p data-server-downloads-pointer className="px-5 pt-3 text-xs text-fog-500 lg:px-0">
          <Link href={downloadsHref()} className="hover:text-fog-200 hover:underline">{tr('What the server fetches is under Library → Downloads.')}</Link>
        </p>
      )}

      {jobs.length > 0 && (
        <section id="offline-jobs" aria-labelledby="offline-jobs-heading" className="space-y-2 px-5 pt-4 lg:px-0">
          <h2 id="offline-jobs-heading" className="font-display text-lg font-semibold">{tr('Offline downloads')}</h2>
          {jobs.map(job => <OfflineJobProgress key={job.id} job={job}
            onControl={action => void changeJob(job.id, action)}
            onRetry={() => void changeJob(job.id, 'retry')} onDismiss={() => void changeJob(job.id, 'dismiss')} />)}
        </section>
      )}

      {items.length > 0 && (
        <div className="flex items-center justify-between gap-2 px-5 pt-4 lg:px-0">
          <label className="flex min-w-0 items-center gap-2 text-xs text-fog-400">
            <span className="shrink-0">{tr('Sort by')}</span>
            <select value={sort} onChange={e => setSort(e.target.value as OfflineSort)}
              className="field w-auto min-w-0 max-w-44 cursor-pointer py-2 text-xs [color-scheme:dark]">
              <option value="recent">{tr('Recently saved')}</option>
              <option value="size">{tr('Largest first')}</option>
              <option value="title">{tr('Title')}</option>
            </select>
          </label>
          <button type="button" aria-pressed={selecting} data-offline-select
            className={`btn-key h-9 min-w-18 ${selecting ? 'btn-key-accent' : ''}`}
            onClick={() => { setPicking(!selecting); setPicked(new Set()); }}>
            {selecting ? tr('Done') : tr('Select')}
          </button>
        </div>
      )}

      {loaded && items.length === 0 && jobs.length === 0 ? (
        <EmptyState art={ART.emptyDownloads} title={tr('No downloads yet')}
          sub={online
            ? tr('Tap the download icon on any chapter — or turn on Keep favorites offline under Profile → Settings → Downloads — to read offline. Perfect for flights and commutes.')
            : tr('Nothing is saved on this device, and there is no connection to fetch anything with. Reconnect and download a chapter to read it here.')}
          cta={online ? { href: '/library', label: tr('Browse library') } : undefined} />
      ) : (
        <div className="board px-5 pt-4 lg:px-0" data-offline-series-list>
          {groups.map(({ id: seriesId, title, chapters, size: seriesBytes }) => {
            const reading = offlineContinue(chapters);
            const expanded = expandedSeries.has(seriesId);
            const pickedCount = selecting ? chapters.filter(c => picked.has(c.bookId)).length : 0;
            const listId = `offline-chapters-${seriesId}`;
            return (
              <section key={seriesId} className="card overflow-hidden" data-offline-series={seriesId}>
                <div className="flex items-center gap-1 p-2 sm:gap-2">
                  <h2 className="min-w-0 flex-1">
                    <button type="button" onClick={() => toggleSeries(seriesId)} aria-expanded={expanded} aria-controls={listId}
                      aria-label={title} aria-describedby={`${listId}-summary`}
                      className="flex w-full items-center gap-2 rounded-lg p-1 text-start transition-colors hover:bg-white/[0.04] sm:gap-3">
                      <OfflineCover key={String(coverOnline)} seriesId={seriesId} bookId={chapters[0].bookId} online={coverOnline} />
                      <span className="min-w-0 flex-1">
                        <span className="line-clamp-2 font-display text-base font-semibold leading-tight text-fog-100">{title}</span>
                        <span id={`${listId}-summary`} className="mt-1 block text-2xs text-fog-500">
                          {chapters.length === 1 ? tr('1 chapter') : tr('{n} chapters', { n: chapters.length })}
                          {seriesBytes != null && <> · {bytes(seriesBytes)}</>}
                        </span>
                      </span>
                      <IcChevronRight aria-hidden width={16} height={16} className={`shrink-0 text-fog-400 ${expanded ? 'rotate-90' : 'rtl:rotate-180'}`} />
                    </button>
                  </h2>
                  {selecting ? (
                    <SelectionCheck label={tr('Select {title}', { title })}
                      checked={pickedCount === chapters.length} partial={pickedCount > 0 && pickedCount < chapters.length}
                      onChange={() => togglePicked(chapters)} />
                  ) : (
                    <button onClick={() => setAsking({ copies: chapters, title })}
                      className="btn-key btn-key-danger size-11 px-0" aria-label={tr('Delete all of {title}', { title })} title={tr('Delete all of {title}', { title })}>
                      <IcTrash width={15} height={15} />
                    </button>
                  )}
                </div>
                {reading && (
                  <Link href={readerHref(reading.bookId)} data-offline-continue inert={selecting}
                    aria-label={[title, reading.label, reading.caption].filter(Boolean).join(' · ')}
                    className="mx-3 mb-3 flex min-h-11 flex-wrap items-center gap-x-2 gap-y-0.5 rounded-lg bg-accent-soft px-3 py-2 text-xs text-accent hover:bg-accent/20 inert:opacity-60">
                    <span className="inline-flex min-w-0 items-center gap-2 font-semibold">
                      <IcPlay aria-hidden width={14} height={14} className="shrink-0" />
                      <span className="truncate">{reading.label}</span>
                    </span>
                    {reading.caption && <span className="truncate text-fog-400">{reading.caption}</span>}
                  </Link>
                )}
                <ul id={listId} hidden={!expanded} className="divide-y divide-ink-800/70 border-t border-ink-800/70">
                  {orderOfflineChapters(chapters, ascending).map((c) => {
                    const progress = offlineProgress(c);
                    return (
                      <li key={c.bookId} className="relative flex items-center gap-2 px-2 py-1.5">
                        <Link href={readerHref(c.bookId)} inert={selecting}
                          className="flex min-w-0 flex-1 items-center gap-3 rounded-lg px-1.5 py-1.5 transition-colors hover:bg-white/[0.04]">
                          <span aria-hidden className="grid h-8 w-8 shrink-0 place-items-center rounded-lg bg-accent-soft text-accent"><IcPlay width={14} height={14} /></span>
                          <span className="min-w-0">
                            <span className="block truncate text-sm text-fog-100">{c.title}</span>
                            <span className="block text-2xs text-fog-500">
                              {progress ? <span className="text-fog-300">{progress}</span>
                                : c.pageCount === 1 ? tr('1 page') : tr('{n} pages', { n: c.pageCount })}
                              {hasSize(c) && <> · {bytes(c.totalBytes)}</>}
                            </span>
                          </span>
                        </Link>
                        {selecting ? (
                          <SelectionCheck row checked={picked.has(c.bookId)} label={tr('Select {title}', { title: c.title })}
                            onChange={() => togglePicked([c])} />
                        ) : (
                          <button onClick={() => setAsking({ copies: [c] })} className="btn-key size-11 px-0"
                            aria-label={tr('Delete')} title={tr('Delete')}>
                            <IcTrash width={15} height={15} />
                          </button>
                        )}
                      </li>
                    );
                  })}
                </ul>
              </section>
            );
          })}
        </div>
      )}

      {selecting && <>
        <SelectionRoom />
        <div ref={toolbarRef} className="fixed inset-x-0 bottom-[calc(5.75rem+env(safe-area-inset-bottom))] z-40 border-t border-ink-700 bg-ink-950/95 px-2 py-3 backdrop-blur-xl sm:px-4 lg:bottom-0 lg:start-[var(--rail-w)] lg:pb-[max(0.75rem,env(safe-area-inset-bottom))]" data-selection-toolbar>
          <div className="mx-auto flex max-w-3xl flex-wrap items-center gap-1.5 sm:gap-2">
            <button className="btn-key h-9 px-2 sm:px-3" onClick={() => togglePicked(items)}>
              {selected.length === items.length ? tr('Deselect all') : tr('Select all')}
            </button>
            {finished.length > 0 && <button className="btn-key h-9 px-2 sm:px-3" onClick={() => setPicked(new Set(finished.map(c => c.bookId)))}>
              {tr('Select finished')}
            </button>}
            <button className="btn-key btn-key-danger ms-auto h-9 px-2 enabled:text-rose-300 sm:px-3" disabled={!selected.length}
              onClick={() => setAsking({ copies: selected })}>
              <IcTrash width={14} height={14} className="hidden sm:block" /> {tr('Delete ({n})', { n: selected.length })}
            </button>
          </div>
        </div>
      </>}

      {asking && (
        <ConfirmDialog
          title={asking.title
            ? (asking.copies.length === 1 ? tr('Delete the downloaded chapter of “{title}”?', { title: asking.title })
              : tr('Delete all {n} downloaded chapters of “{title}”?', { n: asking.copies.length, title: asking.title }))
            : (asking.copies.length === 1 ? tr('Delete the downloaded chapter on this device?')
              : asking.copies.length === items.length ? tr('Delete all {n} downloaded chapters on this device?', { n: asking.copies.length })
              : tr('Delete selected chapters?'))}
          body={tr('Only copies on this device will be deleted. Chapters no longer on the server cannot be downloaded again.')}
          confirmLabel={asking.copies.length > 1 ? tr('Delete ({n})', { n: asking.copies.length }) : tr('Delete')}
          busy={removing}
          danger
          onConfirm={() => void remove()}
          onClose={() => { if (!removing) setAsking(null); }}
        />
      )}
    </div>
  );
}

// Match the series page's toolbar clearance, including when translated buttons wrap.
function SelectionRoom() {
  const { toolbarHeight } = useLayers();
  return <div aria-hidden style={{ height: `calc(${toolbarHeight}px + env(safe-area-inset-bottom) + 1rem)` }} />;
}

function SelectionCheck({ checked, partial = false, label, onChange, row = false }: {
  checked: boolean; partial?: boolean; label: string; onChange: () => void; row?: boolean;
}) {
  return (
    <label className={`grid size-11 shrink-0 cursor-pointer place-items-center ${row ? 'after:absolute after:inset-0' : ''}`}>
      <input type="checkbox" className="peer sr-only" aria-label={label} checked={checked}
        ref={input => { if (input) input.indeterminate = partial; }} onChange={onChange} />
      <span aria-hidden className="grid size-6 place-items-center rounded-full border border-ink-500 text-black peer-checked:border-accent peer-checked:bg-accent peer-indeterminate:border-accent peer-indeterminate:bg-accent peer-focus-visible:ring-2 peer-focus-visible:ring-accent peer-focus-visible:ring-offset-2 peer-focus-visible:ring-offset-ink-900">
        {partial ? <span className="h-0.5 w-3 rounded bg-current" /> : checked && <IcCheck width={15} height={15} />}
      </span>
    </label>
  );
}
