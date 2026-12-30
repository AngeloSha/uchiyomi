'use client';
import { useEffect, useState } from 'react';
import { usePathname, useRouter } from 'next/navigation';
import { useAuth } from '@/lib/auth';
import { PALETTE_EVENT } from '@/lib/palette';
import { listDownloads } from '@/lib/downloads';
import { refreshOfflineSeriesMetadata } from '@/lib/offlineSeriesMetadata';
import { holdOfflineReader, watchOfflineCleanup } from '@/lib/offlineManagement';
import { runSmartOffline } from '@/lib/offlineSync';
import { navigationTransport } from '@/lib/hostNavigation/ios';
import { startOfflineWorker } from '@/lib/offlineJobs';
import { offlineOutcome } from '@/lib/notices';
import { offlineFailureText, offlineSavedCount } from './OfflineJobProgress';
import { useToast } from './Toast';
import { HostNavigation } from './HostNavigation';
import { useHostNavigationActive } from '@/lib/hostNavigation/chrome';
import { BottomNav } from './BottomNav';
import { TopNav } from './TopNav';
import { Sidebar } from './Sidebar';
import { HealthBanner } from './HealthAlert';
import { TrackerAlert } from './TrackerAlert';
import { LoginScreen } from './LoginScreen';
import { SignupPasskey } from './SignupPasskey';
import { DesktopReconnect } from './DesktopReconnect';
import { CinematicFX } from './CinematicFX';
import { PageTransition } from './PageTransition';
import { CommandPalette, usePaletteHotkeys } from './CommandPalette';
import { useWideViewport } from './ui';
import { Mark } from './Brand';
import { IcWifiOff } from './icons';
import { t as tr } from '@/lib/i18n';
import { desktopShell, isDesktop } from '@/lib/desktop';
import { useServerDownloads } from '@/lib/useServerDownloads';
import { IncognitoBanner, useIncognito } from './IncognitoBanner';
import { AdultBanner } from './AdultToggle';
import { usePrefetchSeriesOnClick } from '@/lib/seriesPrefetch';
import { scrollMemory } from '@/lib/scrollMemory';
import { acknowledgeNativeAppControls, hasNativeSignInLanding } from '@/lib/native';
import { providerReturnURL } from '@/lib/mobileSignIn';
import { useNativeNavigationLayout, usesSideNavigation } from '@/lib/nativeLayout';

function Splash() {
  return (
    <div className="flex min-h-screen-d items-center justify-center">
      <div className="animate-pulse-soft">
        <Mark size={56} />
      </div>
    </div>
  );
}

// Keep server-only pages unmounted while an unavailable deep link returns to Home.
function OfflineLanding() {
  return (
    <div className="flex min-h-screen-d flex-col items-center justify-center gap-4">
      <div className="animate-pulse-soft"><Mark size={56} /></div>
      <a href="/downloads/" className="text-sm text-fog-400 underline">{tr('Open your downloads')}</a>
    </div>
  );
}

/**
 * ⚠️ Names the account. On a shared household tablet this is the one thing the screen must not leave out:
 * offline, the app cannot re-check who you are, so it says who it BELIEVES you are and lets you disagree.
 */
function OfflineBanner({ name }: { name: string }) {
  // Older native rails only enable Offline. Offer a way back on those hosts.
  const path = usePathname();
  const host = useHostNavigationActive() ? navigationTransport() : null;
  const homeLink = host && path !== '/' && !host.offlineHome;
  const libraryLink = host && path === '/' && !host.offlineLibrary;
  return (
    <div className="flex items-center justify-center gap-2 bg-ink-800 px-4 py-1.5 text-[11px] text-fog-300 lg:ps-[calc(var(--rail-w)+1rem)]">
      {homeLink && <a href="/" className="text-accent underline">{tr('Home')}</a>}
      {libraryLink && <a href="/library/?device=1" className="text-accent underline">{tr('Library')}</a>}
      <IcWifiOff width={12} height={12} />
      <span>{tr('Offline — showing {name}’s downloads', { name })}</span>
    </div>
  );
}

export function AppShell({ children }: { children: React.ReactNode }) {
  const path = usePathname();
  const { signupPasskey } = useAuth();
  useEffect(() => {
    if (!['/', '/login', '/login/'].includes(path)) return;
    try {
      const resume = providerReturnURL(window.sessionStorage, new URL(window.location.href));
      if (resume) window.location.replace(resume);
    } catch { /* The browser may disable storage. Ordinary sign-in still works. */ }
  }, [path]);
  // After enrollment or dismissal, resume the original destination (including explicit mobile approval).
  if (signupPasskey) return <SignupPasskey {...signupPasskey} />;
  if (/^\/mobile-(sign-in|passkey)\/?$/.test(path)) return <>{children}</>;
  return <><HostNavigation /><AppShellContent>{children}</AppShellContent></>;
}

// Acquire the shared lock before the first IndexedDB read. If another tab has
// already started removing a chapter, the reader will see the committed result.
function ReaderSession({ owner, children }: { owner: string; children: React.ReactNode }) {
  const [ready, setReady] = useState(false);
  useEffect(() => holdOfflineReader(owner, () => setReady(true)), [owner]);
  return ready ? children : null;
}

function AppShellContent({ children }: { children: React.ReactNode }) {
  const hostNavigation = useHostNavigationActive();
  const toast = useToast();
  const { status, user } = useAuth();
  const path = usePathname();
  const router = useRouter();
  const [palette, setPalette] = useState(false);
  const [paletteSeed, setPaletteSeed] = useState('');
  // Wide browsers keep their rail. A supported iOS host may ask for that same themed rail when its layout turns vertical.
  const wide = useWideViewport();
  const nativeLayout = useNativeNavigationLayout(!hostNavigation && (status === 'authed' || status === 'offline') && !path.startsWith('/reader'));
  const nativeSide = nativeLayout === 'side';
  const sideNavigation = !hostNavigation && usesSideNavigation(wide, nativeLayout);
  // The iOS wrapper's own Servers button, for when these controls are out of reach (offline, the downloads alone). Loading
  // says nothing yet: the wrapper waits 2 s before offering it, so a quick start shows no button and a start that hangs
  // still gets one, where "unavailable" here flashed it over every splash. A chapter is never covered by it, online or
  // off: the reader counts as handled, and leaving it for the offline downloads brings the button back.
  useEffect(() => {
    if (status !== 'loading') acknowledgeNativeAppControls(status === 'authed' || status === 'anon' || path.startsWith('/reader'));
  }, [status, path]);

  useEffect(() => {
    if (status !== 'offline' || path === '/' || path.startsWith('/library') || path.startsWith('/downloads') ||
        path.startsWith('/reader') || path.startsWith('/series')) return;
    router.replace('/');
  }, [status, path, router]);
  // THE poller for what the server is fetching (lib/useServerDownloads.ts): the Library ring, Library ->
  // Downloads, the series band and Discover all read what this one asks, at the pace its answer sets. Here,
  // above every early return, because a hook must run on every render; off in the reader, which shows none of
  // it. It needs a signed-in viewer who may download, so offline it asks nothing.
  useServerDownloads({ poll: true, enabled: !path.startsWith('/reader') });
  // Ctrl/Cmd+K, "/", or just typing, anywhere in the app (reader keeps its own keys; palette skipped there)
  usePaletteHotkeys(setPalette, status === 'authed' && !path.startsWith('/reader'), setPaletteSeed);
  // Incognito reading (v0.61.0): kept here, above every early return, so the reader's progress payload knows it on the
  // reader's own route too, where this shell renders nothing of its own (components/IncognitoBanner.tsx).
  useIncognito();
  // A series and its chapters are asked for at the click that opens it, not a fade later (lib/seriesPrefetch.ts). Above
  // every early return, with the rest.
  usePrefetchSeriesOnClick(status === 'authed');
  // Where each page was left, for Back and Forward to put back (lib/scrollMemory.ts) -- from the first page on, the reader
  // included, which is not inside the page fade that otherwise installs it.
  useEffect(() => { scrollMemory(); }, []);
  // The phone's way in: a button (the search page's) asks through lib/palette.ts, since a phone has no hotkey.
  useEffect(() => {
    if (status !== 'authed') return;
    const on = (e: Event) => { setPaletteSeed(String((e as CustomEvent<string>).detail ?? '')); setPalette(true); };
    window.addEventListener(PALETTE_EVENT, on);
    return () => window.removeEventListener(PALETTE_EVENT, on);
  }, [status]);

  const offlineOwner = status === 'authed' || status === 'offline' ? user?.id : null;
  useEffect(() => {
    if (!offlineOwner || isDesktop()) return;
    return startOfflineWorker(offlineOwner, ({ id, saved, total, error }) => {
      const key = `offline-job-${id}`;
      if (error) {
        toast(`${offlineSavedCount(saved, total)} ${offlineFailureText(error)}`, 'error', { key });
        return;
      }
      const result = offlineOutcome(saved, total, false);
      if (result) toast(result.msg, result.type, { key });
    });
  }, [offlineOwner, toast]);

  const reading = path.startsWith('/reader');
  const cleanupOwner = status === 'authed' ? user?.id : null;
  useEffect(() => {
    if (!cleanupOwner || reading || isDesktop()) return;
    return watchOfflineCleanup(cleanupOwner);
  }, [cleanupOwner, reading]);
  // Chapters saved before v0.115.0 do not know whether their series is 18+, and offline Home and the Library hide by it.
  // Asked once a session wherever the app opens, not only in the Library: someone may go offline without passing there.
  // A device with nothing saved asks the server nothing.
  useEffect(() => {
    if (!cleanupOwner || reading || isDesktop()) return;
    const stop = new AbortController();
    const timer = setTimeout(async () => {
      try {
        const chapters = await listDownloads(cleanupOwner);
        if (chapters.length && await refreshOfflineSeriesMetadata(chapters, cleanupOwner, stop.signal)) {
          window.dispatchEvent(new Event('uchiyomi-offline-chapters-changed'));
        }
      } catch { /* The browser may refuse storage. The next visit asks again. */ }
    }, 1500);
    return () => { clearTimeout(timer); stop.abort(); };
  }, [cleanupOwner, reading]);

  // smart offline: keep favorites' latest unread chapters downloaded. Never on desktop, where "Save offline"
  // is hidden: it would copy chapters already on this disk into the window's storage (lib/desktop.ts).
  const so = user?.settings?.smartOffline;
  useEffect(() => {
    if (status !== 'authed' || !so?.enabled || isDesktop()) return;
    const go = () => runSmartOffline(so.perSeries || 3).catch(() => {});
    const t = setTimeout(go, 2500);
    const onVis = () => { if (document.visibilityState === 'visible') go(); };
    window.addEventListener('online', go);
    document.addEventListener('visibilitychange', onVis);
    return () => { clearTimeout(t); window.removeEventListener('online', go); document.removeEventListener('visibilitychange', onVis); };
  }, [status, so?.enabled, so?.perSeries]);

  if (status === 'loading') return <Splash />;
  // ⚠️ Stays ABOVE the reader hatch below. `anon` means the SERVER refused us -- or that this device has no
  // saved session at all -- and either way the reader must not open: `owner()` would be `'anon'`, so it
  // would be a chrome-less black screen with no pages in it. Reintroduce by moving the reader hatch above
  // this line and an unauthenticated visitor gets exactly that.
  // In the desktop app's own window there is no password to type: DesktopReconnect retries the app's own
  // sign-in instead. Anywhere else, including a browser tab on the desktop app's port, the sign-in screen.
  if (status === 'anon' && hasNativeSignInLanding()) {
    return <div data-uchiyomi-hosted-sign-in role="status" aria-label={tr('Loading…')}><Splash /></div>;
  }
  if (status === 'anon') return desktopShell() ? <DesktopReconnect /> : <LoginScreen />;

  // Reachable for `offline` as well as `authed`: a downloaded chapter is the whole point of opening the app
  // with no network, and everything the reader needs is already in IndexedDB.
  const immersive = path.startsWith('/reader');
  if (immersive && user && !isDesktop()) return <ReaderSession key={user.id} owner={user.id}>{children}</ReaderSession>;
  if (immersive) return <>{children}</>;

  // Home, Library and Series all have local views that can open without server queries.
  if (status === 'offline' && path !== '/' && !path.startsWith('/downloads') && !path.startsWith('/library') && !path.startsWith('/series')) return <OfflineLanding />;

  return (
    <>
      <CinematicFX />
      {/* Above the top bar (UI refresh): nothing sits between the bar and a page's art, which starts under it. One stack, so
          only its first line meets an installed app's status bar (app/globals.css .banner-stack): two `safe-top` lines,
          Health's and a tracker's to reconnect (#246), left a notch's worth of gap between them on a phone. */}
      <div className="banner-stack" data-banner-stack>
        {status === 'offline' && <OfflineBanner name={user?.displayName || ''} />}
        {status === 'authed' && <IncognitoBanner />}
        {status === 'authed' && <AdultBanner />}
        {status === 'authed' && <HealthBanner />}
        {status === 'authed' && <TrackerAlert />}
      </div>
      <TopNav onSearchFocus={() => { setPaletteSeed(''); setPalette(true); }} />
      {sideNavigation && <Sidebar nativeCompact={nativeSide && !wide} />}
      <main className="shell relative z-[1] pb-28 lg:pb-12">
        <PageTransition>{children}</PageTransition>
      </main>
      {!hostNavigation && <BottomNav nativeSide={nativeSide} />}
      {status === 'authed' && <CommandPalette open={palette} seed={paletteSeed} onClose={() => setPalette(false)} />}
    </>
  );
}
