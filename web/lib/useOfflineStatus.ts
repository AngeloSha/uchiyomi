'use client';
import { useSyncExternalStore } from 'react';
import { useAuth } from './auth';
import { serverReachableHint } from './desktop';

function subscribe(onChange: () => void) {
  window.addEventListener('online', onChange);
  window.addEventListener('offline', onChange);
  return () => {
    window.removeEventListener('online', onChange);
    window.removeEventListener('offline', onChange);
  };
}

/** Loss of connectivity can precede the next session check. Reconnecting still needs a valid session. */
export function useOfflineStatus(): boolean {
  const { status } = useAuth();
  const online = useSyncExternalStore(subscribe, serverReachableHint, () => true);
  return status === 'offline' || !online;
}
