'use client';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import type { SignupPasskeyOffer } from '@/lib/auth';
import { deviceName } from '@/lib/device';
import { t as tr } from '@/lib/i18n';
import { finishPasskeyRegistration, passkeyCancelled } from '@/lib/passkeys';
import { IcKey } from './icons';
import { LoginFrame } from './LoginScreen';
import { useToast } from './Toast';

export function SignupPasskey({ owner, options, expiresAt, dismiss }: SignupPasskeyOffer & { dismiss: () => void }) {
  const toast = useToast();
  const [name, setName] = useState(() => deviceName() || tr('Device'));
  const [state, setState] = useState<'ready' | 'busy' | 'expired' | 'failed'>('ready');
  const pending = useRef<AbortController | null>(null);
  useEffect(() => {
    const timer = setTimeout(() => {
      pending.current?.abort();
      setState(current => current === 'busy' || current === 'failed' ? 'failed' : 'expired');
    }, expiresAt - Date.now());
    return () => { clearTimeout(timer); pending.current?.abort(); };
  }, [expiresAt]);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (pending.current || state !== 'ready' || !name.trim()) return;
    // A suspended tab can outlive its challenge. Avoid creating a credential the server can no longer save.
    const timeout = expiresAt - Date.now();
    if (timeout <= 0) { setState('expired'); return; }
    const controller = new AbortController();
    pending.current = controller;
    setState('busy');
    try {
      await finishPasskeyRegistration(owner, name.trim(), { ...options, timeout }, controller.signal);
      if (controller.signal.aborted) return;
      toast(tr('Passkey added'), 'success');
      dismiss();
    } catch (error) {
      // Cancelling in the browser leaves the challenge unspent. A verification request consumes it.
      if (!controller.signal.aborted) setState(passkeyCancelled(error) ? 'ready' : 'failed');
    } finally {
      pending.current = null;
    }
  };

  const busy = state === 'busy';
  return (
    <LoginFrame subtitle={`@${options.user.name}`}>
      <section className="glass grad-border rounded-3xl p-6 shadow-lift">
        <h1 className="text-center font-display text-xl font-semibold">{tr('Your account is ready')}</h1>
        {state === 'failed' || state === 'expired' ? <>
          <p role="alert" className="mt-3 text-center text-sm text-fog-300">{state === 'failed'
            ? tr('Could not finish passkey setup. Check Profile → Account to see your passkeys.')
            : tr('You can add a passkey later in Profile → Account.')}</p>
          <button type="button" className="btn-accent mt-5 w-full" onClick={dismiss}>{tr('Continue')}</button>
        </> : <form data-signup-passkey onSubmit={submit}>
          <p className="mt-2 text-center text-sm text-fog-300">
            {tr('Sign in next time with your face, fingerprint or device PIN. You can still use your password.')}
          </p>
          <label className="mt-5 block">
            <span className="mb-2 block text-xs font-medium uppercase tracking-wider text-fog-400">{tr('Passkey name')}</span>
            <input name="name" className="field" autoComplete="off" required maxLength={64} disabled={busy}
              value={name} onChange={event => setName(event.target.value)} />
          </label>
          <button type="submit" className="btn-accent mt-4 flex w-full items-center justify-center gap-2 disabled:opacity-50"
            disabled={busy || !name.trim()}>
            <IcKey width={18} height={18} aria-hidden />{busy ? tr('Creating…') : tr('Create a passkey')}
          </button>
          <button type="button" data-skip-passkey onClick={dismiss} disabled={busy}
            className="mt-2 w-full py-2 text-sm text-fog-300 hover:text-white disabled:opacity-50">{tr('Not now')}</button>
          <p className="text-center text-xs text-fog-400">{tr('You can add a passkey later in Profile → Account.')}</p>
        </form>}
      </section>
    </LoginFrame>
  );
}
