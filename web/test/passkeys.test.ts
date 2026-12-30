// Verify the browser gate and cancellation through the actual SimpleWebAuthn client.
// The full enrollment, AutoFill and sign-in flow runs against a virtual authenticator in test/e2e.
import test from 'node:test';
import assert from 'node:assert/strict';
import { canCheckPasskeys, passkeyCancelled, passkeyListUnavailable, passkeySettings, passkeysAvailable, requestPasskey } from '../lib/passkeys';
import { ApiError, refreshSession, setAccessToken, setCurrentUser } from '../lib/api';

const passkeyOrigin = 'https://reader.example.test:8443';
const page = { isSecureContext: true, location: new URL(passkeyOrigin) };
const browser = globalThis as any;
browser.window = page;
browser.PublicKeyCredential = class {};
const credentials = { get() {}, create() {} };
Object.defineProperty(navigator, 'credentials', { configurable: true, value: credentials });

test('only a capable browser at the configured HTTPS origin sees passkeys', () => {
  const config = { passkeyOrigin };
  assert.equal(canCheckPasskeys(), true);
  assert.equal(passkeysAvailable(config), true);
  assert.equal(passkeysAvailable({}), false);
  assert.equal(passkeysAvailable({ passkeyOrigin: 'https://reader.example.test' }), false);
  assert.equal(passkeysAvailable({ ...config, desktop: true }), false);
  assert.equal(passkeysAvailable({ ...config, mode: 'oidc-only', rescue: true }), false);
  browser.window = { ...page, uchiyomiNative: { platform: 'ios', protocolVersion: 2 } };
  assert.equal(passkeysAvailable(config), false);
  browser.window = { ...page, isSecureContext: false };
  assert.equal(canCheckPasskeys(), false);
  assert.equal(passkeysAvailable(config), false);
  browser.window = { ...page, location: new URL('http://localhost') };
  assert.equal(canCheckPasskeys(), false);
  assert.equal(passkeysAvailable({ passkeyOrigin: 'http://localhost' }), false);
  browser.window = page;
  const key = browser.PublicKeyCredential;
  delete browser.PublicKeyCredential;
  assert.equal(canCheckPasskeys(), false);
  assert.equal(passkeysAvailable(config), false);
  browser.PublicKeyCredential = key;
});

test('only a temporary outage can retry a passkey list read and keep the previous list visible', () => {
  assert.equal(passkeyListUnavailable(new TypeError('Load failed')), true);
  assert.equal(passkeyListUnavailable(new ApiError(503, '{"error":"server_unavailable"}')), true);
  for (const status of [408, 502, 504]) assert.equal(passkeyListUnavailable(new ApiError(status, '')), true);
  for (const status of [401, 403, 404, 409, 423, 429]) assert.equal(passkeyListUnavailable(new ApiError(status, '')), false);
  assert.equal(passkeyListUnavailable(new DOMException('Cancelled', 'AbortError')), false);
});

test('Account offers removal only with browser access or matching reader and server support', async (t) => {
  const config = { passkeyOrigin, mobilePasskey: true };
  const signal = new AbortController().signal;
  setCurrentUser('owner');
  t.after(() => { browser.window = page; setCurrentUser(null); });
  const saved = { name: 'Phone', createdAt: '2026-12-01T12:00:00Z', lastUsedAt: null };
  let readerResponse: object;
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    const path = url.split('?')[0];
    if (path === '/auth/passkeys') return Response.json({ passkeys: [{ id: 'removal-id', ...saved }] });
    assert.equal(path, '/auth/passkeys/mobile');
    return Response.json(readerResponse);
  });
  const inline = passkeySettings(config, 'owner')!;
  assert.equal(inline.hosted, null);
  assert.deepEqual(await inline.load(signal), { passkeys: [{ id: 'removal-id', ...saved }] });
  for (const platform of ['ios', 'android']) {
    const reader = { platform, protocolVersion: 2, serverOrigin: passkeyOrigin };
    browser.window = { ...page, uchiyomiNative: reader };
    assert.equal(canCheckPasskeys(), false);
    assert.equal(passkeySettings(config, 'owner'), null, 'no inline fallback on an older reader');
    browser.window.uchiyomiNative = { ...reader, passkeyEnrollment: { version: 1 } };
    assert.equal(canCheckPasskeys(), true);
    assert.equal(passkeysAvailable(config), false);
    assert.equal(passkeySettings({ passkeyOrigin }, 'owner'), null);
    const settings = passkeySettings(config, 'owner')!;
    assert.equal(settings.hosted?.origin, passkeyOrigin);
    assert.notEqual(settings.key, inline.key);
    assert.notEqual(settings.key, passkeySettings(config, 'other')!.key);
    readerResponse = { eligible: true }; // Earlier servers only reported eligibility.
    assert.deepEqual(await settings.load(signal), { passkeys: null });
    readerResponse = { eligible: true, passkeys: [saved] };
    assert.deepEqual(await settings.load(signal), { passkeys: [saved] });
    readerResponse = { eligible: false, passkeys: [saved] };
    assert.equal(await settings.load(signal), null);
    readerResponse = { eligible: true, passkeys: [{ ...saved, removeId: 'removal-id' }] };
    assert.deepEqual(await settings.load(signal), { passkeys: [saved] }, 'older reader stays read-only');
    browser.window.uchiyomiNative.passkeyManagement = { version: 1 };
    const management = passkeySettings(config, 'owner')!;
    assert.notEqual(management.key, settings.key);
    assert.deepEqual(await management.load(signal), { passkeys: [{ ...saved, id: 'removal-id' }] });
    readerResponse = { eligible: true, passkeys: [saved] };
    assert.deepEqual(await management.load(signal), { passkeys: [saved] }, 'older server stays read-only');
  }
});

test('a foreground list read can recover across cookie rotation but a real refusal stays final', async t => {
  browser.window = { ...page, uchiyomiNative: {
    platform: 'ios', protocolVersion: 2, serverOrigin: passkeyOrigin, passkeyEnrollment: { version: 1 },
  } };
  setCurrentUser('owner');
  setAccessToken('fixture'); // Same-second refresh can change the cookie without changing the JWT.
  t.after(() => { browser.window = page; setCurrentUser(null); setAccessToken(null); });
  const settings = passkeySettings({ passkeyOrigin, mobilePasskey: true }, 'owner')!;
  const load = () => settings.load(new AbortController().signal);
  const list = '/auth/passkeys/mobile';
  const calls: string[] = [];
  let reply: Promise<Response>;
  t.mock.method(globalThis, 'fetch', async (path: string) => {
    calls.push(path);
    if (path === '/auth/refresh') return Response.json({ user: { id: 'owner' }, accessToken: 'fixture' });
    assert.equal(path, list);
    return reply;
  });
  for (const [error, rotate, retry] of [
    ['credential_required', true, true],
    ['credential_required', false, false],
    ['forbidden', true, false],
  ] as const) {
    const first = Promise.withResolvers<Response>();
    reply = first.promise;
    const pending = load();
    if (rotate) await refreshSession();
    reply = Promise.resolve(Response.json({ eligible: true, passkeys: [] }));
    first.resolve(Response.json({ error }, { status: 403 }));
    if (retry) assert.deepEqual(await pending, { passkeys: [] });
    else await assert.rejects(pending, { status: 403 });
    assert.deepEqual(calls.splice(0), [list, ...(rotate ? ['/auth/refresh'] : []), ...(retry ? [list] : [])]);
  }
});

test('unsupported or cancelled AutoFill issues no request, and cancelling a browser prompt is benign', async (t) => {
  const fetch = t.mock.method(globalThis, 'fetch', async () => Response.json({ challenge: 'dGVzdA' }));
  const controller = new AbortController();
  assert.equal(await requestPasskey(controller.signal, true), null);
  browser.PublicKeyCredential.isConditionalMediationAvailable = async () => true;
  const pending = requestPasskey(controller.signal, true);
  controller.abort();
  assert.equal(await pending, null);
  assert.equal(fetch.mock.callCount(), 0);

  const get = t.mock.method(credentials, 'get', async () => { throw new DOMException('Cancelled', 'NotAllowedError'); });
  await assert.rejects(requestPasskey(new AbortController().signal, false), passkeyCancelled);
  assert.equal(get.mock.callCount(), 1);
  assert.equal(passkeyCancelled(new DOMException('Already registered', 'InvalidStateError')), false);
});
