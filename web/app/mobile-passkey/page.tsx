'use client';
import { useEffect, useState } from 'react';
import { LoginFrame, LoginScreen } from '@/components/LoginScreen';
import { PasskeyForm } from '@/components/ProfileAccount';
import { api, ApiError, getCurrentUser } from '@/lib/api';
import { useAuth } from '@/lib/auth';
import { useAuthConfig } from '@/lib/authConfig';
import { t as tr } from '@/lib/i18n';
import { mobilePasskeyCallback, mobilePasskeyRequest, type MobilePasskeyRequest } from '@/lib/mobilePasskey';
import { passkeysAvailable, type PasskeyAction } from '@/lib/passkeys';
import { refusalBody, requestFailure } from '@/lib/refusals';

type Check = 'checking' | 'wrong_account' | 'sign_in' | 'expired' | 'failed' | { action: PasskeyAction };

function PasskeyConfirmation({ owner, username, totpEnabled, attempt }: {
  owner: string; username: string; totpEnabled: boolean; attempt: MobilePasskeyRequest;
}) {
  const { leave } = useAuth();
  const [check, setCheck] = useState<Check>('checking');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [callback, setCallback] = useState('');
  const origin = window.location.origin;

  // A sheet may share cookies with a different browser user. Never show the form until the
  // server has matched the account and resolved the action and key from the opaque request.
  useEffect(() => {
    if (check !== 'checking') return;
    const controller = new AbortController();
    api<{ ok: boolean; remove?: Exclude<PasskeyAction, 'add'> }>('/auth/passkeys/mobile/check', {
      json: { request: attempt.request }, expectedOwnerId: owner, signal: controller.signal, retryOnRotation: true,
    }).then(result => {
      if (!controller.signal.aborted) setCheck(result.ok === true ? { action: result.remove ?? 'add' } : 'expired');
    }).catch(e => {
      if (controller.signal.aborted) return;
      const reason = refusalBody(e)?.error;
      if (reason === 'wrong_account') setCheck('wrong_account');
      else if (reason === 'invalid_request') setCheck('expired');
      else if (reason === 'credential_required' || (e instanceof ApiError && e.status === 401)) setCheck('sign_in');
      else {
        setError(requestFailure(e) || tr('Could not load these settings.'));
        setCheck('failed');
      }
    });
    return () => controller.abort();
  }, [attempt.request, owner, check]);

  const action = typeof check === 'object' ? check.action : null;
  const done = () => {
    if (!action || getCurrentUser() !== owner) return;
    const url = mobilePasskeyCallback(origin, attempt.state, action === 'add' ? 'added' : 'removed');
    setCallback(url);
    window.location.replace(url);
  };
  return (
    <LoginFrame subtitle={`@${username}`}>
      <section id="passkeys" className="glass grad-border space-y-3 rounded-3xl p-5 text-center shadow-lift">
        <h1 className="font-display text-xl font-semibold">{callback
          ? action === 'add' ? tr('Passkey added') : tr('Passkey removed')
          : action === 'add' ? tr('Add passkey') : tr('Passkeys')}</h1>
        {callback ? <a href={callback} className="btn-accent block">{tr('Open Uchiyomi')}</a> : <>
          {check === 'checking' && <p role="status">{tr('Loading…')}</p>}
          {action && <PasskeyForm action={action} owner={owner} totpEnabled={totpEnabled}
            mobileRequest={attempt.request} busy={busy} setBusy={setBusy} onDone={done} onRejected={() => setCheck('checking')} />}
          {(check === 'wrong_account' || check === 'sign_in') && <>
            <p role="alert" className="text-sm text-fog-300">{check === 'wrong_account'
              ? tr('This browser is signed in to a different account. Sign in with the account you use in the app.')
              : tr('Sign in again to confirm your identity.')}</p>
            <button type="button" data-passkey-switch className="btn-accent w-full" onClick={() => void leave()}>
              {check === 'wrong_account' ? tr('Sign in with another account') : tr('Sign in again')}
            </button>
          </>}
          {check === 'expired' && <p role="alert">{tr('Open Passkeys again from the Uchiyomi app.')}</p>}
          {check === 'failed' && <>
            <p role="alert">{error}</p>
            <button type="button" className="btn-key" onClick={() => setCheck('checking')}>{tr('Try again')}</button>
          </>}
          <a className="block text-sm text-fog-300" href={mobilePasskeyCallback(origin, attempt.state, 'cancelled')}>{tr('Cancel')}</a>
        </>}
      </section>
    </LoginFrame>
  );
}

export default function MobilePasskeyPage() {
  const { status, user } = useAuth();
  const { data: config, isLoading } = useAuthConfig();
  const [attempt, setAttempt] = useState<MobilePasskeyRequest | null | undefined>();
  useEffect(() => {
    setAttempt(window.top === window ? mobilePasskeyRequest(new URL(window.location.href)) : null);
  }, []);
  if (attempt === undefined || status === 'loading' || isLoading) return <main role="status">{tr('Loading…')}</main>;
  const cancelHref = attempt && mobilePasskeyCallback(window.location.origin, attempt.state, 'cancelled');
  if (!attempt || !cancelHref || status === 'offline' || !config?.mobilePasskey || !passkeysAvailable(config)) {
    return <LoginFrame subtitle={tr('Passkeys')}>
      <div className="glass grad-border space-y-4 rounded-3xl p-5 text-center">
        <p role="alert">{status === 'offline' || !config ? tr('Connect to the server to sign in.')
          : tr('Open Passkeys again from the Uchiyomi app.')}</p>
        {cancelHref && <a className="block text-sm text-fog-300" href={cancelHref}>{tr('Cancel')}</a>}
      </div>
    </LoginFrame>;
  }
  if (status === 'anon' || !user) return <LoginScreen credentialsOnly enrollmentConfig={config} cancelHref={cancelHref} />;
  return <PasskeyConfirmation key={user.id} owner={user.id} username={user.username || user.displayName}
    totpEnabled={!!user.totpEnabled} attempt={attempt} />;
}
