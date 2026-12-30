// Same-origin API client. Access token lives in memory; the httpOnly refresh
// cookie silently re-mints it (and the image cookie) on 401 or app launch.

import { withAdult } from './adult';
import { readOfflineIdentity, clearOfflineIdentity } from './offlineIdentity';
import { desktopShell, noteServerDesktop } from './desktop';

/**
 * What a refresh attempt actually learned.
 *
 * ⚠️ These three used to be two: `refreshSession` returned a boolean, and `if (!r.ok) return false` (the
 * server rejecting us) and `.catch(() => false)` (there being no server to ask) collapsed into the same
 * answer. That is why the installed app showed its sign-in screen in airplane mode -- it could not tell
 * "you are signed out" from "you are on a plane". Keep them apart.
 */
export type SessionResult =
  | { kind: 'authed'; user: any; refreshExpiresAt?: number }
  | { kind: 'rejected'; reason?: string } // the server answered, and the answer was no -- by its code, when it gave one
  | { kind: 'unreachable' };  // no usable answer at all: offline, DNS, a 502 mid-deploy, a captive portal

let accessToken: string | null = null;
let refreshing: Promise<SessionResult> | null = null;
// Two rotations within the same second can issue identical access tokens.
let refreshVersion = 0;

/**
 * Who the offline store belongs to.
 *
 * Held beside the token rather than in React state because the IndexedDB layer is a plain module with no
 * access to context, and because it has to be answerable synchronously: `loadChapter` consults the offline
 * store BEFORE any server call, so there is no request in flight to carry the identity.
 *
 * Seeded at module load from the device's saved identity, so a cold boot with no network can find anything
 * at all: `downloads.ts` keys every record `${owner()}:${bookId}`, and without an identity that prefix is
 * `'anon'` and every lookup misses -- an empty reader rather than a sign-in screen, which is the worse
 * failure because it reads as "the downloads are gone".
 *
 * ⚠️ REDUNDANT WITH `AuthProvider`, deliberately, and measured: `adoptOffline` sets the same value from the
 * same record, so deleting EITHER one alone leaves the browser suite's cold-boot block passing. Removing
 * both fails it. Keep both -- this one covers anything that reads the store before React has mounted, which
 * is a load order this module cannot see and should not depend on.
 *
 * The value is still only ever WRITTEN after the server has confirmed who you are; see `offlineIdentity.ts`.
 */
let currentUserId: string | null = readOfflineIdentity()?.id ?? null;
let identityEpoch = 0;
// A changed refresh identity requires a fresh document: no retained form or request may act as that person.
let identityBlocked = false;
const accountTransitions = new Set<symbol>();

/** Fence accepted account changes while caches and the old UI are being cleared. */
export function beginAccountTransition(): () => void {
  const transition = Symbol();
  accountTransitions.add(transition);
  identityEpoch++;
  return () => { accountTransitions.delete(transition); };
}

export function setAccessToken(t: string | null) {
  accessToken = t;
}
export function getAccessToken() {
  return identityBlocked || accountTransitions.size ? null : accessToken;
}
export function setCurrentUser(id: string | null) {
  if (id !== currentUserId) identityEpoch++;
  currentUserId = id;
}
export function getCurrentUser() {
  return identityBlocked || accountTransitions.size ? null : currentUserId;
}

function acceptRefreshedIdentity(id: string) {
  const previousOwner = currentUserId;
  const changed = currentUserId !== null && currentUserId !== id;
  setCurrentUser(id);
  if (!changed) return;
  identityBlocked = true;
  accessToken = null;
  // Another tab may already have saved the new account. Only clear this document's old identity.
  if (readOfflineIdentity()?.id === previousOwner) clearOfflineIdentity();
  if (typeof window !== 'undefined') window.dispatchEvent(new Event('yomi-account-changed'));
}

const accountChangedError = () => new ApiError(409, JSON.stringify({
  error: 'account_changed', message: 'The active account changed. Reload to continue.',
}));

export class ApiError extends Error {
  constructor(public status: number, public body: string) {
    super(`API ${status}`);
  }
}

/**
 * Exchange the refresh cookie for a new access token, and say WHICH of the three things happened.
 *
 * ⚠️ Only an explicit auth refusal is `rejected`. A 502 while the backend restarts, a 504 from a proxy, a
 * 429, or a captive portal answering 200 with a login page are all `unreachable` -- because `rejected` signs
 * the device out, and treating a restart as a rejection would sign out every installed app in the house at
 * once. Reintroduce by folding the non-ok branch into one `false` and the sign-in screen comes back on a
 * plane, which is the bug this shape exists to prevent.
 *
 * The singleton is kept: `online`, `visibilitychange` and the 12-minute interval can all fire together, and
 * they must share one request rather than race to rotate the token three times.
 */
export async function refreshSession(): Promise<SessionResult> {
  if (accountTransitions.size || identityBlocked) return { kind: 'unreachable' };
  if (!refreshing) {
    const epoch = identityEpoch;
    const current = () => !accountTransitions.size && !identityBlocked && identityEpoch === epoch;
    refreshing = fetch('/auth/refresh', { method: 'POST', credentials: 'include' })
      .then(async (r): Promise<SessionResult> => {
        if (!current()) return { kind: 'unreachable' };
        // Uchiyomi Desktop: a refresh cookie that is gone or no longer matches (60 days, a cleared cookie
        // store, a restored backup) is exchanged again in the SAME singleton, so the sign-in screen never
        // appears there. Only in the shell's own window: the marker is the one thing a browser tab on the
        // same port cannot have, and without the shell's header the exchange would only 401 anyway.
        if (r.status === 401 && desktopShell()) return desktopExchange(epoch);
        if (r.status === 401 || r.status === 403) {
          // `local_only`: a profile that opens at home, refreshed from outside it -- the sign-in screen says so. Every
          // other refusal is the bare answer it always was.
          const body = (await r.json().catch(() => null)) as { error?: string } | null;
          if (!current()) return { kind: 'unreachable' };
          return body?.error === 'local_only' ? { kind: 'rejected', reason: 'local_only' } : { kind: 'rejected' };
        }
        if (!r.ok) return { kind: 'unreachable' };
        const j = await r.json();
        if (!current()) return { kind: 'unreachable' };
        accessToken = j.accessToken;
        if (j.user?.id) {
          acceptRefreshedIdentity(j.user.id);
          refreshVersion++;
        }
        noteServerDesktop(j.desktop);
        return { kind: 'authed', user: j.user, refreshExpiresAt: j.refreshExpiresAt };
      })
      .catch((): SessionResult => ({ kind: 'unreachable' }))
      .finally(() => {
        refreshing = null;
      });
  }
  return refreshing;
}

/**
 * The desktop sign-in: `POST /auth/desktop`, answered exactly like a sign-in (body + cookies).
 *
 * The page never holds the secret. The shell's main process adds `X-Uchiyomi-Desktop` to this one request
 * below the page (contract 2), so there is nothing here to send but the request itself.
 *
 * ⚠️ 401, 403 and 404 are `rejected` -- the server answered and the answer was no (a wrong or missing secret,
 * a foreign Origin, not from this machine). Anything else that is not ok is `unreachable`, which the desktop
 * splash retries: that is the server restarting, not a verdict. Reintroduce by returning `unreachable` for a
 * 401 and the window retries a refused exchange forever instead of showing DesktopReconnect.
 */
async function desktopExchange(epoch: number): Promise<SessionResult> {
  const r = await fetch('/auth/desktop', { method: 'POST', credentials: 'include' });
  const current = () => !accountTransitions.size && !identityBlocked && identityEpoch === epoch;
  if (!current()) return { kind: 'unreachable' };
  if (r.status === 401 || r.status === 403 || r.status === 404) return { kind: 'rejected' };
  if (!r.ok) return { kind: 'unreachable' };
  const j = await r.json();
  if (!current()) return { kind: 'unreachable' };
  accessToken = j.accessToken;
  if (j.user?.id) acceptRefreshedIdentity(j.user.id);
  noteServerDesktop(j.desktop);
  return { kind: 'authed', user: j.user, refreshExpiresAt: j.refreshExpiresAt };
}

interface Opts {
  method?: string;
  json?: unknown;
  /** A body sent as it is, for a route that takes the bytes themselves (a chapter upload): ignored beside `json`. */
  body?: BodyInit;
  signal?: AbortSignal;
  headers?: Record<string, string>;
  /** Bind delayed or multi-request work to the account that started it. Never sent to the server. */
  expectedOwnerId?: string | null;
  /** Only for operations that reject a superseded refresh cookie before doing any work. */
  retryOnRotation?: boolean;
}

/**
 * The 401s that are an answer, not an expired session.
 *
 * ⚠️ `/auth/password` and `/auth/totp/disable` say 401 `{ error: 'wrong_password' }` when the CURRENT
 * password is wrong. Login can refuse credentials, request a second factor, or reject a code. Retrying a
 * passkey assertion would replay a single-use challenge. Treating every 401 as "the
 * access token died" rotated the refresh cookie and re-POSTed the same wrong password a second time --
 * two attempts against the lockout counter for one press of Enter. A refusal the server spelled out is
 * final; only a bare 401 earns the refresh-and-retry. The body is read from a clone so the caller still
 * gets to read it.
 */
const REFUSAL = /"error"\s*:\s*"(?:wrong_password|totp_invalid|totp_required|invalid_credentials)"/;
const isRefusal = async (res: Response): Promise<boolean> => REFUSAL.test(await res.clone().text().catch(() => ''));

interface ScopedResponse { response: Response; owner: string | null; epoch: number }
function assertAccount(owner: string | null, epoch: number): void {
  if (identityBlocked || accountTransitions.size || currentUserId !== owner || identityEpoch !== epoch) throw accountChangedError();
}
async function raw(path: string, opts: Opts, retry: boolean,
  owner = opts.expectedOwnerId === undefined ? currentUserId : opts.expectedOwnerId,
  epoch = identityEpoch): Promise<ScopedResponse> {
  if (opts.retryOnRotation && refreshing) await refreshing;
  assertAccount(owner, epoch);
  const sentVersion = refreshVersion;
  const headers = new Headers(opts.headers || {});
  if (accessToken) headers.set('authorization', `Bearer ${accessToken}`);
  const body = opts.json !== undefined ? JSON.stringify(opts.json) : opts.body;
  if (opts.json !== undefined) headers.set('content-type', 'application/json');

  // The one place the 18+ reveal is attached, so no caller has to remember it and no listing can quietly
  // forget. It rides in the URL rather than a header on purpose -- see lib/adult.ts.
  const res = await fetch(withAdult(path), {
    method: opts.method || (body ? 'POST' : 'GET'),
    headers,
    body,
    credentials: 'include',
    signal: opts.signal,
  });
  assertAccount(owner, epoch);

  // On foreground the list or a sheet callback can leave just before the refresh starts.
  // Never initiate a refresh on a 403. Only a successful concurrent rotation earns one retry.
  if (retry && owner && opts.retryOnRotation && res.status === 403 && (refreshing || sentVersion !== refreshVersion)) {
    const refusal = await res.clone().json().catch(() => null);
    if (refusal?.error === 'credential_required') {
      if (refreshing) await refreshing;
      if (sentVersion !== refreshVersion && !opts.signal?.aborted) return raw(path, opts, false, owner, epoch);
    }
  }

  if (res.status === 401 && retry && !(await isRefusal(res))) {
    const r = await refreshSession();
    if (r.kind === 'authed') {
      if (identityBlocked || accountTransitions.size || !owner || r.user.id !== owner || currentUserId !== owner || identityEpoch !== epoch) {
        throw accountChangedError();
      }
      return raw(path, opts, false, owner, epoch);
    }
  }
  assertAccount(owner, epoch);
  return { response: res, owner, epoch };
}

export async function api<T = any>(path: string, opts: Opts = {}): Promise<T> {
  const scoped = await raw(path, opts, true), res = scoped.response;
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    assertAccount(scoped.owner, scoped.epoch);
    throw new ApiError(res.status, body);
  }
  if (res.status === 204) { assertAccount(scoped.owner, scoped.epoch); return undefined as T; }
  const ct = res.headers.get('content-type') || '';
  const data = ct.includes('application/json') ? await res.json() : await res.text();
  assertAccount(scoped.owner, scoped.epoch);
  return data as T;
}

/**
 * `api`, with the answer's headers beside its body: for a route that says something about its answer in a header, as the
 * page list's `x-spreads` (#229) -- the list stays the plain array every other caller reads.
 */
export async function apiWithHeaders<T = any>(path: string, opts: Opts = {}): Promise<{ data: T; headers: Headers }> {
  const scoped = await raw(path, opts, true), res = scoped.response;
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    assertAccount(scoped.owner, scoped.epoch);
    throw new ApiError(res.status, body);
  }
  const ct = res.headers.get('content-type') || '';
  const data = ct.includes('application/json') ? await res.json() : await res.text();
  assertAccount(scoped.owner, scoped.epoch);
  return { data: data as T, headers: res.headers };
}

/**
 * `api`'s request, answered as the Response itself, for a route that streams: Open site's live page (v0.91.0,
 * lib/siteBrowser.ts) reads it line by line. Signed in and refreshed exactly like `api`.
 */
export async function apiResponse(path: string, opts: Opts = {}): Promise<Response> {
  const scoped = await raw(path, opts, true), res = scoped.response;
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    assertAccount(scoped.owner, scoped.epoch);
    throw new ApiError(res.status, body);
  }
  assertAccount(scoped.owner, scoped.epoch);
  return res;
}

// ---- image URLs (authorized by the httpOnly yomi_img cookie) ----
export const img = {
  // ?v bump = one-time cache-bust so clients pinned to the old immutable panel thumbnails refetch the real covers
  // w: hi-res poster variant (800|1600) for the detail poster / hero; cards use the 400px default
  // A falsy id means the caller rendered a tile before its data arrived. Returning '' makes <img> skip the
  // request entirely; Img shows its placeholder. Requesting /img/series/undefined/thumb only ever produced a
  // server error and a broken tile.
  seriesThumb: (id: string, av?: number, w?: number) =>
    id ? `/img/series/${encodeURIComponent(id)}/thumb?v=2${av ? `&av=${av}` : ''}${w ? `&w=${w}` : ''}` : '',
  bookThumb: (id: string, contentVersion?: string) => (id ? `/img/books/${encodeURIComponent(id)}/thumb${contentVersion ? `?cv=${encodeURIComponent(contentVersion)}` : ''}` : ''),
  page: (bookId: string, n: number, w?: number, contentVersion?: string) =>
    `/img/books/${encodeURIComponent(bookId)}/page/${n}${w ? `?w=${w}` : ''}${contentVersion ? `${w ? '&' : '?'}cv=${encodeURIComponent(contentVersion)}` : ''}`,
  /** A page for a screen that shows it `fit` px wide (#234, lib/readerFit.ts); 0 is the page as scanned. */
  pageFit: (bookId: string, n: number, fit: number, contentVersion?: string) =>
    `/img/books/${encodeURIComponent(bookId)}/page/${n}${fit ? `?fit=${fit}` : ''}${contentVersion ? `${fit ? '&' : '?'}cv=${encodeURIComponent(contentVersion)}` : ''}`,
};
