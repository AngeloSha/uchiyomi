// Real Fastify routes, PostgreSQL and WebAuthn verification. Only the authenticator is simulated.
// Run with TEST_DATABASE_URL set, like mobileSignIn.int.test.ts.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, createHmac, generateKeyPairSync, randomBytes, sign } from 'node:crypto';
import type { LightMyRequestResponse as Response } from 'fastify';
import { cose, isoCBOR } from '@simplewebauthn/server/helpers';
import { generateRecoveryCodes, sha256 } from '../src/lib/totp';

const dsn = process.env.TEST_DATABASE_URL;
const origin = 'https://reader.example.test:9443';
const rpID = 'reader.example.test';
const password = 'local-passkey-test-password';
const random = () => randomBytes(32).toString('base64url');
const digest = (data: string | Buffer) => createHash('sha256').update(data).digest();
if (dsn) {
  process.env.DATABASE_URL = dsn;
  process.env.JWT_SECRET ||= 'test-secret-for-passkeys';
  process.env.PUBLIC_ORIGIN = origin;
  process.env.AUTH_MODE = 'local';
  process.env.LOCAL_NETWORKS = '192.168.1.0/24';
}

// A discoverable ES256 credential with "none" attestation. Use a zero counter by default, as synced
// keys can: replay rejection must come from spending the challenge, even when the counter cannot help.
type Overrides = { origin?: string; rp?: string; crossOrigin?: boolean; uv?: boolean; counter?: number };
function credential(userHandle: string) {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const { x, y } = publicKey.export({ format: 'jwk' });
  const { COSEKEYS, COSEKTY, COSEALG, COSECRV } = cose;
  const key = isoCBOR.encode(new Map<number, number | Buffer>([
    [COSEKEYS.kty, COSEKTY.EC2], [COSEKEYS.alg, COSEALG.ES256], [COSEKEYS.crv, COSECRV.P256],
    [COSEKEYS.x, Buffer.from(x!, 'base64url')], [COSEKEYS.y, Buffer.from(y!, 'base64url')],
  ]));
  const raw = randomBytes(32), id = raw.toString('base64url');
  const common = { type: 'public-key', id, rawId: id, clientExtensionResults: {} };
  function data(create: boolean, challenge: string, o: Overrides) {
    const client = Buffer.from(JSON.stringify({ type: create ? 'webauthn.create' : 'webauthn.get', challenge, crossOrigin: o.crossOrigin, origin: o.origin ?? origin }));
    const flags = 1 | (o.uv === false ? 0 : 4) | (create ? 0x40 : 0); // present, verified, attested credential
    const counter = Buffer.alloc(4);
    counter.writeUInt32BE(o.counter ?? 0);
    const auth = Buffer.concat([digest(o.rp ?? rpID), Buffer.from([flags]), counter]);
    return { client, auth };
  }
  return {
    id, userHandle,
    register(challenge: string, o: Overrides = {}) {
      const { client, auth } = data(true, challenge, o);
      const authData = Buffer.concat([auth, Buffer.alloc(16), Buffer.from([0, raw.length]), raw, key]);
      const attestation = isoCBOR.encode(new Map<string, string | Buffer | Map<never, never>>([
        ['fmt', 'none'], ['attStmt', new Map<never, never>()], ['authData', authData],
      ]));
      return { ...common, response: { clientDataJSON: client.toString('base64url'), transports: ['internal'],
        attestationObject: Buffer.from(attestation).toString('base64url') } };
    },
    assertion(challenge: string, o: Overrides = {}) {
      const { client, auth } = data(false, challenge, o);
      const signature = sign('sha256', Buffer.concat([auth, digest(client)]), privateKey);
      return { ...common, response: { userHandle, clientDataJSON: client.toString('base64url'),
        authenticatorData: auth.toString('base64url'), signature: signature.toString('base64url') } };
    },
  };
}

// RFC 6238's SHA1 test secret.
const secret = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ';
function totp() {
  const step = Buffer.alloc(8);
  step.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 30000)));
  const h = createHmac('sha1', '12345678901234567890').update(step).digest();
  return String((h.readUInt32BE(h[19] & 15) & 0x7fffffff) % 1_000_000).padStart(6, '0');
}

type Session = { bearer?: string; cookies?: Record<string, string> };
const cookies = (r: Response) => Object.fromEntries(r.cookies.filter(c => c.value).map(c => [c.name, c.value]));
function ok(r: Response) {
  assert.equal(r.statusCode, 200, r.body);
  return r.json();
}
function refused(r: Response, error?: string) {
  assert.ok([400, 401, 403, 404, 409, 423].includes(r.statusCode), r.body);
  const body = r.json(), issued = cookies(r);
  if (error) assert.equal(body.error, error, r.body);
  assert.equal(body.accessToken, undefined);
  assert.ok(!issued.yomi_rt && !issued.yomi_img && !issued.yomi_dev);
}

test('passkeys', { skip: !dsn }, async (t) => {
  const { q, one, pool } = await import('../src/lib/db');
  const { issueRefreshToken, validateRefreshToken, revokeRefreshToken, issueApiToken } = await import('../src/lib/auth');
  const { signSessionJwt } = await import('../src/lib/profileTokens');
  const { hash } = await import('@node-rs/argon2');
  const passwordHash = await hash(password);
  await (await import('../src/lib/migrate')).migrate();
  async function mount(withAccountRoutes = false) {
    const app = (await import('fastify')).default();
    await app.register((await import('@fastify/rate-limit')).default, { global: false });
    await app.register((await import('@fastify/cookie')).default);
    await app.register((await import('@fastify/jwt')).default, { secret: process.env.JWT_SECRET! });
    await app.register((await import('../src/routes/auth')).default);
    if (withAccountRoutes) {
      await app.register((await import('../src/routes/admin')).default);
      await app.register((await import('../src/routes/personal')).default);
    }
    await app.ready();
    return app;
  }
  const app = await mount(true);
  const ids: string[] = [];
  const challenges: string[] = [];
  const agent = 'passkeys-test-' + random();
  t.after(async () => {
    await app.close();
    // An unanswered sign-in challenge and a refusal before account lookup have no user_id.
    await q('DELETE FROM passkey_challenges WHERE challenge = ANY($1::text[])', [challenges]);
    await q('DELETE FROM audit_log WHERE user_id = ANY($1::uuid[]) OR user_agent = $2', [ids, agent]);
    await q('DELETE FROM users WHERE id = ANY($1::uuid[])', [ids]);
    await pool.end();
  });
  async function account(role = 'user') {
    const username = 'passkey-' + random().slice(0, 12);
    const [{ id }] = await q<{ id: string }>(
      'INSERT INTO users (username, display_name, password_hash, role) VALUES ($1, $1, $2, $3) RETURNING id',
      [username, passwordHash, role],
    );
    ids.push(id);
    const bearer = app.jwt.sign({ sub: id, role });
    return { id, username, bearer, cookies: { yomi_rt: await issueRefreshToken(id, { via: 'password' }) } };
  }
  let peer = 0;
  const nextAddress = () => '192.168.1.' + (1 + peer++ % 250);
  const post = (path: string, payload: object, session: Session = {}) => app.inject({
    url: '/auth/passkeys/' + path, method: 'POST', remoteAddress: nextAddress(), payload,
    headers: { origin, 'user-agent': agent, ...(session.bearer ? { authorization: 'Bearer ' + session.bearer } : {}) },
    cookies: session.cookies,
  });
  const get = (s: Session, path = '') => app.inject({
    url: '/auth/passkeys' + path, remoteAddress: nextAddress(),
    headers: { authorization: 'Bearer ' + s.bearer }, cookies: s.cookies,
  });
  const list = async (s: Session) => ok(await get(s)).passkeys;
  const refresh = async (s: Session) => {
    const r = await app.inject({ method: 'POST', url: '/auth/refresh', cookies: s.cookies });
    return { bearer: ok(r).accessToken, cookies: { ...s.cookies, ...cookies(r) } };
  };
  const registration = async (s: Session, code?: string, mobileRequest?: string) => {
    const r = await post('register/options', { password, code, mobileRequest }, s);
    const options = ok(r);
    return { options, key: credential(options.user.id), session: { ...s, cookies: { ...s.cookies, ...cookies(r) } } };
  };
  const finishRegistration = ({ options, key, session }: Awaited<ReturnType<typeof registration>>) =>
    post('register/verify', { name: 'Laptop', response: key.register(options.challenge) }, session);
  const enroll = async (s: Session, code?: string) => {
    const pending = await registration(s, code);
    ok(await finishRegistration(pending));
    return pending.key;
  };
  const begin = async () => {
    const r = await post('login/options', {});
    const options = ok(r);
    challenges.push(options.challenge);
    return { challenge: options.challenge, cookies: cookies(r), options, response: r };
  };
  const login = async (key: ReturnType<typeof credential>, o?: Overrides) => {
    const start = await begin();
    return post('login/verify', { response: key.assertion(start.challenge, o) }, start);
  };
  const enable2fa = async (id: string) => {
    const codes = generateRecoveryCodes();
    await q('UPDATE users SET totp_enabled=true, totp_secret=$2, recovery_codes=$3 WHERE id=$1', [id, secret, codes.map(sha256)]);
    return codes;
  };

  await t.test('only the exact configured HTTPS origin, never SSO-only or rescue', async () => {
    const { passkeyOrigin } = await import('../src/routes/passkeys');
    for (const url of ['http://' + rpID, origin + '/reader', origin + '/?a=b', 'https://127.0.0.1', 'https://[::1]']) {
      assert.equal(passkeyOrigin(url), null);
    }
    const config = ok(await app.inject('/auth/config'));
    assert.equal(config.passkeyOrigin, origin);
    assert.equal(config.mobilePasskey, true);
    for (const from of [undefined, 'https://' + rpID, 'https://other.example.test', 'null']) {
      const r = await app.inject({ method: 'POST', url: '/auth/passkeys/login/options', payload: {},
        headers: { host: rpID, ...(from ? { origin: from } : {}) } });
      assert.equal(r.statusCode, 403, r.body);
    }
    const crossSite = await app.inject({ method: 'POST', url: '/auth/passkeys/login/options', payload: {},
      headers: { origin, 'sec-fetch-site': 'cross-site' } });
    assert.equal(crossSite.statusCode, 403);
    const { env } = await import('../src/env');
    try {
      for (const mode of ['http', 'oidc-only', 'rescue']) {
        env.PUBLIC_ORIGIN = mode === 'http' ? 'http://' + rpID : origin;
        process.env.AUTH_MODE = mode === 'http' ? 'local' : 'oidc-only';
        if (mode === 'rescue') process.env.AUTH_RESCUE_ADMIN = 'admin';
        const disabled = await mount();
        try {
          const inactive = ok(await disabled.inject('/auth/config'));
          assert.equal(inactive.passkeyOrigin, undefined, mode);
          assert.equal(inactive.mobilePasskey, undefined, mode);
          for (const path of ['login/options', 'register/options', 'mobile/start']) {
            const r = await disabled.inject({ url: '/auth/passkeys/' + path, method: 'POST', headers: { origin: env.PUBLIC_ORIGIN }, payload: {} });
            assert.equal(r.statusCode, 404, mode + ': ' + r.body);
          }
        } finally { await disabled.close(); }
      }
    } finally {
      env.PUBLIC_ORIGIN = origin;
      process.env.AUTH_MODE = 'local';
      delete process.env.AUTH_RESCUE_ADMIN;
    }
  });

  await t.test('only an opted-in same-origin sign-up offers one enrollment on the new session', async (t) => {
    const before = await one('SELECT allow_registration FROM server_settings WHERE id = 1');
    const setOpen = (open: boolean) => q('UPDATE server_settings SET allow_registration = $1 WHERE id = 1', [open]);
    t.after(async () => { await setOpen(before.allow_registration); });
    const cookie = '__Host-uchiyomi-register';
    const signUp = async (headers: Record<string, string>, offerPasskey?: boolean) => {
      const r = await app.inject({ method: 'POST', url: '/auth/register', remoteAddress: nextAddress(),
        headers: { ...headers, 'user-agent': agent }, payload: { username: 'signup-' + random().slice(0, 12), password, offerPasskey } });
      if (r.statusCode === 200) ids.push(r.json().user.id);
      return r;
    };
    await setOpen(false);
    const closed = await signUp({ origin }, true);
    refused(closed, 'registration_disabled');
    assert.equal(cookies(closed)[cookie], undefined);
    await setOpen(true);
    for (const r of [
      await signUp({ origin }), await signUp({ origin }, false), await signUp({}, true),
      await signUp({ origin: 'https://' + rpID }, true), await signUp({ origin, 'sec-fetch-site': 'cross-site' }, true),
      await signUp({ origin, 'sec-fetch-site': 'same-site' }, true),
    ]) {
      const { user, passkeyOptions } = ok(r);
      assert.equal((await validateRefreshToken(cookies(r).yomi_rt))?.userId, user.id);
      assert.equal(passkeyOptions, undefined);
      assert.equal(cookies(r)[cookie], undefined);
    }
    const r = await signUp({ origin, 'sec-fetch-site': 'same-origin' }, true);
    const { user, accessToken, passkeyOptions: options } = ok(r);
    const session = { bearer: accessToken, cookies: cookies(r) };
    assert.equal(r.headers['cache-control'], 'no-store');
    assert.ok(r.cookies.some(c => c.name === cookie && c.secure && c.httpOnly && c.sameSite?.toLowerCase() === 'strict'));
    assert.equal((await validateRefreshToken(session.cookies.yomi_rt))?.via, 'register');
    assert.equal(options.user.name, user.username);
    assert.deepEqual(await list(session), []);
    const key = credential(options.user.id);
    const verify = (k: typeof key) => post('register/verify', { name: 'Phone', response: k.register(options.challenge) }, session);
    ok(await verify(key));
    assert.equal(ok(await login(key)).user.id, user.id);
    refused(await verify(credential(options.user.id)), 'invalid_passkey');
    refused(await post('register/options', { offerPasskey: true }, session), 'bad_request');
    refused(await post('remove', { id: (await list(session))[0].id, password: 'wrong' }, session), 'wrong_password');

    // Even without Fetch Metadata a matching Origin works, but another session of that user cannot claim the offer.
    const other = await signUp({ origin }, true);
    const { passkeyOptions: offer, user: owner, accessToken: bearer } = ok(other);
    const yomi_rt = await issueRefreshToken(owner.id, { via: 'password' });
    refused(await post('register/verify', { name: 'Stale', response: credential(offer.user.id).register(offer.challenge) },
      { bearer, cookies: { ...cookies(other), yomi_rt } }), 'invalid_passkey');
  });

  await t.test('management requires the matching credential session, password and any second factor', async () => {
    const me = await account(), other = await account();
    const api = await issueApiToken(me.id, 'reader', ['write'], null);
    const local = signSessionJwt(app, { sub: me.id, role: 'user' }, 300, true);
    const switched = { yomi_rt: await issueRefreshToken(me.id, { via: 'switch' }) };
    for (const s of [{ bearer: me.bearer }, { bearer: me.bearer, cookies: other.cookies },
      { bearer: api.token, cookies: me.cookies }, { bearer: local, cookies: switched }, { bearer: me.bearer, cookies: switched }]) {
      refused(await post('register/options', { password }, s), 'credential_required');
      refused(await get(s), 'credential_required');
    }
    refused(await post('register/options', { password: 'wrong' }, me), 'wrong_password');
    const [add, remove, spare] = await enable2fa(me.id);
    refused(await post('register/options', { password }, me), 'totp_required');
    refused(await post('register/options', { password, code: 'invalid' }, me), 'totp_invalid');
    const key = await enroll(me, add);
    const [record] = await list(me);
    assert.equal(record.name, 'Laptop');
    assert.ok(Date.parse(record.createdAt));
    assert.equal(record.lastUsedAt, null);
    assert.deepEqual(await list(other), []);
    const id = record.id;
    refused(await post('remove', { id, password }, other), 'not_found');
    refused(await post('remove', { id, password: 'wrong', code: remove }, me), 'wrong_password');
    refused(await post('remove', { id, password }, me), 'totp_required');
    refused(await post('remove', { id, password, code: add }, me), 'totp_invalid');
    const pending = await login(key);
    refused(pending, 'totp_required');
    ok(await post('remove', { id, password, code: remove }, me));
    assert.deepEqual(await list(me), []);
    refused(await login(key), 'invalid_credentials');
    refused(await post('login/code', { code: spare }, { cookies: cookies(pending) }), 'invalid_credentials');
  });

  await t.test('stale browser removal preserves a recovery code for a key from a previous hostname', async () => {
    const me = await account();
    await enroll(me);
    await enroll(me);
    const [current, previous] = await list(me);
    await q("UPDATE passkeys SET rp_id = 'previous.example.test' WHERE id = $1", [previous.id]);
    const [first, spare] = await enable2fa(me.id);
    ok(await post('remove', { id: current.id, password, code: first }, me));
    // A second tab still has the deleted key. Password checks and account lockouts still apply.
    refused(await post('remove', { id: current.id, password: 'wrong', code: spare }, me), 'wrong_password');
    const stale = await post('remove', { id: current.id, password, code: spare }, me);
    assert.equal(stale.statusCode, 404, stale.body);
    refused(stale, 'not_found');
    assert.equal((await list(me))[0].id, previous.id);
    ok(await post('remove', { id: previous.id, password, code: spare }, me));
    assert.deepEqual(await list(me), []);
  });

  await t.test('an OIDC-created account needs a real local password, a linked account already has one', async () => {
    const admin = await account('admin'), me = await account();
    await q("UPDATE users SET oidc_issuer = 'https://provider.test', oidc_sub = id::text WHERE id = $1", [me.id]);
    assert.deepEqual(await list(me), []);
    await q("UPDATE users SET auth_kind = 'oidc' WHERE id = $1", [me.id]);
    const oidc = { bearer: me.bearer, cookies: { yomi_rt: await issueRefreshToken(me.id, { via: 'oidc' }) } };
    refused(await get(oidc), 'credential_required');
    refused(await post('register/options', { password }, oidc), 'credential_required');
    ok(await app.inject({ method: 'PATCH', url: '/api/admin/users/' + me.id, payload: { password },
      headers: { authorization: 'Bearer ' + admin.bearer }, cookies: admin.cookies }));
    const fresh = { bearer: me.bearer, cookies: { yomi_rt: await issueRefreshToken(me.id, { via: 'oidc' }) } };
    ok(await login(await enroll(fresh)));
  });

  await t.test('the routes that check a password or code have the per-address sign-in limit', async () => {
    const me = await account();
    for (const path of ['register/options', 'remove', 'login/code']) {
      const send = () => app.inject({ url: '/auth/passkeys/' + path, method: 'POST', remoteAddress: '203.0.113.42',
        headers: { origin, authorization: 'Bearer ' + me.bearer }, cookies: me.cookies, payload: {} });
      for (let i = 0; i < 10; i++) refused(await send());
      assert.equal((await send()).statusCode, 429, path);
    }
  });

  await t.test('registration is discoverable and bound to the verified account, session and challenge', async () => {
    const me = await account(), other = await account();
    for (const wrong of [{ origin: 'https://' + rpID }, { rp: 'example.test' }, { crossOrigin: true }, { uv: false }, { resident: false }]) {
      const { options, key, session } = await registration(me);
      const response = key.register(options.challenge, wrong);
      if (wrong.resident === false) response.clientExtensionResults = { credProps: { rk: false } };
      refused(await post('register/verify', { name: 'Bad', response }, session), 'invalid_passkey');
    }
    const { options, key, session } = await registration(me);
    assert.equal(options.rp.id, rpID);
    assert.equal(options.authenticatorSelection.residentKey, 'required');
    assert.equal(options.authenticatorSelection.userVerification, 'required');
    assert.notEqual(Buffer.from(options.user.id, 'base64url').toString(), me.id);
    const payload = { name: 'First', response: key.register(options.challenge) };
    refused(await post('register/verify', payload, me), 'invalid_passkey');
    refused(await post('register/verify', payload, { bearer: other.bearer, cookies: { ...session.cookies, ...other.cookies } }), 'invalid_passkey');
    const sameUser = await registration(me);
    const yomi_rt = await issueRefreshToken(me.id, { via: 'password' });
    refused(await post('register/verify', { name: 'Changed session', response: key.register(sameUser.options.challenge) },
      { bearer: me.bearer, cookies: { ...sameUser.session.cookies, yomi_rt } }), 'invalid_passkey');
    const enrolled = await enroll(me);
    const next = await registration(me);
    assert.equal(next.options.user.id, enrolled.userHandle);
    assert.equal(next.options.excludeCredentials[0].id, enrolled.id);
    ok(await finishRegistration(next));
    // A different credential on the same challenge is a replay, even if the ID itself is unused.
    refused(await post('register/verify', { name: 'Reused', response: key.register(next.options.challenge) }, next.session), 'invalid_passkey');
    const cross = await registration(other);
    assert.notEqual(cross.options.user.id, enrolled.userHandle);
    refused(await post('register/verify', { name: 'Duplicate', response: enrolled.register(cross.options.challenge) }, cross.session), 'passkey_exists');
    assert.equal((await list(me)).length, 2);
    assert.deepEqual(await list(other), []);
  });

  await t.test('an enrollment survives browser refresh but expires and cannot outlive its session', async () => {
    const me = await account();
    const expired = await registration(me);
    await q('UPDATE passkey_challenges SET expires_at=now() WHERE challenge=$1', [expired.options.challenge]);
    refused(await finishRegistration(expired), 'invalid_passkey');
    const rotating = await registration(me);
    const rotated = await refresh(rotating.session);
    ok(await finishRegistration({ ...rotating, session: rotated }));
    const stale = await registration(rotated);
    await revokeRefreshToken(rotated.cookies.yomi_rt);
    refused(await finishRegistration(stale), 'credential_required');
  });

  await t.test('a valid assertion needs the right origin, RP, challenge, browser, handle and user verification', async () => {
    const me = await account(), key = await enroll(me);
    for (const wrong of [{ origin: 'https://' + rpID }, { rp: 'example.test' }, { crossOrigin: true }, { uv: false }]) {
      refused(await login(key, wrong), 'invalid_credentials');
    }
    for (const bad of ['challenge', 'signature', 'handle', 'cookie', 'expired']) {
      const start = await begin();
      const response = key.assertion(bad === 'challenge' ? random() : start.challenge);
      if (bad === 'signature') response.response.signature = random();
      if (bad === 'handle') response.response.userHandle = random();
      if (bad === 'expired') await q("UPDATE passkey_challenges SET expires_at=now() - interval '1 second' WHERE challenge=$1", [start.challenge]);
      refused(await post('login/verify', { response }, bad === 'cookie' ? {} : start), 'invalid_credentials');
      if (bad === 'challenge') {
        // The rejected response must have spent this challenge as well.
        refused(await post('login/verify', { response: key.assertion(start.challenge) }, start), 'invalid_credentials');
      }
    }
    const { options, session } = await registration(me);
    refused(await post('login/verify', { response: key.assertion(options.challenge) }, session), 'invalid_credentials');
    assert.equal((await list(me))[0].lastUsedAt, null);
    ok(await login(key, { counter: 5 }));
    refused(await login(key, { counter: 5 }), 'invalid_credentials');
    ok(await login(key, { counter: 6 }));
  });

  await t.test('one assertion opens one ordinary session, eligible to approve the app', async () => {
    const me = await account(), key = await enroll(me);
    const start = await begin();
    assert.equal(start.options.rpId, rpID);
    assert.equal(start.options.userVerification, 'required');
    assert.deepEqual(start.options.allowCredentials ?? [], []);
    assert.equal(start.response.headers['cache-control'], 'no-store');
    assert.ok(start.response.cookies.some(c => c.value && c.httpOnly && c.secure && c.sameSite?.toLowerCase() === 'strict'));
    const response = key.assertion(start.challenge);
    const verify = () => post('login/verify', { response, deviceId: 'web', remember: true }, start);
    const results = await Promise.all([verify(), verify()]);
    assert.equal(results.filter(r => r.statusCode === 200).length, 1);
    const success = results.find(r => r.statusCode === 200)!;
    refused(results.find(r => r !== success)!, 'invalid_credentials');
    assert.equal(ok(success).user.id, me.id);
    const browser = cookies(success);
    assert.ok(browser.yomi_dev && browser.yomi_img);
    const session = await validateRefreshToken(browser.yomi_rt);
    assert.equal(session?.via, 'passkey');
    assert.equal(session?.deviceId, 'web');
    assert.ok(await one("SELECT 1 FROM audit_log WHERE user_id=$1 AND event='login.ok' AND detail->>'via'='passkey'", [me.id]));
    assert.ok(Date.parse((await list(me))[0].lastUsedAt));
    const codeVerifier = random();
    const approved = await app.inject({
      method: 'POST', url: '/auth/mobile/authorize', cookies: browser,
      headers: { authorization: 'Bearer ' + success.json().accessToken },
      payload: { state: random(), codeChallenge: digest(codeVerifier).toString('base64url') },
    });
    const { code } = ok(approved);
    const phone = await app.inject({ method: 'POST', url: '/auth/mobile/exchange', payload: { code, codeVerifier } });
    assert.equal(phone.statusCode, 204, phone.body);
    const mobile = await validateRefreshToken(cookies(phone).yomi_rt);
    assert.equal(mobile?.via, 'mobile');
    assert.equal(mobile?.userId, me.id);
  });

  await t.test('passkey management from a signed-in reader', async (t) => {
    const reader = async (user: Awaited<ReturnType<typeof account>>) => ({
      bearer: user.bearer, cookies: { yomi_rt: await issueRefreshToken(user.id, { via: 'mobile' }) },
    });
    const eligibility = (s: Session) => get(s, '/mobile');
    const start = async (phone: Session, removeId?: string): Promise<string> =>
      ok(await post('mobile/start', removeId ? { removeId } : {}, phone)).request;

    await t.test('reader and browser credentials are independent, with no transfer of access', async () => {
      const me = await account(), other = await account(), phone = await reader(me);
      const api = await issueApiToken(me.id, 'reader', ['write'], null);
      const local = signSessionJwt(app, { sub: me.id, role: 'user' }, 300, true);
      for (const s of [me, { bearer: me.bearer }, { bearer: other.bearer, cookies: phone.cookies },
        { bearer: api.token, cookies: phone.cookies }, { bearer: local, cookies: phone.cookies },
        { bearer: me.bearer, cookies: { yomi_rt: await issueRefreshToken(me.id, { via: 'local-pick' }) } }]) {
        const r = await eligibility(s);
        assert.equal(r.statusCode, 403, r.body);
        refused(r, 'credential_required');
        refused(await post('mobile/start', {}, s), 'credential_required');
      }
      const foreign = await app.inject({ method: 'POST', url: '/auth/passkeys/mobile/start', payload: {},
        headers: { origin: 'https://other.example.test', authorization: 'Bearer ' + phone.bearer }, cookies: phone.cookies });
      refused(foreign, 'forbidden');
      assert.deepEqual(ok(await eligibility(phone)), { eligible: true, passkeys: [] });
      const started = await post('mobile/start', {}, phone);
      const { request } = ok(started);
      assert.match(request, /^[A-Za-z0-9_-]{43}$/);
      assert.deepEqual(started.json(), { request });
      assert.deepEqual(cookies(started), {});
      assert.equal(started.headers['cache-control'], 'no-store');
      const row = await one('SELECT * FROM mobile_passkey_requests WHERE user_id=$1', [me.id]);
      assert.equal(row.request_hash, sha256(request));
      assert.ok(!JSON.stringify(row).includes(request));
      refused(await post('mobile/check', { request }), 'unauthorized');
      for (const s of [phone, { bearer: me.bearer, cookies: other.cookies }, { bearer: api.token, cookies: me.cookies }]) {
        refused(await post('mobile/check', { request }, s), 'credential_required');
        refused(await post('register/options', { password, mobileRequest: request }, s), 'credential_required');
      }
      refused(await post('register/options', { password }, phone), 'credential_required');
      refused(await post('mobile/finish', { request }, me), 'credential_required');
      refused(await post('mobile/finish', { request }, await reader(me)), 'invalid_request');
      refused(await post('mobile/finish', { request }, await reader(other)), 'invalid_request');
      const mismatch = await post('mobile/check', { request }, other);
      assert.equal(mismatch.statusCode, 403);
      refused(mismatch, 'wrong_account');
      refused(await post('register/options', { password: 'bad', mobileRequest: request }, other), 'wrong_account');
      assert.equal((await one('SELECT failed_logins FROM users WHERE id=$1', [other.id])).failed_logins, 0);
      const checked = await post('mobile/check', { request }, me);
      assert.deepEqual(ok(checked), { ok: true });
      assert.deepEqual(cookies(checked), {});
      // An unrelated enrollment on the same account cannot complete the request.
      await enroll(me);
      assert.deepEqual(ok(await post('mobile/finish', { request }, phone)), { added: false });
      await q("UPDATE users SET auth_kind='oidc' WHERE id=$1", [me.id]);
      refused(await eligibility(phone), 'credential_required');
      refused(await post('mobile/start', {}, phone), 'credential_required');
    });

    await t.test('the reader can select only its own keys on this server and cannot remove them directly', async () => {
      const me = await account(), other = await account(), phone = await reader(me);
      await enroll(other);
      const key = await enroll(me);
      ok(await login(key));
      const [record] = await list(me);
      assert.ok(Date.parse(record.lastUsedAt));
      await enroll(me);
      const old = await one("UPDATE passkeys SET rp_id = 'previous.example.test' WHERE user_id = $1 AND id <> $2 RETURNING id", [me.id, record.id]);
      const response = await eligibility(phone);
      assert.equal(response.headers['cache-control'], 'no-store');
      assert.deepEqual(ok(response), {
        eligible: true, passkeys: [{ removeId: record.id, name: 'Laptop', createdAt: record.createdAt, lastUsedAt: record.lastUsedAt }],
      });
      for (const payload of [{ id: record.id }, { removeId: null }, { removeId: key.id }, { removeId: old.id },
        { removeId: (await list(other))[0].id }, { removeId: record.id, action: 'add' }]) {
        refused(await post('mobile/start', payload, phone), 'invalid_request');
      }
      assert.equal(await one('SELECT 1 FROM mobile_passkey_requests WHERE user_id=$1', [me.id]), null);
      refused(await get(phone), 'credential_required');
      refused(await post('remove', { password, id: record.id }, phone), 'credential_required');
      // Removing the selected key in another tab cannot complete the reader's request.
      const request = await start(phone, record.id);
      ok(await post('remove', { password, id: record.id }, me));
      refused(await post('mobile/check', { request }, me), 'invalid_request');
      refused(await post('remove', { id: record.id, password, mobileRequest: request }, me), 'invalid_request');
      assert.deepEqual(ok(await post('mobile/finish', { request }, phone)), { removed: false });
      assert.deepEqual(ok(await eligibility(phone)), { eligible: true, passkeys: [] });
      await revokeRefreshToken(phone.cookies.yomi_rt);
      refused(await eligibility(phone), 'credential_required');
    });

    await t.test('fresh password and factor required, one enrollment and one result across refresh rotation', async () => {
      const me = await account(), phone = await reader(me);
      const [code, spare] = await enable2fa(me.id);
      const request = await start(phone);
      for (const bad of ['', 'bad', random()]) {
        refused(await post('mobile/check', { request: bad }, me), 'invalid_request');
        refused(await post('register/options', { password, code, mobileRequest: bad }, me), 'invalid_request');
      }
      refused(await post('register/options', { password: 'bad', code, mobileRequest: request }, me), 'wrong_password');
      refused(await post('register/options', { password, mobileRequest: request }, me), 'totp_required');
      const pending = [await registration(me, code, request), await registration(me, spare, request)];
      const rotated = await refresh(phone);
      const results = await Promise.all(pending.map(finishRegistration));
      assert.deepEqual(results.map(r => r.statusCode).sort(), [200, 400]);
      refused(results.find(r => r.statusCode === 400)!, 'invalid_request');
      refused(await post('mobile/check', { request }, me), 'invalid_request');
      const finish = await post('mobile/finish', { request }, rotated);
      assert.deepEqual(ok(finish), { added: true });
      assert.deepEqual(cookies(finish), {});
      const [saved] = await list(me);
      assert.deepEqual(ok(await eligibility(rotated)), {
        eligible: true, passkeys: [{ removeId: saved.id, name: 'Laptop', createdAt: saved.createdAt, lastUsedAt: null }],
      });
      refused(await post('mobile/finish', { request }, rotated), 'invalid_request');
      refused(await login(pending[results.findIndex(r => r.statusCode === 200)].key), 'totp_required');
    });

    await t.test('a removal is bound to one key, one reader and a matching browser proof', async () => {
      const me = await account(), other = await account(), phone = await reader(me);
      const key = await enroll(me);
      const [target] = await list(me);
      await enroll(me); // The same name on both keys must never make the target ambiguous.
      const sibling = (await list(me)).find((key: { id: string }) => key.id !== target.id);
      const [code, spare] = await enable2fa(me.id);
      const request = await start(phone, target.id);
      const payload = { id: target.id, password, code, mobileRequest: request };
      const preview = await post('mobile/check', { request }, me);
      assert.deepEqual(ok(preview), { ok: true, remove: target });
      assert.equal(preview.headers['cache-control'], 'no-store');
      refused(await post('mobile/check', { request }, other), 'wrong_account');
      refused(await post('remove', payload, other), 'wrong_account');
      refused(await post('remove', payload, phone), 'credential_required');
      refused(await post('mobile/finish', { request }, await reader(me)), 'invalid_request');
      refused(await post('register/options', { password, code, mobileRequest: request }, me), 'invalid_request');
      refused(await post('remove', { ...payload, id: sibling.id }, me), 'invalid_request');
      for (const mobileRequest of ['', 'bad', random(), await start(phone)]) {
        refused(await post('remove', { ...payload, mobileRequest }, me), 'invalid_request');
      }
      refused(await post('remove', { ...payload, password: 'wrong' }, me), 'wrong_password');
      refused(await post('remove', { ...payload, code: undefined }, me), 'totp_required');
      refused(await post('remove', { ...payload, code: 'invalid' }, me), 'totp_invalid');
      assert.equal((await list(me)).length, 2);
      const rotated = await refresh(phone);
      const results = await Promise.all([code, spare].map(code => post('remove', { ...payload, code }, me)));
      assert.deepEqual(results.map(r => r.statusCode).sort(), [200, 400]);
      refused(results.find(r => r.statusCode === 400)!, 'invalid_request');
      refused(await post('mobile/check', { request }, me), 'invalid_request');
      assert.deepEqual((await list(me)).map((k: { id: string }) => k.id), [sibling.id]);
      assert.equal((await q("SELECT 1 FROM audit_log WHERE user_id=$1 AND event='passkey.remove'", [me.id])).length, 1);
      const finish = await post('mobile/finish', { request }, rotated);
      assert.deepEqual(ok(finish), { removed: true });
      assert.deepEqual(cookies(finish), {});
      refused(await post('mobile/finish', { request }, rotated), 'invalid_request');
      refused(await login(key), 'invalid_credentials');
    });

    await t.test('cancellation, expiry, origin changes and revocation invalidate pending additions and removals', async () => {
      const me = await account();
      await enroll(me);
      const [{ id }] = await list(me);
      const [code, ...enrollmentCodes] = await enable2fa(me.id);
      for (const change of ['cancel', 'expire', 'origin', 'revoke']) {
        const phone = await reader(me), add = await start(phone), remove = await start(phone, id);
        const pending = await registration(me, enrollmentCodes.pop(), add);
        if (change === 'revoke') await revokeRefreshToken(phone.cookies.yomi_rt);
        for (const request of [add, remove]) {
          if (change === 'cancel') {
            const cancelled = ok(await post('mobile/finish', { request }, phone));
            assert.deepEqual(cancelled, request === add ? { added: false } : { removed: false });
          }
          if (change === 'expire') await q('UPDATE mobile_passkey_requests SET expires_at=now() WHERE request_hash=$1', [sha256(request)]);
          if (change === 'origin') await q('UPDATE mobile_passkey_requests SET origin=$2 WHERE request_hash=$1', [sha256(request), 'https://' + rpID]);
          refused(await post('mobile/check', { request }, me), 'invalid_request');
        }
        refused(await post('register/options', { password, code, mobileRequest: add }, me), 'invalid_request');
        refused(await finishRegistration(pending), 'invalid_request');
        refused(await post('remove', { id, password, code, mobileRequest: remove }, me), 'invalid_request');
        for (const request of [add, remove]) {
          refused(await post('mobile/finish', { request }, phone), change === 'revoke' ? 'credential_required' : 'invalid_request');
        }
      }
      // No invalid request spent this code or changed the list.
      ok(await post('remove', { id, password, code }, me));
      assert.deepEqual(await list(me), []);
    });
  });

  await t.test('password and passkey share one-time codes and pending sign-in is spent once', async () => {
    const me = await account(), key = await enroll(me);
    const [recovery, spare] = await enable2fa(me.id);
    const first = await login(key);
    refused(first, 'totp_required');
    assert.ok(first.cookies.some(c => c.value && c.httpOnly && c.secure));
    assert.equal(await one("SELECT 1 FROM refresh_tokens WHERE user_id=$1 AND via='passkey'", [me.id]), null);
    const finish = (r: Response, code: string) => post('login/code', { code }, { cookies: cookies(r) });
    const code = totp();
    refused(await post('login/code', { code }), 'invalid_credentials');
    refused(await finish(first, 'invalid'), 'totp_invalid');
    assert.equal(ok(await finish(first, code)).user.id, me.id);
    refused(await finish(first, recovery), 'invalid_credentials');
    const again = await login(key);
    refused(again, 'totp_required');
    refused(await finish(again, code), 'totp_invalid');
    // Even two distinct recovery codes racing each other must yield only one session.
    const results = await Promise.all([finish(again, recovery), finish(again, spare)]);
    assert.deepEqual(results.map(r => r.statusCode).sort(), [200, 401]);
    const used = results[0].statusCode === 200 ? recovery : spare;
    const fallback = await app.inject({ method: 'POST', url: '/auth/login', payload: { username: me.username, password, code: used } });
    refused(fallback, 'totp_invalid');
    const expired = await login(key);
    refused(expired, 'totp_required');
    await q("UPDATE passkey_challenges SET expires_at=now() WHERE user_id=$1 AND purpose='code'", [me.id]);
    refused(await finish(expired, totp()), 'invalid_credentials');
  });

  await t.test('failed codes count toward the same account lock even when the password is correct', async () => {
    const me = await account(), key = await enroll(me);
    await enable2fa(me.id);
    const pending = await login(key);
    refused(pending, 'totp_required');
    for (let i = 0; i < 4; i++) {
      refused(await post('register/options', { password, code: 'invalid' }, me), 'totp_invalid');
    }
    refused(await post('login/code', { code: 'invalid' }, { cookies: cookies(pending) }), 'locked');
    refused(await login(key), 'locked');
    refused(await post('register/options', { password, code: totp() }, me), 'locked');
  });

  await t.test('eligibility is checked again on sign-in and before completing the second step', async () => {
    for (const change of ['disabled=true', 'password_login=false', "locked_until=now() + interval '1 minute'"]) {
      const me = await account(), key = await enroll(me);
      const [code] = await enable2fa(me.id);
      const pending = await login(key);
      refused(pending, 'totp_required');
      await q('UPDATE users SET ' + change + ' WHERE id=$1', [me.id]);
      const reason = change.startsWith('locked_until') ? 'locked' : 'invalid_credentials';
      refused(await post('login/code', { code }, { cookies: cookies(pending) }), reason);
      refused(await login(key), reason);
      refused(await post('register/options', { password, code }, me));
    }
  });

  await t.test('changing your own password keeps existing passkeys but cancels incomplete enrollment', async () => {
    const me = await account(), key = await enroll(me);
    const next = await registration(me);
    ok(await app.inject({ method: 'POST', url: '/auth/password', payload: { current: password, next: password + '-new' },
      headers: { authorization: 'Bearer ' + me.bearer }, cookies: me.cookies }));
    refused(await finishRegistration(next), 'credential_required');
    ok(await login(key));
  });

  await t.test('administrative password recovery invalidates old keys and incomplete registration', async () => {
    const admin = await account('admin');
    for (const path of ['admin/users', 'profiles', 'removePassword']) {
      const me = await account(), key = await enroll(me);
      const next = await registration(me);
      if (path === 'profiles') await q('UPDATE users SET managed_by=$2 WHERE id=$1', [me.id, admin.id]);
      const remove = path === 'removePassword';
      const url = '/api/' + (remove ? 'admin/users' : path) + '/' + me.id;
      const payload = remove ? { localOpen: true, removePassword: true } : { password: password + '-new' };
      ok(await app.inject({ method: 'PATCH', url, payload,
        headers: { authorization: 'Bearer ' + admin.bearer }, cookies: admin.cookies }));
      refused(await finishRegistration(next), 'credential_required');
      refused(await login(key), 'invalid_credentials');
      assert.equal(await one('SELECT 1 FROM passkeys WHERE user_id=$1', [me.id]), null);
    }
  });
});
