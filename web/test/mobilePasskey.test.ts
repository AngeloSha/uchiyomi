import test from 'node:test';
import assert from 'node:assert/strict';
import { refreshSession, setAccessToken, setCurrentUser } from '../lib/api';
import { hostedPasskeys, mobilePasskeyCallback, mobilePasskeyRequest } from '../lib/mobilePasskey';

const origin = 'https://reader.example:8443';
const request = 'r'.repeat(43), state = 's'.repeat(43);
const host = { platform: 'ios', protocolVersion: 2, serverOrigin: origin, passkeyEnrollment: { version: 1 } };
const config = { passkeyOrigin: origin, mobilePasskey: true };
const page: { uchiyomiNative: typeof host & { passkeyManagement?: { version: number } } } = { uchiyomiNative: { ...host } };
Object.defineProperty(globalThis, 'window', { configurable: true, value: page });

test('the Account action requires matching reader and server capabilities at the exact configured HTTPS origin', () => {
  assert.equal(hostedPasskeys(config, 'owner')?.origin, origin);
  for (const overrides of [{ mobilePasskey: false }, { mobilePasskey: undefined }, { desktop: true },
    { mode: 'oidc-only' as const }, { passkeyOrigin: 'https://reader.example' }]) {
    assert.equal(hostedPasskeys({ ...config, ...overrides }, 'owner'), null);
  }
  for (const overrides of [{ platform: 'other' }, { protocolVersion: 1 }, { passkeyEnrollment: { version: 2 } },
    { serverOrigin: 'http://reader.example' }, { serverOrigin: origin + '/profile' }]) {
    page.uchiyomiNative = { ...host, ...overrides };
    assert.equal(hostedPasskeys({ ...config, passkeyOrigin: page.uchiyomiNative.serverOrigin }, 'owner'), null);
  }
  page.uchiyomiNative = { ...host };
});

test('only the hosted passkey path and two unambiguous fragment parameters are accepted', () => {
  const href = origin + '/mobile-passkey/#state=' + state + '&request=' + request;
  assert.deepEqual(mobilePasskeyRequest(new URL(href)), { state, request });
  for (const invalid of [href.replace('https:', 'http:'), href.replace('reader', 'me@reader'),
    href.replace('passkey', 'sign-in'), href.replace('#', '?'), href.replace('#', '?redirect=any#'),
    href + '&state=' + state, href + '&request=' + request, href + '&code=x', href + '&removeId=123',
    href.replace(request, 'short'), href.replace(state, ' '.repeat(43))]) {
    assert.equal(mobilePasskeyRequest(new URL(invalid)), null);
  }
  for (const result of ['added', 'removed', 'failed', 'cancelled'] as const) {
    const url = new URL(mobilePasskeyCallback(origin, state, result));
    assert.equal(url.protocol, 'com.uchiyomi.reader:');
    assert.equal(url.host, '');
    assert.equal(url.pathname, '/mobile-passkey');
    assert.equal(url.hash, '');
    assert.deepEqual(Object.fromEntries(url.searchParams), { state, iss: origin, result });
  }
});

function accountButton() {
  return Object.assign(new EventTarget(), { isConnected: true, dataset: {} }) as HTMLButtonElement;
}

const removeId = '49b31697-c59d-4ac7-877e-930f0e99abc1';
const manager = { ...host, passkeyManagement: { version: 1 } };

test('the reader accepts a change only when the callback and server confirm the requested operation', async t => {
  setCurrentUser('owner');
  const button = accountButton();
  const calls: [string, object][] = [];
  let confirmation: object;
  t.mock.method(globalThis, 'fetch', async (url: string, opts: RequestInit) => {
    const path = url.split('?')[0];
    calls.push([path, JSON.parse(String(opts.body))]);
    return Response.json(path === '/auth/passkeys/mobile/start' ? { request } : confirmation);
  });
  for (const [id, detail, server, expected] of [
    [undefined, 'added', { added: true }, 'added'],
    [undefined, 'added', { added: false }, 'failed'],
    [undefined, 'cancelled', { added: false }, 'cancelled'],
    [undefined, 'unexpected', { added: true }, 'failed'],
    [removeId, 'removed', { removed: true }, 'removed'],
    [removeId, 'removed', { removed: false }, 'failed'],
    [removeId, 'removed', { added: true }, 'failed'],
    [removeId, 'added', { removed: true }, 'failed'],
    [removeId, 'cancelled', { removed: true }, 'failed'],
  ] as const) {
    page.uchiyomiNative = id ? manager : host;
    confirmation = server;
    button.addEventListener('uchiyomi:passkey-start', () => {
      assert.equal(button.dataset.passkeyRequest, request);
      button.dispatchEvent(new Event('uchiyomi:passkey-open'));
      button.dispatchEvent(new CustomEvent('uchiyomi:passkey-result', { detail }));
    }, { once: true });
    assert.equal(await hostedPasskeys(config, 'owner')!.open(button, new AbortController().signal, id), expected);
    assert.deepEqual(calls.splice(0), [
      ['/auth/passkeys/mobile/start', id ? { removeId } : {}],
      ['/auth/passkeys/mobile/finish', { request }],
    ]);
    assert.equal(button.dataset.passkeyRequest, undefined);
  }
});

test('a sheet returning during foreground refresh confirms with the renewed session', async t => {
  setCurrentUser('owner');
  setAccessToken('old');
  t.after(() => { setCurrentUser(null); setAccessToken(null); });
  page.uchiyomiNative = host;
  const button = accountButton();
  const rotation = Promise.withResolvers<Response>();
  t.mock.method(globalThis, 'fetch', async (url: string, opts: RequestInit) => {
    if (url === '/auth/refresh') return rotation.promise;
    const path = url.split('?')[0];
    if (path === '/auth/passkeys/mobile/start') return Response.json({ request });
    assert.equal(path, '/auth/passkeys/mobile/finish');
    assert.equal(new Headers(opts.headers).get('authorization'), 'Bearer renewed');
    return Response.json({ added: true });
  });
  button.addEventListener('uchiyomi:passkey-start', () => {
    void refreshSession();
    button.dispatchEvent(new CustomEvent('uchiyomi:passkey-result', { detail: 'added' }));
    rotation.resolve(Response.json({ user: { id: 'owner' }, accessToken: 'renewed' }));
  });
  assert.equal(await hostedPasskeys(config, 'owner')!.open(button, new AbortController().signal), 'added');
});

test('a reader without management support cannot start removal', async t => {
  setCurrentUser('owner');
  const fetch = t.mock.method(globalThis, 'fetch', async () => Response.error());
  for (const passkeyManagement of [undefined, { version: 2 }]) {
    page.uchiyomiNative = { ...host, passkeyManagement };
    assert.equal(await hostedPasskeys(config, 'owner')!.open(accountButton(), new AbortController().signal, removeId), null);
  }
  assert.equal(fetch.mock.callCount(), 0);
});

test('a retired document, account, server or action cannot accept a delayed sheet result', async (t) => {
  const calls: string[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    calls.push(url.split('?')[0]);
    return Response.json({ request });
  });
  for (const change of ['owner', 'server', 'capability', 'management', 'unmount', 'abort']) {
    setCurrentUser('owner');
    page.uchiyomiNative = { ...manager };
    const controller = new AbortController();
    const button = accountButton();
    button.addEventListener('uchiyomi:passkey-start', () => {
      if (change === 'owner') setCurrentUser('someone-else');
      if (change === 'server') page.uchiyomiNative.serverOrigin = 'https://other.example';
      if (change === 'capability') page.uchiyomiNative.passkeyEnrollment = { version: 2 };
      if (change === 'management') delete page.uchiyomiNative.passkeyManagement;
      if (change === 'unmount') Object.assign(button, { isConnected: false });
      if (change === 'abort') controller.abort();
      button.dispatchEvent(new CustomEvent('uchiyomi:passkey-result', { detail: change === 'management' ? 'removed' : 'added' }));
    });
    const id = change === 'management' ? removeId : undefined;
    assert.equal(await hostedPasskeys(config, 'owner')!.open(button, controller.signal, id), null);
    assert.deepEqual(calls.splice(0), ['/auth/passkeys/mobile/start'], 'no finish after ' + change);
    assert.equal(button.dataset.passkeyRequest, undefined);
  }
});

test('a failed request reports an error only to the reader that opened it', async (t) => {
  setCurrentUser('owner');
  page.uchiyomiNative = { ...host, platform: 'android' };
  const enrollment = hostedPasskeys(config, 'owner')!;
  const open = () => enrollment.open(accountButton(), new AbortController().signal);
  let switched = false;
  t.mock.method(globalThis, 'fetch', async () => {
    if (switched) page.uchiyomiNative.serverOrigin = 'https://other.example';
    return Response.json({ error: 'locked' }, { status: 423 });
  });
  await assert.rejects(open(), { status: 423 });
  switched = true;
  assert.equal(await open(), null);
});
