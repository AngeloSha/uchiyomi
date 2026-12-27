'use client';
import { useEffect, useMemo, useRef, useState } from 'react';
import Link from 'next/link';
import { useRouter, useSearchParams } from 'next/navigation';
import { getCurrentUser } from '@/lib/api';
import { useAuth } from '@/lib/auth';
import { chapterOrderAsc } from '@/lib/chapterOrder';
import { DEVICE_SORT_GROUPS, deviceMatches, deviceSeries } from '@/lib/deviceLibrary';
import { listDownloads, type OfflineChapter } from '@/lib/downloads';
import { t as tr } from '@/lib/i18n';
import { gridClass, libraryLayoutOn, setLibraryLayout, type LibraryLayout } from '@/lib/libraryLayout';
import { isDesktop } from '@/lib/desktop';
import { refreshOfflineSeriesMetadata } from '@/lib/offlineSeriesMetadata';
import { useOfflineStatus } from '@/lib/useOfflineStatus';
import { sortDirOf } from '@/lib/librarySort';
import { deviceOnly, deviceParams, deviceLibraryHref } from '@/lib/libraryView';
import { AdultRevealButton, useAdultShown } from './AdultToggle';
import { DeviceCover } from './DeviceCover';
import { SavedSeriesCard } from './cards';
import { LibrarySortSheet, LibraryToolbar } from './LibraryToolbar';
import { IcDownload } from './icons';

const localSorts = DEVICE_SORT_GROUPS.flatMap(group => group.sorts);

/** Read once while Series is mounted, so the toolbar never waits for storage when switching shelves. */
function useSavedChapters(owner: string | undefined, offline: boolean) {
  const refresh = useRef<() => Promise<void>>(async () => {});
  const [snapshot, setSnapshot] = useState<{ owner: string; chapters: OfflineChapter[] }>();
  useEffect(() => {
    if (!owner || isDesktop()) return;
    const controller = new AbortController();
    let generation = 0;
    const live = () => !controller.signal.aborted && getCurrentUser() === owner;
    const read = async () => {
      const current = ++generation;
      const chapters = await listDownloads(owner);
      if (current !== generation || !live()) return;
      setSnapshot({ owner, chapters });
      return chapters;
    };
    const load = async () => {
      const chapters = await read();
      if (offline || !chapters?.length) return;
      // A progress event may have read the old ratings while the refresh was in flight.
      if (await refreshOfflineSeriesMetadata(chapters, owner, controller.signal) && live()) await read();
    };
    refresh.current = load;
    void load();
    window.addEventListener('uchiyomi-offline-chapters-changed', load);
    window.addEventListener('pageshow', load);
    document.addEventListener('visibilitychange', load);
    return () => {
      refresh.current = async () => {};
      controller.abort();
      window.removeEventListener('uchiyomi-offline-chapters-changed', load);
      window.removeEventListener('pageshow', load);
      document.removeEventListener('visibilitychange', load);
    };
  }, [owner, offline]);
  return { saved: owner && snapshot?.owner === owner ? snapshot.chapters : undefined, refresh: () => refresh.current() };
}

export function useDeviceView() {
  const { user } = useAuth();
  const params = useSearchParams();
  const router = useRouter();
  const offline = useOfflineStatus();
  const activeFilter = offline || (deviceOnly(params) && !isDesktop());
  const current = params.toString();
  useEffect(() => {
    // Earlier shares put the series detail on the Library route.
    if (activeFilter && params.get('series')) router.replace(deviceLibraryHref(params.get('series')!, undefined, current));
    // Offline alone never writes the filter into the address: back online it would stay on, and show a reader who saved
    // nothing an empty Library.
  }, [activeFilter, current, params, router]);

  const { saved, refresh } = useSavedChapters(user?.id, offline);
  const shown = useAdultShown();
  const query = params.get('q')?.trim() ?? '';
  const ascending = chapterOrderAsc(user?.settings);
  const owner = user?.id;
  const collection = useMemo(() => activeFilter && saved && owner ? deviceSeries(saved, owner, ascending) : undefined,
    [activeFilter, saved, owner, ascending]);
  const key = params.get('sort') || user?.settings?.librarySort;
  const chosen = localSorts.find(sort => sort.key === key);
  const active = chosen ?? localSorts.find(sort => sort.key === 'az')!;
  const dir = chosen
    ? sortDirOf(chosen, params.get('dir'), params.has('sort') ? null : user?.settings?.librarySortDir)
    : 'asc';
  const matches = useMemo(() => collection && deviceMatches(collection, query, active.key, dir, shown),
    [collection, query, active, dir, shown]);
  const canReveal = collection?.some(({ metadata: m }) =>
    m && m.adultHiding !== false && (m.adultConfigured ?? m.adult));
  if (!activeFilter) return null;

  const setParam = (name: string, value: string) => {
    const next = deviceParams(current);
    if (value) next.set(name, value); else next.delete(name);
    if (name === 'sort') next.delete('dir');
    if (name === 'dir') next.set('sort', active.key);
    router.replace(`/library/?${next}`, { scroll: false });
  };
  const sort = {
    active, dir, groups: DEVICE_SORT_GROUPS,
    onSort: (key: string) => setParam('sort', key), onDir: (value: string) => setParam('dir', value),
  };
  return { owner, offline, refresh, matches, current, canReveal, query, sort, onSearch: (value: string) => setParam('q', value) };
}

export type DeviceView = NonNullable<ReturnType<typeof useDeviceView>>;

export function DeviceCards({ view, layout, coverRefresh }: { view: DeviceView; layout: LibraryLayout; coverRefresh?: number }) {
  const { matches, query, current, offline } = view;
  if (!matches) return null;
  if (!matches.length) return <p className="col-span-full py-4 text-center text-sm text-fog-400">
    {query || view.canReveal ? tr('No match found') : tr('No downloads yet')}
  </p>;
  return matches.map((series, index) => (
    <SavedSeriesCard key={series.id} series={series} layout={layout}
      note={series.chapters.length === 1 ? tr('1 chapter') : tr('{n} chapters', { n: series.chapters.length })}
      href={deviceLibraryHref(series.id, query, current)}
      cover={<DeviceCover key={series.cover.bookId} chapter={series.cover} online={!offline} eager={index < 12} coverRefresh={coverRefresh}
        className="h-full w-full transition-transform duration-500 group-hover:scale-[1.07]" />} />
  ));
}

/** Cold offline launches have no server-backed toolbar queries or admin actions. */
export function DeviceLibrary({ view }: { view: DeviceView }) {
  const { matches, query, sort, canReveal } = view;
  const [layout, setLayout] = useState<LibraryLayout>(libraryLayoutOn);
  const [sortSheet, setSortSheet] = useState(false);
  return (
    <div className="min-h-screen-d" data-device-library>
      <header className="safe-top sticky top-0 z-30 bg-ink-950/85 px-4 pb-3 backdrop-blur-xl lg:contents">
        <div className="flex flex-wrap items-center justify-between gap-2 lg:pt-6">
          <h1 className="font-display text-2xl font-bold tracking-tight lg:text-3xl">{tr('Library')}</h1>
          <Link prefetch={false} href="/downloads/" className="btn-key min-h-10 text-sm">
            <IcDownload width={15} height={15} aria-hidden />{tr('Manage downloads')}
          </Link>
        </div>
        <p className="mt-2 min-h-4 text-xs text-fog-500" data-library-count>
          {matches && (query
            ? (matches.length === 1 ? tr('1 series matches') : tr('{n} series match', { n: matches.length }))
            : (matches.length === 1 ? tr('1 series') : tr('{n} series', { n: matches.length })))}
        </p>
        <LibraryToolbar {...sort} onSortSheet={() => setSortSheet(true)}
          q={query} onSearch={view.onSearch}
          layout={layout} onLayout={value => { setLayout(value); setLibraryLayout(value); }}
          device={{ active: true, offline: true, onToggle: () => {} }}
          adult={canReveal && <AdultRevealButton offline />}
          className="mt-3 lg:sticky lg:top-[var(--topbar-h)] lg:z-20 lg:mt-4 lg:border-b lg:border-ink-800/60 lg:bg-ink-950/80 lg:py-3 lg:backdrop-blur-xl"
        />
      </header>
      {sortSheet && <LibrarySortSheet {...sort} onClose={() => setSortSheet(false)} />}
      <div data-library-grid data-layout={layout} aria-busy={!matches} className={`relative isolate ${gridClass(layout)}`}>
        <DeviceCards view={view} layout={layout} />
      </div>
    </div>
  );
}
