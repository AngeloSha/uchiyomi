import test from 'node:test';
import { hasNativeSignInLanding, nativeSignInHost } from '../lib/native';
import assert from 'node:assert/strict';
import { mobileSignInRequest, mobileSignInCallback, rememberProviderRequest, providerReturnURL } from '../lib/mobileSignIn';

const origin = 'https://reader.example:8443';
const state = 'x'.repeat(43), codeChallenge = 's'.repeat(43), code = 'a'.repeat(43);
const request = { state, codeChallenge };
const url = new URL('/mobile-sign-in/', origin);
url.searchParams.set('state', state);
url.searchParams.set('code_challenge', codeChallenge);

// Reintroduce by accepting http: or by taking the first of repeated state/code_challenge params in mobileSignInRequest.
test('hosted sign-in requires an HTTPS request and unambiguous valid PKCE values', () => {
  assert.deepEqual(mobileSignInRequest(url), request);
  for (const href of [url.href.replace('https:', 'http:'), url.href + '&state=' + state,
    url.href + '&code_challenge=' + codeChallenge, url.href.replace(state, ''), url.href.replace(codeChallenge, '?')]) {
    assert.equal(mobileSignInRequest(new URL(href)), null);
  }
  const extra = new URL(url); extra.searchParams.set('redirect_uri', 'https://unrelated.example');
  assert.deepEqual(mobileSignInRequest(extra), request);
});

// ⚠️ Reintroduce by building the callback from a query parameter (a redirect_uri) instead of the fixed app scheme:
// the code would go wherever the link says.
test('approval and cancellation always return to the fixed app callback with the issuing origin', () => {
  const success = new URL(mobileSignInCallback(origin, state, code));
  assert.equal(success.protocol, 'com.uchiyomi.reader:');
  assert.equal(success.pathname, '/mobile-sign-in');
  assert.equal(success.host, '');
  assert.deepEqual(Object.fromEntries(success.searchParams), { code, state, iss: origin });
  const cancel = new URL(mobileSignInCallback(origin, state));
  assert.deepEqual(Object.fromEntries(cancel.searchParams), { error: 'access_denied', state, iss: origin });
  assert.throws(() => mobileSignInCallback(origin, state, ''));
});

// Reintroduce by not removing the stored request in providerReturnURL, or by skipping its expiry check.
test('an OIDC roundtrip resumes the same approval once, at Home or on sign-in error, with a bounded lifetime', () => {
  const storage = new Map<string, string>();
  const tab = {
    setItem: (k: string, v: string) => storage.set(k, v),
    getItem: (k: string) => storage.get(k) ?? null,
    removeItem: (k: string) => storage.delete(k),
  };
  const home = new URL('/', origin), failed = new URL('/login?sso_error=access_denied', origin);
  assert.equal(providerReturnURL(tab, home), null);
  rememberProviderRequest(tab, request, 0);
  assert.equal(providerReturnURL(tab, new URL('/profile/', origin), 1), null);
  assert.equal(providerReturnURL(tab, home, 1), url.href);
  assert.equal(providerReturnURL(tab, home, 1), null);
  rememberProviderRequest(tab, request, 0);
  assert.equal(providerReturnURL(tab, failed, 1), url.href + '&sso_error=access_denied');
  rememberProviderRequest(tab, request, 0);
  assert.equal(providerReturnURL(tab, home, 610000), null);
  assert.equal(storage.size, 0);
});

// Reintroduce by showing the button without config.mobileSignIn, or for a non-HTTPS serverOrigin, in nativeSignInHost.
test('server sign-in appears only for a capable wrapper and server, naming the exact selected HTTPS host', () => {
  const old = Object.getOwnPropertyDescriptor(globalThis, 'window');
  const marker = { platform: 'ios', protocolVersion: 2, serverOrigin: origin, serverSignIn: { version: 1 } };
  try {
    Object.defineProperty(globalThis, 'window', { configurable: true, value: {} });
    assert.equal(nativeSignInHost(true), null);
    Object.assign(window, { uchiyomiNative: marker });
    assert.equal(nativeSignInHost(undefined), null);
    assert.equal(nativeSignInHost(true), 'reader.example:8443');
    for (const serverOrigin of ['https://reader.example/path', 'http://reader.example', 'https://name@reader.example', 'invalid']) {
      Object.assign(window, { uchiyomiNative: { ...marker, serverOrigin } });
      assert.equal(nativeSignInHost(true), null);
    }
    Object.assign(window, { uchiyomiNative: { ...marker, serverSignIn: undefined } });
    assert.equal(nativeSignInHost(true), null);
  } finally {
    if (old) Object.defineProperty(globalThis, 'window', old);
    else Reflect.deleteProperty(globalThis, 'window');
  }
});

// Reintroduce by making hasNativeSignInLanding depend on the server's mobileSignIn flag: older servers lose the native screen.
test('the native signed-out landing is opt-in and independent of server capability', () => {
  const old = Object.getOwnPropertyDescriptor(globalThis, 'window');
  const marker = { platform: 'ios', protocolVersion: 2, serverOrigin: origin };
  try {
    Object.defineProperty(globalThis, 'window', { configurable: true, value: {} });
    assert.equal(hasNativeSignInLanding(), false);
    for (const [serverSignIn, expected] of [
      [undefined, false], [{ version: 1 }, false], [{ version: 1, hostedOnly: false }, false],
      [{ version: 2, hostedOnly: true }, false], [{ version: 1, hostedOnly: true }, true],
    ] as const) {
      Object.assign(window, { uchiyomiNative: { ...marker, serverSignIn } });
      assert.equal(hasNativeSignInLanding(), expected);
    }
    Object.assign(window, { uchiyomiNative: { ...marker, platform: 'desktop', serverSignIn: { version: 1, hostedOnly: true } } });
    assert.equal(hasNativeSignInLanding(), false);
  } finally {
    if (old) Object.defineProperty(globalThis, 'window', old);
    else Reflect.deleteProperty(globalThis, 'window');
  }
});
