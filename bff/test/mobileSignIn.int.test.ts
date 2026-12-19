import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';

const dsn = process.env.TEST_DATABASE_URL;
if (dsn) {
  process.env.DATABASE_URL = dsn;
  process.env.JWT_SECRET ||= 'test-mobile-sign-in-secret';
}
const opaque = () => randomBytes(32).toString('base64url');
const s256 = (value: string) => createHash('sha256').update(value).digest('base64url');

test('mobile sign-in uses the approved account and proof of possession', { skip: !dsn }, async (t) => {
  const { q, one, pool } = await import('../src/lib/db');
  const { issueRefreshToken, validateRefreshToken, revokeRefreshToken, revokeAllSessions } = await import('../src/lib/auth');
  await (await import('../src/lib/migrate')).migrate();
  const app = (await import('fastify')).default();
  await app.register((await import('@fastify/cookie')).default);
  await app.register((await import('@fastify/jwt')).default, { secret: process.env.JWT_SECRET! });
  await app.register((await import('../src/routes/auth')).default);
  await app.ready();

  const ids: string[] = [];
  const account = async () => {
    const row = await one<{ id: string }>(
      'INSERT INTO users (username,display_name,password_hash) VALUES ($1,$1,$2) RETURNING id',
      [`mobile-test-${opaque().slice(0,12)}`, 'test-only'],
    );
    ids.push(row!.id);
    return row!.id;
  };
  const user = await account(), otherUser = await account();
  const jwt = app.jwt.sign({ sub: user, role: 'user' });
  let peer = 1;
  const authorize = (refresh: string, verifier: string, state = opaque(), bearer = jwt) => app.inject({
    method: 'POST', url: '/auth/mobile/authorize', remoteAddress: `198.51.100.${peer++}`,
    cookies: { yomi_rt: refresh }, headers: { authorization: `Bearer ${bearer}` },
    payload: { state, codeChallenge: s256(verifier) },
  });
  const exchange = (code: string, codeVerifier: string) => app.inject({
    method: 'POST', url: '/auth/mobile/exchange', remoteAddress: `198.51.100.${peer++}`,
    payload: { code, codeVerifier, deviceId: 'reader-id', deviceName: 'Reader' },
  });
  try {
    // Reintroduce by keying the exchange's source lookup on the refresh token id instead of COALESCE(session_id, id),
    // or by deleting the grant before checking the challenge: the rotation or the wrong-verifier step fails here.
    await t.test('a code follows browser rotation, redeems once and yields its own cookies', async () => {
      assert.equal((await app.inject('/auth/config')).json().mobileSignIn, true);
      const refresh = await issueRefreshToken(user, { via: 'oidc' });
      const verifier = opaque(), state = opaque();
      const accepted = await authorize(refresh, verifier, state);
      assert.equal(accepted.statusCode, 200);
      assert.equal(accepted.headers['cache-control'], 'no-store');
      const { code } = accepted.json();
      assert.equal(accepted.json().state, state);
      const rotated = await app.inject({ method: 'POST', url: '/auth/refresh', cookies: { yomi_rt: refresh } });
      const browserToken = rotated.cookies.find(c => c.name === 'yomi_rt')!.value;
      assert.equal((await exchange(code, opaque())).statusCode, 400);
      const results = await Promise.all([exchange(code, verifier), exchange(code, verifier)]);
      assert.deepEqual(results.map(r => r.statusCode).sort(), [204, 400]);
      const success = results.find(r => r.statusCode === 204)!;
      assert.equal(success.body, '');
      assert.equal(success.headers['cache-control'], 'no-store');
      const cookie = success.cookies.find(c => c.name === 'yomi_rt')!;
      assert.ok(cookie.httpOnly && success.cookies.find(c => c.name === 'yomi_img')?.httpOnly);
      assert.ok(!success.cookies.some(c => c.name === 'yomi_dev'));
      const session = await validateRefreshToken(cookie.value);
      assert.equal(session?.via, 'mobile');
      assert.equal(session?.userId, user);
      assert.equal(session?.deviceId, 'reader-id');
      assert.equal(session?.deviceName, 'Reader');
      // The two devices can be signed out separately.
      await revokeRefreshToken(browserToken);
      const refreshed = await app.inject({ method: 'POST', url: '/auth/refresh', cookies: { yomi_rt: cookie.value } });
      assert.equal(refreshed.statusCode, 200);
      assert.equal(refreshed.json().user.id, user);
    });

    // ⚠️ The security boundary. Reintroduce by dropping the userIdOf(req) comparison in /auth/mobile/authorize, or by
    // adding 'switch', 'local-pick' or 'mobile' to canAuthorize in lib/mobileSignIn.ts: a home profile or another phone
    // could then mint a full session, and this test fails.
    await t.test('authorization requires the same account and a credential-bearing browser session', async () => {
      const foreign = await issueRefreshToken(otherUser, { via: 'password' });
      assert.equal((await authorize(foreign, opaque())).statusCode, 401);
      assert.equal((await authorize('', opaque())).statusCode, 401);
      for (const via of ['switch', 'local-pick', 'mobile'] as const) {
        const refresh = await issueRefreshToken(user, { via });
        assert.equal((await authorize(refresh, opaque())).statusCode, 403);
      }
      const refresh = await issueRefreshToken(user, { via: 'password' });
      assert.equal((await authorize(refresh, opaque(), 'short')).statusCode, 400);
      assert.equal((await authorize(refresh, opaque(), opaque(), 'invalid')).statusCode, 401);
      const crossSite = await app.inject({
        method: 'POST', url: '/auth/mobile/authorize', headers: { authorization: `Bearer ${jwt}`, 'sec-fetch-site': 'cross-site' },
        cookies: { yomi_rt: refresh }, payload: { state: opaque(), codeChallenge: s256(opaque()) },
      });
      assert.equal(crossSite.statusCode, 403);
    });

    // Reintroduce by removing the FOR NO KEY UPDATE account lock in exchangeMobileSignIn (or the FOR SHARE OF u in
    // supersede): the exchange can read the old, just-revoked token and answer invalid_grant.
    await t.test('an ordinary browser refresh and a simultaneous phone exchange both complete', async () => {
      const refresh = await issueRefreshToken(user, { via: 'password' });
      const verifier = opaque();
      const { code } = (await authorize(refresh, verifier)).json();
      const [browser, phone] = await Promise.all([
        app.inject({ method: 'POST', url: '/auth/refresh', cookies: { yomi_rt: refresh } }),
        exchange(code, verifier),
      ]);
      assert.equal(browser.statusCode, 200);
      assert.equal(phone.statusCode, 204);
      for (const response of [browser, phone]) {
        const token = response.cookies.find(cookie => cookie.name === 'yomi_rt')!.value;
        assert.equal((await validateRefreshToken(token))?.userId, user);
      }
    });

    // Reintroduce by running revokeAllSessions' UPDATE without first locking the user row: a phone session committed
    // just after the UPDATE's snapshot survives "sign out everywhere".
    await t.test('a concurrent sign-out everywhere leaves no independent mobile session', async () => {
      const refresh = await issueRefreshToken(user, { via: 'password' });
      const verifier = opaque();
      const { code } = (await authorize(refresh, verifier)).json();
      const [result] = await Promise.all([exchange(code, verifier), revokeAllSessions(user)]);
      assert.ok([204, 400].includes(result.statusCode));
      const live = await q('SELECT id FROM refresh_tokens WHERE user_id = $1 AND revoked_at IS NULL', [user]);
      assert.deepEqual(live, []);
    });

    // Reintroduce by dropping `expires_at > now()`, the live-source-session lookup, or the NOT disabled / credential
    // checks from exchangeMobileSignIn: a stale or disabled account gets a fresh session.
    await t.test('expired grants and revoked or disabled accounts cannot start a session', async () => {
      for (const failure of ['expired', 'revoked', 'no-credential', 'disabled']) {
        const refresh = await issueRefreshToken(user, { via: 'password' });
        const verifier = opaque();
        const auth = await authorize(refresh, verifier);
        assert.equal(auth.statusCode, 200);
        const { code } = auth.json();
        if (failure === 'expired') await q("UPDATE mobile_sign_in_grants SET expires_at = now() - interval '1 second' WHERE code_hash = $1", [s256(code)]);
        if (failure === 'revoked') await revokeRefreshToken(refresh);
        if (failure === 'no-credential') await q('UPDATE users SET password_login=false WHERE id=$1', [user]);
        if (failure === 'disabled') await q('UPDATE users SET disabled=true WHERE id=$1', [user]);
        const refused = await exchange(code, verifier);
        assert.equal(refused.statusCode, 400);
        assert.equal(refused.cookies.length, 0);
        if (failure === 'no-credential') await q('UPDATE users SET password_login=true WHERE id=$1', [user]);
      }
    });
  } finally {
    await app.close();
    await q('DELETE FROM audit_log WHERE user_id = ANY($1::uuid[])', [ids]);
    await q('DELETE FROM users WHERE id = ANY($1::uuid[])', [ids]);
    await pool.end();
  }
});
