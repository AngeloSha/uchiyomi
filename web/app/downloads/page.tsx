'use client';
import { useEffect, useState } from 'react';
import Link from 'next/link';
import { getCurrentUser } from '@/lib/api';
import { chapterOrderAsc } from '@/lib/chapterOrder';
import { offlineContinue, offlineProgress, orderOfflineChapters } from '@/lib/offlineReading';
import { readerHref } from '@/lib/healthLinks';
import { listDownloadsWithSizes, deleteDownload, deleteSeriesDownloads, clearAllDownloads, OfflineChapter } from '@/lib/downloads';
import { OfflineCover } from '@/components/OfflineCover';
import { ConfirmDialog } from '@/components/ConfirmDialog';
import { runSmartOffline } from '@/lib/offlineSync';
import { bytes } from '@/lib/format';
import { useToast } from '@/components/Toast';
import { EmptyState } from '@/components/EmptyState';
import { ART } from '@/lib/art';
import { IcTrash, IcPlay, IcWifiOff, IcRefresh, IcChevronRight } from '@/components/icons';
import { t as tr } from '@/lib/i18n';
import { useRouter } from 'next/navigation';
import { isDesktop, serverReachableHint } from '@/lib/desktop';
import { useAuth } from '@/lib/auth';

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
  const [loaded, setLoaded] = useState(false);
  const [online, setOnline] = useState(true);
  const [syncing, setSyncing] = useState(false);
  const [expandedSeries, setExpandedSeries] = useState<Set<string>>(() => new Set());
  // What a delete asks first (ConfirmDialog, UI refresh: it was window.confirm).
  const [asking, setAsking] = useState<{ kind: 'series'; seriesId: string; title: string; count: number } | { kind: 'all' } | null>(null);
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

  useEffect(() => {
    if (desktop || !ownerId) return;
    const controller = new AbortController();
    const isCurrent = () => !controller.signal.aborted && getCurrentUser() === ownerId;
    const showChapters = (chapters: OfflineChapter[]) => {
      if (!isCurrent()) return;
      setItems(chapters);
      setLoaded(true);
    };
    void listDownloadsWithSizes(ownerId, showChapters, controller.signal).then(showChapters);
    return () => controller.abort();
  }, [desktop, ownerId, revision]);
  useEffect(() => {
    setOnline(serverReachableHint());
    const on = () => setOnline(true);
    const off = () => setOnline(false);
    const onVisibilityChange = () => { if (document.visibilityState === 'visible') refresh(); };
    window.addEventListener('online', on);
    window.addEventListener('offline', off);
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => {
      window.removeEventListener('online', on);
      window.removeEventListener('offline', off);
      document.removeEventListener('visibilitychange', onVisibilityChange);
    };
  }, []);

  if (desktop) return null;

  const toggleSeries = (id: string) => {
    setExpandedSeries(previous => {
      const next = new Set(previous);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const remove = async (bookId: string) => {
    await deleteDownload(bookId, ownerId);
    refresh();
  };

  // Every count on this page is one pair of keys, in the reader's words: they were English in every language, and
  // "Deleted 1 chapters" in English (v0.49.1).
  const deleted = (n: number) => (n === 1 ? tr('Deleted 1 chapter') : tr('Deleted {n} chapters', { n }));

  const removeSeries = async (seriesId: string) => {
    const n = await deleteSeriesDownloads(seriesId, ownerId);
    if (getCurrentUser() !== ownerId) return;
    toast(deleted(n), 'success');
    refresh();
  };

  const removeAll = async () => {
    const n = await clearAllDownloads(ownerId);
    if (getCurrentUser() !== ownerId) return;
    toast(deleted(n), 'success');
    refresh();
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

  // By series -- its id, not its title: two series may share one.
  const groups = items.reduce<Record<string, OfflineChapter[]>>((acc, c) => {
    (acc[c.seriesId] ||= []).push(c);
    return acc;
  }, {});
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
        <div className="mt-1 flex items-center gap-2 text-xs text-fog-500">
          <span data-offline-summary>{items.length === 1 ? tr('1 chapter') : tr('{n} chapters', { n: items.length })}
            {items.length > 0 && totalBytes != null && <> · {bytes(totalBytes)}</>}</span>
          {!online && <span className="inline-flex items-center gap-1 text-accent"><IcWifiOff width={13} height={13} /> {tr('offline')}</span>}
          {items.length > 0 && (
            <button onClick={() => setAsking({ kind: 'all' })} className="btn-key btn-key-danger ms-auto">
              <IcTrash width={13} height={13} />{tr('Delete all')}</button>
          )}
        </div>
      </header>

      {loaded && items.length === 0 ? (
        <EmptyState art={ART.emptyDownloads} title={tr('No downloads yet')}
          sub={online
            ? tr('Tap the download icon on any chapter — or turn on Keep favorites offline under Profile → Settings → Downloads — to read offline. Perfect for flights and commutes.')
            : tr('Nothing is saved on this device, and there is no connection to fetch anything with. Reconnect and download a chapter to read it here.')}
          cta={/* no cta offline: it points at the library, which is built entirely from the server */
            online ? { href: '/library', label: tr('Browse library') } : undefined} />
      ) : (
        <div className="board px-5 pt-4 lg:px-0" data-offline-series-list>
          {Object.entries(groups).map(([seriesId, chapters]) => {
            const title = chapters[0].seriesTitle;
            const seriesBytes = savedSize(chapters);
            const reading = offlineContinue(chapters);
            const expanded = expandedSeries.has(seriesId);
            const listId = `offline-chapters-${seriesId}`;
            return (
              <section key={seriesId} className="card overflow-hidden" data-offline-series={seriesId}>
                <div className="flex items-center gap-2 p-2">
                  <h2 className="min-w-0 flex-1">
                    <button type="button" onClick={() => toggleSeries(seriesId)} aria-expanded={expanded} aria-controls={listId}
                      aria-label={title} aria-describedby={`${listId}-summary`}
                      className="flex w-full items-center gap-3 rounded-lg p-1 text-start transition-colors hover:bg-white/[0.04]">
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
                  <button onClick={() => setAsking({ kind: 'series', seriesId, title, count: chapters.length })}
                    className="btn-key btn-key-danger w-8 shrink-0 px-0" aria-label={tr('Delete all of {title}', { title })} title={tr('Delete all of {title}', { title })}>
                    <IcTrash width={14} height={14} />
                  </button>
                </div>
                {reading && (
                  <Link href={readerHref(reading.bookId)} data-offline-continue
                    aria-label={[title, reading.label, reading.caption].filter(Boolean).join(' · ')}
                    className="mx-3 mb-3 flex min-h-11 flex-wrap items-center gap-x-2 gap-y-0.5 rounded-lg bg-accent-soft px-3 py-2 text-xs text-accent hover:bg-accent/20">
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
                      <li key={c.bookId} className="flex items-center gap-2 px-2 py-1.5">
                        <Link href={readerHref(c.bookId)} className="flex min-w-0 flex-1 items-center gap-3 rounded-lg px-1.5 py-1.5 transition-colors hover:bg-white/[0.04]">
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
                        <button onClick={() => remove(c.bookId)} className="btn-key w-8 shrink-0 px-0" aria-label={tr('Delete')} title={tr('Delete')}>
                          <IcTrash width={14} height={14} />
                        </button>
                      </li>
                    );
                  })}
                </ul>
              </section>
            );
          })}
        </div>
      )}

      {asking && (
        <ConfirmDialog
          title={asking.kind === 'all'
            ? (items.length === 1 ? tr('Delete the downloaded chapter on this device?') : tr('Delete all {n} downloaded chapters on this device?', { n: items.length }))
            : (asking.count === 1 ? tr('Delete the downloaded chapter of “{title}”?', { title: asking.title }) : tr('Delete all {n} downloaded chapters of “{title}”?', { n: asking.count, title: asking.title }))}
          body={tr('Only the copies on this device. The chapters stay on the server.')}
          confirmLabel={tr('Delete')}
          danger
          onConfirm={() => { const a = asking; setAsking(null); if (a.kind === 'all') void removeAll(); else void removeSeries(a.seriesId); }}
          onClose={() => setAsking(null)}
        />
      )}
    </div>
  );
}
