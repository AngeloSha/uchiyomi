/** Public parameters for an iOS sign-in request. The verifier stays on the phone. */
export interface MobileSignInRequest {
  state: string;
  codeChallenge: string;
}

const stateToken = /^[A-Za-z0-9_-]{22,128}$/;
const token = /^[A-Za-z0-9_-]{43}$/;

export function mobileSignInRequest(url: URL): MobileSignInRequest | null {
  if (url.protocol !== 'https:' || url.username || url.password) return null;
  const states = url.searchParams.getAll('state');
  const challenges = url.searchParams.getAll('code_challenge');
  if (states.length !== 1 || challenges.length !== 1 || !stateToken.test(states[0]) || !token.test(challenges[0])) return null;
  return { state: states[0], codeChallenge: challenges[0] };
}

export function mobileSignInCallback(origin: string, state: string, code?: string): string {
  const url = new URL('com.uchiyomi.reader:/mobile-sign-in');
  if (code === undefined) url.searchParams.set('error', 'access_denied');
  else {
    if (typeof code !== 'string' || !token.test(code)) throw new Error('Invalid mobile sign-in response');
    url.searchParams.set('code', code);
  }
  url.searchParams.set('state', state);
  url.searchParams.set('iss', origin);
  return url.href;
}

// OIDC ends on the server's Home (or /login on refusal). Remember the request only in the
// tab that explicitly left for the provider. The return destination is always our approval page.
const pendingProviderKey = 'uchiyomi.mobileSignIn.oidc';
const providerTTL = 10 * 60 * 1000;

export function rememberProviderRequest(storage: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>, request: MobileSignInRequest, now = Date.now()): void {
  storage.setItem(pendingProviderKey, JSON.stringify({ ...request, expiresAt: now + providerTTL }));
}

export function providerReturnURL(storage: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>, location: URL, now = Date.now()): string | null {
  if (location.protocol !== 'https:' || !['/', '/login', '/login/'].includes(location.pathname)) return null;
  const raw = storage.getItem(pendingProviderKey);
  if (!raw) return null;
  storage.removeItem(pendingProviderKey);
  try {
    const saved = JSON.parse(raw);
    if (typeof saved.expiresAt !== 'number' || saved.expiresAt <= now || saved.expiresAt > now + providerTTL ||
        typeof saved.state !== 'string' || !stateToken.test(saved.state) ||
        typeof saved.codeChallenge !== 'string' || !token.test(saved.codeChallenge)) return null;
    const target = new URL('/mobile-sign-in/', location.origin);
    target.searchParams.set('state', saved.state);
    target.searchParams.set('code_challenge', saved.codeChallenge);
    const error = location.searchParams.get('sso_error');
    if (error) target.searchParams.set('sso_error', error.slice(0, 64));
    return target.href;
  } catch { return null; }
}
