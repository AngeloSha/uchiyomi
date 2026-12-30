// E2E_WALK_SCRIPT=test/e2e/passkeysWalk.mjs bash web/test/e2e/up.sh
// Or run once with BASE=http://127.0.0.1:PORT against a disposable AIO server with
// PUBLIC_ORIGIN=https://localhost:(PORT+1) and E2E_USER/E2E_PASS naming its test admin.
// E2E_READER_PLATFORM=android exercises the same bridge with the web service worker active.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, createHmac, randomBytes, X509Certificate } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { request } from 'node:http';
import { createServer } from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import puppeteer from 'puppeteer';
import { openControlledReader, submitPasswordForm } from './browserSignIn.mjs';
import { fixtureLogin } from './loginCooldown.mjs';

const base = process.env.BASE;
const readerPlatform = process.env.E2E_READER_PLATFORM ?? 'ios';
assert.ok(['ios', 'android'].includes(readerPlatform));
assert.match(base, /^http:\/\/127\.0\.0\.1:\d+$/, 'disposable loopback server required');
const port = Number(new URL(base).port) + 1;
const origin = `https://localhost:${port}`;
const config = await (await fetch(base + '/auth/config')).json();
assert.equal(config.passkeyOrigin, origin, 'check PUBLIC_ORIGIN');

// Trust this certificate only in our temporary Chromium profile. Never install a CA or disable TLS verification globally.
function loopbackCertificate() {
  const dir = mkdtempSync(join(tmpdir(), 'uchiyomi-e2e-'));
  try {
    execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
      '-subj', '/CN=localhost', '-keyout', 'key.pem', '-out', 'cert.pem'], { cwd: dir, stdio: 'pipe' });
    return { key: readFileSync(join(dir, 'key.pem')), cert: readFileSync(join(dir, 'cert.pem')) };
  } finally { rmSync(dir, { recursive: true, force: true }); }
}
const tls = loopbackCertificate();
const pin = createHash('sha256').update(new X509Certificate(tls.cert).publicKey.export({ type: 'spki', format: 'der' })).digest('base64');
let listFailures = 0;
const held = new Map();
const proxy = createServer(tls, async (req, res) => {
  if (held.has(req.url)) await held.get(req.url);
  // Simulate a network outage on unlock without interfering with session refresh.
  if (req.method === 'GET' && req.url === '/auth/passkeys/mobile' && listFailures > 0) {
    listFailures--;
    res.writeHead(503, { 'content-type': 'application/json', 'x-e2e-outage': '1' });
    res.end(JSON.stringify({ error: 'server_unavailable' }));
    return;
  }
  const upstream = request(base, {
    path: req.url, method: req.method, headers: { ...req.headers, 'x-forwarded-proto': 'https' },
  }, (reply) => { res.writeHead(reply.statusCode, reply.headers); reply.pipe(res); });
  upstream.on('error', () => res.destroy());
  req.pipe(upstream);
});

// Seed a second factor exactly once. Use different, real recovery codes for management and sign-in.
function totp(secret) {
  const bits = [...secret].map(c => 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'.indexOf(c).toString(2).padStart(5, '0')).join('');
  const key = Buffer.from(bits.match(/.{8}/g).map(byte => parseInt(byte, 2)));
  const step = Buffer.alloc(8);
  step.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 30000)));
  const h = createHmac('sha1', key).update(step).digest();
  return String((h.readUInt32BE(h.at(-1) & 15) & 0x7fffffff) % 1000000).padStart(6, '0');
}

async function fixture(path, token, body, method = 'POST') {
  const result = await fetch(base + path, { method, headers: {
    authorization: `Bearer ${token}`, 'content-type': 'application/json',
  }, body: JSON.stringify(body) });
  assert.equal(result.status, 200, path);
  return result.json();
}

const password = randomBytes(24).toString('base64url');
const admin = await (await fixtureLogin(base, { username: process.env.E2E_USER, password: process.env.E2E_PASS })).json();
const accounts = [];
let browser;
try {
  proxy.listen(port, '127.0.0.1');
  await once(proxy, 'listening');
  for (const prefix of ['one', 'two']) {
    const username = prefix + randomBytes(5).toString('hex');
    accounts.push(await fixture('/api/admin/users', admin.accessToken, { username, password }));
  }
  const [one, two] = accounts;
  browser = await puppeteer.launch({ args: [`--ignore-certificate-errors-spki-list=${pin}`] });
  const page = await browser.newPage();
  const failures = [];
  page.on('pageerror', err => failures.push(err.message));
  page.on('response', res => { if (res.status() >= 500) failures.push(new URL(res.url()).pathname); });
  await page.setViewport({ width: 1280, height: 900 });
  const cdp = await page.createCDPSession();
  await cdp.send('WebAuthn.enable');
  const device = await cdp.send('WebAuthn.addVirtualAuthenticator', { options: {
    protocol: 'ctap2', transport: 'internal', hasResidentKey: true, hasUserVerification: true, isUserVerified: true,
  } });
  const response = (path, client = page) => client.waitForResponse(r =>
    new URL(r.url()).pathname === path && r.request().method() === 'POST');
  const click = async (selector, path, status = 200) => {
    const [result] = await Promise.all([response(path), page.click(selector)]);
    assert.equal(result.status(), status, path);
    if (path !== '/auth/logout') return result.json();
  };
  const button = '[data-passkey-login]';
  const form = '#passkeys form';
  const verify = '/auth/passkeys/login/verify';
  const signInWithRecovery = async code => {
    assert.equal((await click(button, verify, 401)).error, 'totp_required');
    await page.waitForSelector('#login-code');
    await page.type('#login-code', code);
    assert.equal((await click('form button[type=submit]', '/auth/passkeys/login/code')).user.id, two.id);
  };
  const account = async user => {
    await page.waitForSelector('#passkeys');
    assert.ok((await page.$eval('#signed-in', el => el.textContent)).includes('@' + user.username));
  };
  const browserAdd = '#passkeys button[aria-expanded=false]';
  const passkeyCard = async (client, button) => ({
    description: await client.$eval('#passkeys p', el => el.innerText),
    action: await client.$eval(button, el => el.innerText),
  });
  // Keep the credential fields together so AutoFill sees the same password prompt on Add and Remove.
  const checkConfirmation = async (action, withCode) => {
    await page.waitForSelector(form);
    const fields = await page.$eval(form, el => ({
      focused: document.activeElement === el.elements.namedItem('password'),
      submit: el.querySelector('button[type=submit]').innerText,
      inputs: [...el.querySelectorAll('input')].map(input => [input.name, input.autocomplete]),
    }));
    assert.ok(fields.focused, 'Current password should receive initial focus');
    assert.equal(fields.submit, action === 'add' ? 'Add passkey' : 'Remove', 'Safari uses the button text for AutoFill');
    assert.deepEqual(fields.inputs, [
      ...(action === 'add' ? [['name', 'off']] : []),
      ['username', 'username'], ['password', 'current-password'],
      ...(withCode ? [['code', 'one-time-code']] : []),
    ]);
  };
  const enroll = async (name, code) => {
    await page.click(browserAdd);
    await checkConfirmation('add', !!code);
    await page.type(form + ' [name=name]', name);
    await page.type(form + ' [name=password]', password);
    if (code) await page.type(form + ' [name=code]', code);
    await click(form + ' button[type=submit]', '/auth/passkeys/register/verify');
    await page.waitForFunction(name => document.querySelector('#passkeys').textContent.includes(name), {}, name);
    const { credentials } = await cdp.send('WebAuthn.getCredentials', device);
    assert.equal(credentials.length, 1);
    assert.equal(credentials[0].isResidentCredential, true);
    assert.equal(credentials[0].rpId, 'localhost');
    return credentials[0];
  };
  const signOut = async () => {
    await click('#sign-out button', '/auth/logout');
    await page.waitForSelector(button);
    assert.equal(await page.$eval('#login-username', input => input.value), '');
    assert.equal(await page.$eval('#login-password', input => input.value), '');
  };

  await openControlledReader(page, base);
  await page.waitForSelector('#login-username');
  assert.equal(await page.$(button), null, 'alternate address only offers password sign-in');
  await openControlledReader(page, origin + '/profile/?tab=account');
  await page.waitForSelector(button);
  assert.equal((await submitPasswordForm(page, one.username, password)).status(), 200);
  await account(one);

  // Hold each initial read separately. Loading Passkeys must not reflow the other Account cards.
  await page.setViewport({ width: 1920, height: 1080 });
  const positions = () => page.evaluate(() => {
    const first = document.getElementById('signed-in');
    return ['two-factor', 'sessions', 'sign-out'].map(id => {
      const card = document.getElementById(id);
      return [card.offsetLeft - first.offsetLeft, card.offsetTop - first.offsetTop];
    });
  });
  const configGate = Promise.withResolvers(), listGate = Promise.withResolvers();
  held.set('/auth/config', configGate.promise);
  held.set('/auth/passkeys', listGate.promise);
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.waitForSelector('#sign-out button:enabled');
  const initial = await positions();
  const listRequested = page.waitForRequest(origin + '/auth/passkeys');
  configGate.resolve();
  await listRequested;
  assert.equal(await page.$('#passkeys button'), null);
  assert.deepEqual(await positions(), initial, 'waiting for the passkey list');
  listGate.resolve();
  held.clear();
  await account(one);
  assert.deepEqual(await positions(), initial, 'showing the passkey card');
  await page.setViewport({ width: 1280, height: 900 });
  console.log('✓ desktop Account cards stay in place while passkey eligibility loads');

  const primary = await enroll('First key');
  // With only one resident key, Chromium's virtual authenticator accepts a conditional request automatically.
  const autofill = response(verify);
  await click('#sign-out button', '/auth/logout');
  assert.equal((await (await autofill).json()).user.id, one.id);
  await account(one);
  // Exercise browsers without conditional UI too, so the button can be tested without racing AutoFill.
  // Both navigator.credentials methods and all authenticator responses remain real.
  await page.evaluateOnNewDocument(() => { PublicKeyCredential.isConditionalMediationAvailable = async () => false; });
  await signOut();
  assert.equal((await click(button, verify)).user.id, one.id);
  await account(one);
  assert.match(await page.$eval('#passkeys', el => el.textContent), /last used/);
  console.log('✓ discoverable credential, username-free AutoFill and explicit passkey sign-in');

  await cdp.send('WebAuthn.clearCredentials', device); // a different authenticator for the same reader
  const spare = await enroll('Spare key');
  assert.equal(spare.userHandle, primary.userHandle);
  await signOut();
  await page.type('#login-username', one.username);
  await cdp.send('WebAuthn.setUserVerified', { ...device, isUserVerified: false }); // browser returns NotAllowedError
  await click(button, '/auth/passkeys/login/options');
  await page.waitForSelector(button + ':enabled');
  assert.equal(await page.$('form [role=alert]'), null);
  assert.equal(await page.$eval('#login-username', input => input.value), one.username);
  await page.type('#login-password', password);
  assert.equal((await click('form button[type=submit]', '/auth/login')).user.id, one.id);
  await account(one);
  console.log('✓ cancellation preserves the typed username and password fallback works');

  await page.click('#passkeys button[aria-label*="Spare key"]');
  await checkConfirmation('remove', false);
  await page.type(form + ' [name=password]', password);
  await click(form + ' button[type=submit]', '/auth/passkeys/remove');
  await page.waitForFunction(() => !document.querySelector('#passkeys').textContent.includes('Spare key'));
  assert.ok((await page.$eval('#passkeys', el => el.textContent)).includes('First key'));
  await signOut();
  await cdp.send('WebAuthn.setUserVerified', { ...device, isUserVerified: true });
  assert.equal((await click(button, verify, 401)).error, 'invalid_credentials');
  await page.waitForSelector('form [role=alert]');
  assert.equal(await page.evaluate(async () => (await fetch('/auth/refresh', { method: 'POST' })).status), 401);
  console.log('✓ two keys, removal and refusal of a still-local revoked credential');

  await cdp.send('WebAuthn.clearCredentials', device);
  // Sign-up supplies the registration challenge. Nobody should have to type their new password again.
  const offer = 'form[data-signup-passkey]';
  const create = offer + ' button[type=submit]';
  const signUp = async () => {
    await page.waitForSelector('[data-create-account]');
    await page.click('[data-create-account]');
    await page.waitForSelector('form input[autocomplete=new-password]');
    const username = 'reader-' + randomBytes(5).toString('hex');
    await page.type('form input[autocomplete=username]', username);
    const fields = await page.$$('form input[autocomplete=new-password]');
    assert.equal(fields.length, 2);
    for (const field of fields) await field.type(password);
    const { user, passkeyOptions } = await click('form button[type=submit]', '/auth/register');
    accounts.push(user);
    assert.equal(user.username, username);
    assert.ok(passkeyOptions?.challenge);
    await page.waitForSelector(create);
    assert.equal(await page.$('input[type=password]'), null);
    return user;
  };
  const registration = allowRegistration => fixture('/api/admin/settings', admin.accessToken, { allowRegistration }, 'PATCH');
  const verifyRegistration = '/auth/passkeys/register/verify';
  const enrollmentRequests = [];
  const observe = req => {
    const path = new URL(req.url()).pathname;
    if (path.startsWith('/auth/passkeys/register/')) enrollmentRequests.push(req);
  };
  page.on('request', observe);
  try {
    if (!config.allowRegistration) await registration(true);
    await page.reload();
    const accepted = await signUp();
    const name = offer + ' input[name=name]';
    assert.ok(await page.$eval(name, input => input.value.trim()));
    await page.$eval(name, input => input.select());
    await page.keyboard.type('New reader key');
    // Rotate the cookie after the device has created its key but before the server sees the proof.
    const gate = Promise.withResolvers();
    held.set(verifyRegistration, gate.promise);
    await Promise.all([page.waitForRequest(origin + verifyRegistration), page.click(create)]);
    const [refresh] = await Promise.all([
      response('/auth/refresh'), page.evaluate(() => window.dispatchEvent(new Event('online'))),
    ]);
    assert.equal(refresh.status(), 200);
    const stale = response(verifyRegistration);
    held.delete(verifyRegistration);
    gate.resolve();
    assert.equal((await stale).status(), 403);
    await account(accepted);
    assert.equal(await page.$eval('#passkeys bdi', el => el.textContent), 'New reader key');
    await signOut();
    assert.equal((await click(button, verify)).user.id, accepted.id);
    await account(accepted);
    await signOut();
    console.log('✓ sign-up enrollment survives session rotation and the saved key signs in');

    await cdp.send('WebAuthn.clearCredentials', device);
    const skipped = await signUp();
    await cdp.send('WebAuthn.setUserVerified', { ...device, isUserVerified: false });
    await page.click(create);
    await page.waitForSelector(create + ':enabled');
    assert.equal(await page.$(offer + ' [role=alert]'), null);
    await page.click(offer + ' button[data-skip-passkey]');
    await account(skipped);
    assert.equal(await page.$('#passkeys bdi'), null);
    await signOut();
    assert.equal((await submitPasswordForm(page, skipped.username, password)).status(), 200);
    await account(skipped);
    await signOut();
    assert.deepEqual(enrollmentRequests.map(req => new URL(req.url()).pathname), [verifyRegistration, verifyRegistration],
      'one retry, no second password check or verification after cancellation');
    assert.ok(enrollmentRequests[0].postData() === enrollmentRequests[1].postData(), 'reuse the original device response');
    console.log('✓ cancelling enrollment keeps Not now available, and the password still works');
  } finally {
    page.off('request', observe);
    if (!config.allowRegistration) await registration(false);
    await cdp.send('WebAuthn.setUserVerified', { ...device, isUserVerified: true });
  }

  const second = await (await submitPasswordForm(page, two.username, password)).json();
  await account(two);
  const { secret } = await fixture('/auth/totp/setup', second.accessToken, {});
  const { recoveryCodes } = await fixture('/auth/totp/enable', second.accessToken, { password, code: totp(secret) });
  await page.reload();
  await account(two);
  const browserCard = await passkeyCard(page, browserAdd);
  const other = await enroll('Other reader', recoveryCodes[0]);
  assert.notEqual(other.userHandle, primary.userHandle);
  await signOut();
  console.log('✓ separate accounts and enrollment with two-factor authentication');

  let approvals = 0;
  page.on('request', r => { if (new URL(r.url()).pathname === '/auth/mobile/authorize') approvals++; });
  const openSignIn = async () => {
    const state = randomBytes(24).toString('base64url');
    const codeVerifier = randomBytes(32).toString('base64url');
    const challenge = createHash('sha256').update(codeVerifier).digest('base64url');
    await page.goto(`${origin}/mobile-sign-in/?state=${state}&code_challenge=${challenge}`);
    await page.waitForSelector(button);
    return { state, codeVerifier };
  };
  const approve = async (state, priorApprovals) => {
    const approval = '::-p-aria(Continue as ' + two.username + ')';
    await page.waitForSelector(approval);
    assert.equal(approvals, priorApprovals);
    const { code } = await click(approval, '/auth/mobile/authorize');
    const callback = new URL(await (await page.waitForSelector('a[href*="code="]')).evaluate(el => el.href));
    assert.equal(callback.protocol, 'com.uchiyomi.reader:');
    assert.equal(callback.searchParams.get('iss'), origin);
    assert.ok(callback.searchParams.get('state') === state);
    assert.ok(callback.searchParams.get('code') === code);
    return code;
  };
  await page.setViewport({ width: 390, height: 844 });
  const { state, codeVerifier } = await openSignIn();
  await page.click('[data-remember]');
  assert.equal((await click(button, verify, 401)).error, 'totp_required');
  await page.waitForSelector('#login-code');
  const remembered = async () => (await page.browserContext().cookies()).some(c => c.name === 'yomi_dev');
  assert.equal(await remembered(), false);
  assert.equal(await page.evaluate(async () => (await fetch('/auth/refresh', { method: 'POST' })).status), 401);
  await page.type('#login-code', recoveryCodes[0]); // enrollment already spent this code
  assert.equal((await click('form button[type=submit]', '/auth/passkeys/login/code', 401)).error, 'totp_invalid');
  await page.waitForSelector('form [role=alert]');
  await page.type('#login-code', recoveryCodes[1]);
  assert.equal((await click('form button[type=submit]', '/auth/passkeys/login/code')).user.id, two.id);
  const code = await approve(state, 0);
  assert.equal(await remembered(), true);

  // Separate cookie jar for the app. Browser sign-out must leave the redeemed session usable.
  const app = await (await browser.createBrowserContext()).newPage();
  await app.goto(origin + '/auth/config');
  const exchange = (code, verifier) => app.evaluate(async (code, codeVerifier) => (await fetch('/auth/mobile/exchange', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code, codeVerifier }),
  })).status, code, verifier);
  assert.equal(await exchange(code, codeVerifier), 204);
  assert.equal(await page.evaluate(async () => (await fetch('/auth/logout', { method: 'POST' })).status), 200);
  assert.equal(await app.evaluate(async () => (await (await fetch('/auth/refresh', { method: 'POST' })).json()).user.id), two.id);
  console.log('✓ mobile second factor, explicit approval, callback, exchange and independent refresh');

  // The two cookie jars now model the signed-in app and the system browser. Only the wrapper's
  // button events and custom URL handoff are simulated. The account page and hosted form run as shipped.
  const add = '[data-uchiyomi-add-passkey]';
  const remove = '[data-uchiyomi-remove-passkey]';
  const removePhone = remove + '[aria-label*="Phone key"]';
  await app.setViewport({ width: 390, height: 844 });
  const installBridge = capabilities => app.evaluateOnNewDocument((serverOrigin, platform, capabilities) => {
    window.uchiyomiNative = { platform, protocolVersion: 2, serverOrigin, passkeyEnrollment: { version: 1 }, ...capabilities };
    window.addEventListener('uchiyomi:passkey-start', event => {
      const button = event.target;
      window.enrollment = { button, request: button.dataset.passkeyRequest };
      button.dispatchEvent(new Event('uchiyomi:passkey-open', { bubbles: true }));
    });
  }, origin, readerPlatform, capabilities);
  const legacy = await installBridge({});
  app.on('pageerror', err => failures.push(err.message));
  app.on('response', res => {
    if (res.status() >= 500 && !res.headers()['x-e2e-outage']) failures.push(new URL(res.url()).pathname);
  });
  const accountURL = origin + '/profile/?tab=account';
  if (readerPlatform === 'android') await openControlledReader(app, accountURL);
  else await app.goto(accountURL);
  await app.waitForSelector(add);
  assert.deepEqual(await passkeyCard(app, add), browserCard, 'the reader and browser offer the same passkey action');
  assert.equal(await app.$(form), null, 'the app must not enroll locally');
  assert.equal(await app.$eval('#passkeys bdi', el => el.innerText), 'Other reader');
  assert.equal(await app.$(remove), null, 'an older reader can only add');
  await app.removeScriptToEvaluateOnNewDocument(legacy.identifier);
  await installBridge({ passkeyManagement: { version: 1 } });
  await app.reload();
  await app.waitForSelector(add);
  const checkReaderKeys = async (added, used = false) => {
    const names = await app.$$eval('#passkeys bdi', keys => keys.map(key => key.innerText));
    assert.deepEqual(names.sort(), added ? ['Other reader', 'Phone key'] : ['Other reader']);
    const card = await app.$eval('#passkeys', el => el.innerText);
    assert.match(card, /last used/);
    assert.equal(card.includes('never used'), added && !used);
    assert.equal(await app.$$eval(remove, buttons => buttons.length), names.length);
  };
  await checkReaderKeys(false);
  const guardSession = req => {
    const path = new URL(req.url()).pathname;
    if (req.isNavigationRequest() || /^\/auth\/(mobile|switch|logout|login|leave|passkeys\/remove)\b/.test(path)) failures.push(path);
  };
  app.on('request', guardSession);

  const start = async (selector = add) => {
    await app.bringToFront();
    const [res] = await Promise.all([response('/auth/passkeys/mobile/start', app), app.click(selector)]);
    assert.equal(res.status(), 200);
    const body = JSON.parse(res.request().postData());
    if (selector === add) assert.deepEqual(body, {});
    else assert.ok(body.removeId);
    await app.waitForFunction(() => !!window.enrollment);
    assert.equal(await app.evaluate(selector => window.enrollment.button.matches(selector), selector), true);
    assert.equal(await app.$(form), null, 'reader never handles passkey confirmation');
    const request = await app.evaluate(() => window.enrollment.request);
    assert.equal(request, (await res.json()).request);
    return { request, state: randomBytes(32).toString('base64url'), removeId: body.removeId };
  };
  const openSheet = async ({ state, request }) => {
    await page.bringToFront();
    await page.goto(origin + '/mobile-passkey/#' + new URLSearchParams({ state, request }));
  };
  const callbackResult = async ({ state }, result) => {
    const link = await page.waitForSelector(`a[href^="com.uchiyomi.reader:/mobile-passkey?"][href*="result=${result}"]`);
    const url = new URL(await link.evaluate(el => el.href));
    assert.deepEqual(Object.fromEntries(url.searchParams), { state, iss: origin, result });
    return url.searchParams.get('result');
  };
  const finish = async ({ request, removeId }, result, confirmed) => {
    const removing = !!removeId;
    await app.bringToFront();
    const [res] = await Promise.all([
      response('/auth/passkeys/mobile/finish', app),
      app.evaluate(detail => {
        const { button } = window.enrollment;
        delete window.enrollment;
        button.dispatchEvent(new CustomEvent('uchiyomi:passkey-result', { detail, bubbles: true }));
      }, result),
    ]);
    assert.equal(res.status(), 200);
    assert.equal(JSON.parse(res.request().postData()).request, request);
    assert.deepEqual(await res.json(), removing ? { removed: confirmed } : { added: confirmed });
    await app.waitForSelector(add + ':enabled');
    assert.ok((await app.$eval('#signed-in', el => el.textContent)).includes('@' + two.username));
    const tone = confirmed ? 'success' : result === 'cancelled' ? 'info' : 'error';
    await app.waitForSelector('[data-notice=' + tone + ']');
    if (!confirmed) assert.equal(await app.$('[data-notice=success]'), null);
    if (confirmed) await app.waitForFunction(removing =>
      document.querySelector('#passkeys')?.innerText.includes('Phone key') === !removing, {}, removing);
    await checkReaderKeys(removing ? !confirmed : confirmed, removing);
  };

  // An anonymous sheet cannot sign up, even with Open registration on. A claimed success alone
  // must not tell the reader a key was saved, either.
  try {
    if (!config.allowRegistration) await registration(true);
    const cancelled = await start();
    await openSheet(cancelled);
    await page.waitForSelector(button);
    // A worker update in either window must leave the pending request and callback intact.
    for (const client of [app, page]) {
      await client.evaluate(() => navigator.serviceWorker.dispatchEvent(new Event('controllerchange')));
    }
    assert.equal(await page.$('[data-create-account]'), null);
    await finish(cancelled, await callbackResult(cancelled, 'cancelled'), false);
    await finish(await start(), 'added', false);
  } finally {
    if (!config.allowRegistration) await registration(false);
  }
  console.log('✓ hosted passkey cancellation and unconfirmed completion preserve the app account');

  // The system browser can be signed in to a different account. Switch there, never in the app.
  await page.bringToFront();
  await page.goto(origin + '/profile/?tab=account');
  assert.equal((await submitPasswordForm(page, one.username, password)).status(), 200);
  await account(one);
  const enrolling = await start();
  await openSheet(enrolling);
  await page.waitForSelector('[data-passkey-switch]');
  assert.equal(await page.$(form), null);
  await page.click('[data-passkey-switch]');
  await page.waitForSelector(button);
  await signInWithRecovery(recoveryCodes[2]);
  await checkConfirmation('add', true);
  await cdp.send('WebAuthn.clearCredentials', device); // simulate another authenticator
  await page.$eval(form + ' [name=name]', el => el.select());
  await page.keyboard.type('Phone key');
  await page.type(form + ' [name=password]', password);
  await page.type(form + ' [name=code]', recoveryCodes[3]);
  await click(form + ' button[type=submit]', '/auth/passkeys/register/verify');
  await finish(enrolling, await callbackResult(enrolling, 'added'), true);
  assert.equal(approvals, 1, 'no second sign-in approval');
  assert.equal(await app.evaluate(async () => (await (await fetch('/auth/refresh', { method: 'POST' })).json()).user.id), two.id);
  app.off('request', guardSession);
  await app.reload();
  await app.waitForSelector(add);
  await checkReaderKeys(true);
  await page.bringToFront();
  await page.goto(origin + '/profile/?tab=account');
  await account(two);
  assert.ok((await page.$eval('#passkeys', el => el.textContent)).includes('Phone key'));
  await signOut();
  console.log('✓ hosted enrollment checks both factors, updates the reader list in place and keeps it after reload');

  // The reader is backgrounded while the phone key is used in the browser. Age the reader's
  // 30-second query cache, then let Chromium deliver the real visibilitychange on unlock.
  const cover = await app.browserContext().newPage();
  await signInWithRecovery(recoveryCodes[4]);
  await account(two);
  await signOut();
  const unlock = async outage => {
    await cover.bringToFront();
    await app.waitForFunction(() => document.hidden, { polling: 100 });
    await app.evaluate(() => {
      const now = Date.now;
      Date.now = () => now() + 31_000;
    });
    listFailures = outage;
    await app.bringToFront();
  };
  const [refreshed] = await Promise.all([
    app.waitForFunction(() => {
      const card = document.querySelector('#passkeys');
      if (card?.querySelectorAll('bdi').length !== 2) return 'missing keys';
      if (/Could not|Try again/.test(card.innerText)) return card.innerText;
      return !card.innerText.includes('never used');
    }),
    unlock(1),
  ]);
  assert.equal(await refreshed.jsonValue(), true, 'unlock should refresh silently without hiding the keys');
  assert.equal(listFailures, 0);
  await checkReaderKeys(true, true);

  const retryList = async ({ cached = true, phone = true } = {}) => {
    const retry = '#passkeys ::-p-aria(Try again)';
    await app.waitForSelector(retry);
    if (cached) {
      await checkReaderKeys(phone, true);
      assert.ok(await app.$(add + ':disabled'));
      assert.equal(await app.$(remove + ':enabled'), null);
    } else {
      assert.equal(await app.$('#passkeys bdi, ' + add + ', ' + remove), null);
    }
    listFailures = 0;
    await app.click(retry);
    await app.waitForSelector(add + ':enabled');
    assert.equal(await app.$(remove + ':disabled'), null);
    assert.equal(await app.$(retry), null);
    await checkReaderKeys(phone, true);
  };
  await unlock(Infinity);
  await retryList();
  listFailures = Infinity;
  await app.reload();
  await retryList({ cached: false });
  await cover.close();
  console.log('✓ unlock retries a transient failure silently, persistent refresh and first-load errors recover with Try again');

  // Sign out through Account, then redeem a fresh approval with only the newly enrolled key available.
  await app.bringToFront();
  const [logout] = await Promise.all([
    response('/auth/logout', app), app.waitForNavigation({ waitUntil: 'domcontentloaded' }), app.click('#sign-out button'),
  ]);
  assert.equal(logout.status(), 200);
  assert.equal(await app.evaluate(async () => (await fetch('/auth/refresh', { method: 'POST' })).status), 401);
  await page.bringToFront();
  const next = await openSignIn();
  await signInWithRecovery(recoveryCodes[5]);
  assert.equal(await exchange(await approve(next.state, 1), next.codeVerifier), 204);
  assert.equal(approvals, 2);
  await app.bringToFront();
  await app.goto(accountURL);
  await app.waitForSelector(add);
  assert.ok((await app.$eval('#signed-in', el => el.textContent)).includes('@' + two.username));
  await checkReaderKeys(true, true);
  console.log('✓ a fresh reader sign-in with the new key shows both passkeys and updated last use');

  // Remove uses the same server sheet. A cancellation must keep both keys and the reader session.
  app.on('request', guardSession);
  const openRemoval = async () => {
    const attempt = await start(removePhone);
    await openSheet(attempt);
    await checkConfirmation('remove', true);
    assert.match(await page.$eval(form, el => el.innerText), /Phone key/);
    return attempt;
  };
  const cancelled = await openRemoval();
  await page.type(form + ' [name=password]', password);
  await page.type(form + ' [name=code]', recoveryCodes[5]); // already spent on sign-in
  assert.equal((await click(form + ' button[type=submit]', '/auth/passkeys/remove', 401)).error, 'totp_invalid');
  await page.waitForSelector(form + ' button[type=submit]:enabled');
  await finish(cancelled, await callbackResult(cancelled, 'cancelled'), false);
  // Leave the cancelled sheet before opening a fresh one. Changing only the URL fragment keeps the previous form.
  await page.bringToFront();
  await page.goto(accountURL);
  await account(two);
  const removing = await openRemoval();
  assert.ok(removing.request !== cancelled.request && removing.removeId === cancelled.removeId);
  await page.type(form + ' [name=password]', password);
  await page.type(form + ' [name=code]', recoveryCodes[6]);
  const [removed] = await Promise.all([response('/auth/passkeys/remove'), page.click(form + ' button[type=submit]')]);
  const proof = JSON.parse(removed.request().postData());
  assert.ok(proof.mobileRequest === removing.request && proof.id === removing.removeId);
  assert.equal(removed.status(), 200);
  listFailures = Infinity; // A failed refresh must not bring a confirmed removal back into the list.
  await finish(removing, await callbackResult(removing, 'removed'), true);
  await retryList({ phone: false });
  assert.equal(approvals, 2);
  await page.bringToFront();
  await page.goto(accountURL);
  await account(two);
  assert.deepEqual(await page.$$eval('#passkeys bdi', keys => keys.map(key => key.innerText)), ['Other reader']);
  await signOut();
  assert.equal((await click(button, verify, 401)).error, 'invalid_credentials');
  assert.equal(await app.evaluate(async () => (await (await fetch('/auth/refresh', { method: 'POST' })).json()).user.id), two.id);
  assert.deepEqual(failures, [], 'no browser exceptions, server errors or app login changes');
  console.log('✓ cancelling removal preserves both keys, confirming removes only the selected key and keeps the reader signed in');
} finally {
  await browser?.close();
  proxy.close();
  proxy.closeAllConnections();
  for (const user of accounts) {
    const result = await fetch(base + '/api/admin/users/' + user.id, { method: 'DELETE',
      headers: { authorization: `Bearer ${admin.accessToken}` } });
    assert.ok(result.ok, 'remove fixture account');
  }
}
