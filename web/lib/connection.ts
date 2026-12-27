/** How long the network may be gone before a page already on screen gives way to its offline version. */
export const DROP_GRACE_MS = 3000;

type NetworkEvents = Pick<EventTarget, 'addEventListener' | 'removeEventListener'>;

/**
 * Whether the server can be reached, for a page to choose between itself and its offline version.
 *
 * ⚠️ A drop while a page is up counts only once it has lasted. A phone going from Wi-Fi to mobile data fires `offline` and
 * `online` a second or two apart, and swapping the page at once threw away an open sheet, a half-typed edit and the place
 * in a long list. A page OPENED offline has nothing to lose and is offline at once, and coming back is never delayed.
 * Reintroduce by reading `reachable` alone in `online`: "a short drop leaves the page up" in connection.test.ts.
 */
export function connectionStore(events: () => NetworkEvents, reachable: () => boolean, graceMs = DROP_GRACE_MS) {
  const listeners = new Set<() => void>();
  let grace: ReturnType<typeof setTimeout> | null = null;
  const tell = () => { for (const l of [...listeners]) l(); };
  const endGrace = () => { if (grace) clearTimeout(grace); grace = null; };
  const onOffline = () => {
    if (grace) return;
    grace = setTimeout(() => { grace = null; tell(); }, graceMs);
  };
  const onOnline = () => { endGrace(); tell(); };
  return {
    subscribe(listener: () => void): () => void {
      if (!listeners.size) {
        events().addEventListener('offline', onOffline);
        events().addEventListener('online', onOnline);
      }
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
        if (listeners.size) return;
        endGrace();
        events().removeEventListener('offline', onOffline);
        events().removeEventListener('online', onOnline);
      };
    },
    online: (): boolean => grace !== null || reachable(),
  };
}
