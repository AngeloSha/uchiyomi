import {
  browserSupportsWebAuthn, browserSupportsWebAuthnAutofill, startAuthentication, startRegistration,
  type PublicKeyCredentialCreationOptionsJSON, type PublicKeyCredentialRequestOptionsJSON,
} from '@simplewebauthn/browser';
import { api, ApiError } from './api';
import { ssoOnly, type AuthConfig } from './authConfig';
import { hostedOrigin, hostedPasskeys } from './mobilePasskey';
import { readerBridge } from './native';

function browserPasskeysSupported(): boolean {
  return !readerBridge() && typeof window !== 'undefined' && window.isSecureContext
    && window.location.protocol === 'https:' && browserSupportsWebAuthn()
    && !!navigator.credentials?.get && !!navigator.credentials?.create;
}

/** Only reserve space while loading configuration if this client could manage passkeys. */
export function canCheckPasskeys(): boolean {
  return !!hostedOrigin() || browserPasskeysSupported();
}

/** A reader uses the server's sign-in page in a separate system browser. */
export function passkeysAvailable(config: AuthConfig | null | undefined): boolean {
  return !!config?.passkeyOrigin && !config.desktop && !ssoOnly(config)
    && browserPasskeysSupported() && window.location.origin === config.passkeyOrigin;
}

export interface PasskeySummary {
  name: string;
  createdAt: string;
  lastUsedAt: string | null;
}

export type PasskeyAction = 'add' | (PasskeySummary & { id: string });
type Passkey = PasskeySummary & { id?: string };
type ReaderPasskey = PasskeySummary & { removeId?: string };

export interface PasskeySettings {
  key: string;
  owner: string;
  load: (signal: AbortSignal) => Promise<{ passkeys: Passkey[] | null } | null>;
  hosted: ReturnType<typeof hostedPasskeys>;
}

/** A connection can still be coming back on foreground. Never treat an authorization refusal as an outage. */
export function passkeyListUnavailable(error: unknown): boolean {
  return error instanceof TypeError || (error instanceof ApiError && (error.status === 408 || error.status >= 500));
}

/** Account shares the list and actions. Only a credentialed browser can manage keys inline. */
export function passkeySettings(config: AuthConfig | undefined, owner: string): PasskeySettings | null {
  const hosted = hostedPasskeys(config, owner);
  if (hosted) return {
    key: `${hosted.origin}:${owner}:${hosted.removeButtonProps ? 'manage' : 'add'}`, owner, hosted,
    async load(signal) {
      const { eligible, passkeys } = await api<{ eligible: boolean; passkeys?: ReaderPasskey[] }>(
        '/auth/passkeys/mobile', { signal, expectedOwnerId: owner, retryOnRotation: true },
      );
      if (eligible !== true) return null;
      // Enable Remove only when the server and this reader both support the confirmation sheet.
      return { passkeys: passkeys?.map(({ name, createdAt, lastUsedAt, removeId }) => ({
        name, createdAt, lastUsedAt, ...(hosted.removeButtonProps && removeId ? { id: removeId } : {}),
      })) ?? null };
    },
  };
  if (!passkeysAvailable(config)) return null;
  return {
    key: `browser:${owner}`, owner, hosted: null,
    load: signal => api<{ passkeys: Passkey[] }>('/auth/passkeys', { signal, expectedOwnerId: owner, retryOnRotation: true }),
  };
}

export function passkeyCancelled(error: unknown): boolean {
  return error instanceof Error && (error.name === 'AbortError' || error.name === 'NotAllowedError');
}

/** Abort the options fetch and the browser prompt together, including a late AutoFill response. */
export async function requestPasskey(signal: AbortSignal, useBrowserAutofill: boolean) {
  if (useBrowserAutofill && !await browserSupportsWebAuthnAutofill()) return null;
  if (signal.aborted) return null;
  const optionsJSON = await api<PublicKeyCredentialRequestOptionsJSON>('/auth/passkeys/login/options', {
    json: {}, signal, expectedOwnerId: null,
  });
  if (signal.aborted) return null;
  return startAuthentication({ optionsJSON, useBrowserAutofill, overrideGetOptions: (options) => ({ ...options, signal }) });
}

export async function createPasskey(expectedOwnerId: string, name: string, proof: { password: string; code?: string; mobileRequest?: string }, signal: AbortSignal) {
  const optionsJSON = await api<PublicKeyCredentialCreationOptionsJSON>('/auth/passkeys/register/options', {
    json: proof, expectedOwnerId, signal,
  });
  return finishPasskeyRegistration(expectedOwnerId, name, optionsJSON, signal);
}

export async function finishPasskeyRegistration(
  expectedOwnerId: string, name: string, optionsJSON: PublicKeyCredentialCreationOptionsJSON, signal: AbortSignal,
) {
  const response = await startRegistration({ optionsJSON, overrideCreateOptions: (options) => ({ ...options, signal }) });
  await api('/auth/passkeys/register/verify', {
    json: { response, name }, expectedOwnerId, signal, retryOnRotation: true,
  });
}
