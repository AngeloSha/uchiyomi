'use client';
import { useEffect, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '@/lib/api';
import { adultShown, setAdultShown, onAdultChange } from '@/lib/adult';
import { t as tr } from '@/lib/i18n';

export interface LibraryRow { id: string; name: string; adult?: boolean }

/** The library list, shared by the toggle and by whatever renders library tabs. */
export function useLibraries() {
  return useQuery({
    queryKey: ['libraries'],
    queryFn: () => api<LibraryRow[]>('/api/libraries'),
    staleTime: 5 * 60 * 1000,
  });
}

/**
 * Whether the server's 18+ filter names any genre or source (Admin → Settings → 18+ filter), as this
 * viewer meets it.
 *
 * The toggle's own check only knows about 18+ LIBRARIES. An install whose only adult content is a genre on
 * that list (the common case the setting exists for) had the filter on and no switch to turn it off on
 * Library or Home, so the screens that show library series pass this as `alsoWhen` -- the same way
 * Discover passes its hidden-source count. A yes/no only: the lists themselves are admin settings. Always
 * asked without `adult=1`, and the answer does not depend on the reveal, so it has one key.
 */
function useAdultFilter() {
  const { data } = useQuery({
    queryKey: ['adult-filter'],
    queryFn: () => api<{ configured: boolean; hiding?: boolean }>('/api/adult-filter'),
    staleTime: 5 * 60 * 1000,
  });
  return data;
}
export function useAdultFilterConfigured(): boolean {
  return useAdultFilter()?.configured === true;
}

/**
 * Whether this server hides 18+ at all (#406): an admin turns it off for a server only adults use (Admin → Settings →
 * Hide 18+ until someone shows it). Off, there is nothing to reveal, so Show 18+ and the banner render nothing anywhere.
 * Hiding until the server has answered, so nothing flashes in and out on a server that does hide.
 */
export function useAdultHiding(): boolean {
  return useAdultFilter()?.hiding !== false;
}

/** Whether 18+ is currently revealed, kept in sync with the cookie another tab may have changed. */
export function useAdultShown(): boolean {
  // Starts false and is corrected after mount: this app is a static export, so the first render happens at
  // build time where there is no document to read a cookie from, and guessing would mean a hydration
  // mismatch on every load for anyone who had revealed.
  const [on, setOn] = useState(false);
  useEffect(() => {
    const sync = () => setOn(adultShown());
    sync();
    const off = onAdultChange(sync);
    // Another tab can flip it, and returning to a backgrounded tab is when a stale one would be noticed.
    window.addEventListener('focus', sync);
    return () => { off(); window.removeEventListener('focus', sync); };
  }, []);
  return on;
}

/**
 * Reveal libraries rated 18+, for this browser session.
 *
 * Renders nothing at all unless this account actually holds an 18+ library, because for almost every
 * install it is a control with nothing behind it. `/api/libraries` reports `adult` for exactly this, and it
 * already drops libraries above the viewer's age cap — so an account that may not open the 18+ shelf never
 * sees the button that would reveal it.
 *
 * `alsoWhen` is a second reason to render, for a screen that knows of something else the reveal is hiding.
 * Discover passes `hiddenAdult > 0` from `/api/sources`: since v0.42.0 the reveal also hides adult
 * PROVIDERS, and an install with adult sources and no 18+ library would otherwise lose them with no button
 * anywhere to ask for them back. Library and Home pass `useAdultFilterConfigured()`, for the admin's
 * 18+ genres and sources. It only ever adds a reason; the library check alone still renders it.
 *
 * Flipping it invalidates every query rather than a chosen list. The reveal changes what a dozen endpoints
 * return — the home rails, search, genres and their counts, collections, updates, history, bookmarks, and
 * now the Discover source list — and enumerating them here would be one more list to forget to update.
 */
export function AdultToggle({ className = '', alsoWhen = false }: { className?: string; alsoWhen?: boolean }) {
  const { data: libs } = useLibraries();
  const hiding = useAdultHiding();

  if (!hiding) return null;
  if (!alsoWhen && !(libs ?? []).some((l) => l.adult)) return null;

  return <AdultRevealButton className={className} />;
}

/** The offline shelf gets its rating information from saved copies. It never needs to query libraries. */
export function AdultRevealButton({ className = '', offline = false }: { className?: string; offline?: boolean }) {
  const on = useAdultShown();
  const qc = useQueryClient();
  return (
    <button
      type="button"
      aria-pressed={on}
      onClick={() => {
        setAdultShown(!on);
        if (offline) void qc.invalidateQueries({ refetchType: 'none' });
        else void qc.invalidateQueries();
      }}
      className={`chip whitespace-nowrap ${on ? 'chip-active' : ''} ${className}`}
    >
      {tr('Show 18+')}
    </button>
  );
}

/**
 * Above every page while 18+ is revealed (#255, @Squeaks72): what is on, and Hide 18+ -- the way off from a page with
 * no Show 18+ chip of its own (a series, search, history), where the reveal used to stay on with no sign of it until
 * the browser closed. Incognito reading's slot and look (components/IncognitoBanner.tsx), a squared key, and only while
 * the reveal reveals something to this account: an 18+ library it holds, or the admin's 18+ filter naming a genre or
 * source it meets. A reveal left on after the 18+ library went, or on an account capped below 18, shows nothing,
 * because nothing is showing. The Show 18+ chips stay two-way.
 */
export function AdultBanner() {
  // The reveal first, so a page with it off asks for nothing.
  return useAdultShown() ? <AdultBannerShown /> : null;
}

/** The banner once the reveal is on (exported for its test, adultBanner.test.ts). */
export function AdultBannerShown() {
  const qc = useQueryClient();
  const { data: libs } = useLibraries();
  const filter = useAdultFilterConfigured();
  const hiding = useAdultHiding();
  if (!hiding) return null;
  if (!(libs ?? []).some((l) => l.adult) && !filter) return null;
  return (
    <div data-adult-banner className="flex items-center justify-center gap-2 bg-ink-800 px-4 py-1.5 text-[11px] text-fog-300 lg:ps-[calc(var(--rail-w)+1rem)]">
      <span className="min-w-0">{tr('18+ titles are showing.')}</span>
      <button type="button" onClick={() => { setAdultShown(false); qc.invalidateQueries(); }}
        className="btn-key h-6 shrink-0 px-2 text-[11px]" data-adult-off>{tr('Hide 18+')}</button>
    </div>
  );
}
