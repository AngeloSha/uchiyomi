'use client';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { LoginScreen } from '@/components/LoginScreen';
import { Mark } from '@/components/Brand';
import { api, ApiError } from '@/lib/api';
import { useAuth } from '@/lib/auth';
import { t as tr } from '@/lib/i18n';
import { mobileSignInCallback, mobileSignInRequest, rememberProviderRequest, type MobileSignInRequest } from '@/lib/mobileSignIn';

function Panel({ children }: { children: ReactNode }) {
  return (
    <main className="grid min-h-screen-d place-items-center px-6">
      <section className="card w-full max-w-sm space-y-5 p-6 text-center">
        <div className="flex justify-center"><Mark size={48} /></div>
        {children}
      </section>
    </main>
  );
}

function Approve({ request, account }: { request: MobileSignInRequest; account: { id: string; name: string } }) {
  const { leave } = useAuth();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<'credentials' | 'failed' | null>(null);
  const [callback, setCallback] = useState('');
  const pending = useRef<AbortController | null>(null);
  useEffect(() => () => pending.current?.abort(), []);

  const approve = async () => {
    if (pending.current) return;
    const controller = new AbortController();
    pending.current = controller;
    setBusy(true);
    setError(null);
    try {
      const { code } = await api<{ code: string }>('/auth/mobile/authorize', {
        json: request, expectedOwnerId: account.id, signal: controller.signal,
      });
      if (controller.signal.aborted) return;
      if (typeof code !== 'string') throw new Error('Missing mobile sign-in code');
      const url = mobileSignInCallback(window.location.origin, request.state, code);
      setCallback(url);
      window.location.replace(url);
    } catch (e) {
      if (!controller.signal.aborted) setError(e instanceof ApiError && e.status === 403 ? 'credentials' : 'failed');
    } finally {
      if (!controller.signal.aborted) { pending.current = null; setBusy(false); }
    }
  };

  // The account switcher's leave() sets aside a remembered account and reloads this same request.
  const signInAgain = async () => {
    if (busy) return;
    setBusy(true);
    try { await leave(); }
    catch { setError('failed'); }
    finally { setBusy(false); }
  };

  return <Panel>
    <h1 className="font-display text-xl font-semibold">{tr('Sign in to the Uchiyomi app?')}</h1>
    {error && <p role="alert" className="text-sm text-red-400">{error === 'credentials'
      ? tr('Sign in with your password or sign-in provider to continue.')
      : tr('That sign-in could not be verified. Please try again.')}</p>}
    {callback ? <a className="btn-accent block" href={callback}>{tr('Open Uchiyomi')}</a> : <>
      {error !== 'credentials' && <button type="button" disabled={busy} onClick={() => void approve()} className="btn-accent w-full">
        {tr('Continue as {name}', { name: account.name })}
      </button>}
      <button type="button" disabled={busy} onClick={() => void signInAgain()}
        className={error === 'credentials' ? 'btn-accent w-full' : 'block w-full text-sm text-fog-400'}>
        {error === 'credentials' ? tr('Sign in again') : tr('Sign in with another account')}
      </button>
    </>}
    <a className="block text-sm text-fog-400" onClick={() => pending.current?.abort()}
      href={mobileSignInCallback(window.location.origin, request.state)}>{tr('Cancel')}</a>
  </Panel>;
}

export default function MobileSignInPage() {
  const { status, user } = useAuth();
  const [storageBlocked, setStorageBlocked] = useState(false);
  const [request, setRequest] = useState<MobileSignInRequest | null | undefined>(undefined);
  useEffect(() => { setRequest(mobileSignInRequest(new URL(window.location.href))); }, []);

  if (request === undefined || status === 'loading') return <Panel><p role="status">{tr('Loading…')}</p></Panel>;
  if (!request) return <Panel><p role="alert">{tr('Open sign-in again from the Uchiyomi app.')}</p></Panel>;
  if (storageBlocked) return <Panel><p role="alert">{tr('Open sign-in again from the Uchiyomi app.')}</p></Panel>;
  if (status === 'anon') return <LoginScreen credentialsOnly cancelHref={mobileSignInCallback(window.location.origin, request.state)} beforeProviderSignIn={() => {
    try { rememberProviderRequest(window.sessionStorage, request); return true; }
    catch { setStorageBlocked(true); return false; }
  }} />;
  if (status === 'offline' || !user) return <Panel>
    <p role="alert">{tr('Connect to the server to sign in.')}</p>
    <a className="block text-sm text-fog-400" href={mobileSignInCallback(window.location.origin, request.state)}>{tr('Cancel')}</a>
  </Panel>;
  return <Approve key={user.id} request={request} account={{ id: user.id, name: user.username || user.displayName }} />;
}
