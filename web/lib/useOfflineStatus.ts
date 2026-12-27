'use client';
import { useSyncExternalStore } from 'react';
import { useAuth } from './auth';
import { connectionStore } from './connection';
import { serverReachableHint } from './desktop';

const connection = connectionStore(() => window, serverReachableHint);

/** Loss of connectivity can precede the next session check. Reconnecting still needs a valid session. */
export function useOfflineStatus(): boolean {
  const { status } = useAuth();
  const online = useSyncExternalStore(connection.subscribe, connection.online, () => true);
  return status === 'offline' || !online;
}
