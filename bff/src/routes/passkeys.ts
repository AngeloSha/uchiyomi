import { randomBytes } from 'node:crypto';
import { isIP } from 'node:net';
import { decodeClientDataJSON } from '@simplewebauthn/server/helpers';
import {
  generateAuthenticationOptions, generateRegistrationOptions, verifyAuthenticationResponse, verifyRegistrationResponse,
} from '@simplewebauthn/server';
import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import { z } from 'zod';
import {
  authenticate, browserCredential, liveCredentialSession, REFRESH_COOKIE, requireCredentialSession,
  resetFailedLogins, userIdOf, validateRefreshToken, type LiveSession,
} from '../lib/auth';
import { logAudit } from '../lib/audit';
import { one, q, tx } from '../lib/db';
import {
  checkCurrentPassword, checkSecondFactor, deviceFields, lockedRefusal, refuse, SIGN_IN_LIMIT,
  startSession, USER_AUTH_COLS, type FullUser, type Refusal, type StartedSession,
} from '../lib/signIn';
import { sha256 } from '../lib/totp';

// Never infer the RP from a Host or forwarded header. A reverse proxy can terminate TLS.
export function passkeyOrigin(configured: string): string | null {
  const url = new URL(configured);
  if (url.protocol !== 'https:' || url.username || url.password || url.pathname !== '/' || url.search || url.hash
      || isIP(url.hostname) || url.hostname.includes(':') || url.hostname.endsWith('.')) return null;
  return url.origin;
}

const proof = z.object({ password: z.string().min(1), code: z.string().max(32).optional() });
const mobileRequest = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
const startBody = z.strictObject({ removeId: z.uuid().optional() });
const requestBody = z.object({ request: mobileRequest });
const managementProof = proof.extend({ mobileRequest: mobileRequest.optional() });
const credentialId = z.string().max(1364).regex(/^[A-Za-z0-9_-]+$/);
const credential = z.object({
  id: credentialId, rawId: credentialId, type: z.literal('public-key'),
  clientExtensionResults: z.object({ credProps: z.object({ rk: z.boolean().optional() }).optional() }).default({}),
});
// Even when a browser omits topOrigin we never accept embedded cross-origin ceremonies.
const clientDataJSON = z.string().refine(data => {
  try { return !decodeClientDataJSON(data).crossOrigin; } catch { return false; }
});
const registration = z.object({
  name: z.string().trim().min(1).max(64).regex(/^[^\u0000-\u001f\u007f]+$/),
  response: credential.extend({ response: z.object({
    clientDataJSON, attestationObject: z.string(),
    transports: z.array(z.string().regex(/^[a-z-]{1,32}$/)).max(16).optional(),
  }) }),
});
const assertion = z.object({
  ...deviceFields,
  response: credential.extend({ response: z.object({
    clientDataJSON, authenticatorData: z.string(), signature: z.string(),
    userHandle: z.string().max(86),
  }) }),
});
const codeBody = z.object({ ...deviceFields, code: z.string().trim().min(1).max(32) });
const removal = managementProof.extend({ id: z.uuid() }).strict();
const invalid: Refusal = { status: 401, body: { error: 'invalid_credentials' } };
const invalidKey: Refusal = { status: 400, body: { error: 'invalid_passkey' } };
const ineligible: Refusal = { status: 403, body: { error: 'credential_required' } };
const invalidRequest: Refusal = { status: 400, body: { error: 'invalid_request' } };
const wrongAccount: Refusal = { status: 403, body: { error: 'wrong_account' } };

type Account = FullUser & { passkey_handle: string };
type Purpose = 'login' | 'register' | 'code';
interface Challenge {
  challenge: string;
  user_id: string | null;
  session_id: string | null;
  account_state: string | null;
  mobile_request_hash: string | null;
}
interface PendingLogin {
  user_id: string;
  account_state: string;
}
interface Passkey {
  id: string;
  user_id: string;
  public_key: Buffer;
  counter: number;
  device_type: string;
}

// A password or second-factor change invalidates a pending enrollment or login. Never copy either secret.
const accountState = (user: Account) => sha256(JSON.stringify([user.password_hash, user.totp_enabled, user.totp_secret]));
const handle = (user: Account) => Buffer.from(user.passkey_handle);
const cookie = (purpose: Purpose) => `__Host-uchiyomi-${purpose}`;
const cookieOptions = { secure: true, httpOnly: true, sameSite: 'strict' as const, path: '/' };
const randomToken = () => randomBytes(32).toString('base64url');
const CHALLENGE_SECONDS = 5 * 60;
const SECOND_FACTOR_SECONDS = 3 * 60;

async function saveChallenge(
  query: typeof q, origin: string, purpose: Purpose,
  data: { challenge?: string; user?: Account; sessionId?: string; passkeyId?: string; mobileRequestHash?: string },
) {
  const token = randomToken();
  const maxAge = purpose === 'code' ? SECOND_FACTOR_SECONDS : CHALLENGE_SECONDS;
  await query(
    `INSERT INTO passkey_challenges
       (cookie_hash, origin, purpose, challenge, user_id, session_id, account_state, passkey_id, mobile_request_hash, expires_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, now() + make_interval(secs => $10))`,
    [sha256(token), origin, purpose, data.challenge, data.user?.id, data.sessionId,
      data.user && accountState(data.user), data.passkeyId, data.mobileRequestHash, maxAge],
  );
  return (reply: FastifyReply) => reply.setCookie(cookie(purpose), token, { ...cookieOptions, maxAge });
}

// Consume even on invalid WebAuthn responses. A second request cannot present the same proof.
async function takeChallenge(req: FastifyRequest, reply: FastifyReply, origin: string, purpose: 'login' | 'register') {
  const token = req.cookies[cookie(purpose)];
  if (!token) return null;
  reply.clearCookie(cookie(purpose), cookieOptions);
  return one<Challenge>(
    `DELETE FROM passkey_challenges WHERE cookie_hash = $1 AND origin = $2 AND purpose = $3
       AND expires_at > clock_timestamp()
       RETURNING challenge, user_id, session_id, account_state, mobile_request_hash`, [sha256(token), origin, purpose],
  );
}

// Provider-created accounts inherited password_login=true but start with a random placeholder hash.
// Both timestamps default to the creating transaction's now(). An admin setting a password advances only the latter.
const eligible = "password_login AND NOT disabled AND (auth_kind <> 'oidc' OR password_changed_at > created_at)";

// Lock in the same order as password recovery. Re-read eligibility and the credential inside the transaction
// that issues the session, so neither a disabled account nor a removed key can complete a sign-in.
async function account(query: typeof q, id: string, sessionId?: string) {
  const [user] = await query<Account>(
    `SELECT ${USER_AUTH_COLS}, passkey_handle FROM users WHERE id = $1 AND ${eligible}
        FOR NO KEY UPDATE`, [id],
  );
  if (sessionId && !await liveCredentialSession(query, id, sessionId, browserCredential)) return null;
  return user;
}

async function managementSession(req: FastifyRequest, accepts: (via: string | null) => boolean = browserCredential) {
  const token = req.cookies[REFRESH_COOKIE];
  if (!token || (req.user as { tokenScopes?: string[] }).tokenScopes) return null;
  const session = await validateRefreshToken(token);
  if (!session || session.userId !== userIdOf(req) || !accepts(session.via)) return null;
  return session;
}

const readerCredential = (via: string | null) => via === 'mobile';
type PasskeySummary = { name: string; createdAt: Date; lastUsedAt: Date | null };
type ReaderPasskey = PasskeySummary & { removeId: string };

// Only the signed-in reader can start or finish a request. The browser must sign in independently.
async function withReader(
  req: FastifyRequest, reply: FastifyReply,
  run: (query: typeof q, session: LiveSession) => Promise<
    { eligible: boolean; passkeys: ReaderPasskey[] } | { request: string } | { added: boolean } | { removed: boolean } | Refusal
  >,
) {
  const session = await managementSession(req, readerCredential);
  if (!session) return refuse(req, reply, ineligible);
  const result = await tx(async (query) => {
    const user = await account(query, session.userId);
    if (!user || lockedRefusal(user) || !await liveCredentialSession(query, user.id, session.sessionId, readerCredential)) return ineligible;
    return run(query, session);
  });
  return 'status' in result ? refuse(req, reply, result) : result;
}

async function removalTarget(query: typeof q, userId: string, rpID: string, id: string) {
  const [key] = await query<PasskeySummary & { id: string }>(
    `SELECT id, name, created_at AS "createdAt", last_used_at AS "lastUsedAt"
       FROM passkeys WHERE id = $1 AND user_id = $2 AND rp_id = $3 FOR UPDATE`, [id, userId, rpID],
  );
  return key;
}

// Call after locking the browser account. Keep the request, reader session and any removal target
// locked until commit. Only the preview may accept either kind of request.
async function checkMobileRequest(
  query: typeof q, origin: string, hash: string, userId: string, action: 'preview' | 'add' | { removeId: string },
) {
  const [request] = await query<{ user_id: string; session_id: string; remove_id: string | null }>(
    `SELECT user_id, session_id, remove_id FROM mobile_passkey_requests
       WHERE request_hash = $1 AND origin = $2 AND passkey_id IS NULL AND removed_at IS NULL AND expires_at > clock_timestamp()
       FOR UPDATE`, [hash, origin],
  );
  if (!request) return invalidRequest;
  if (request.user_id !== userId) return wrongAccount;
  if (action !== 'preview' && request.remove_id !== (action === 'add' ? null : action.removeId)) return invalidRequest;
  if (!await liveCredentialSession(query, userId, request.session_id, readerCredential)) return invalidRequest;
  if (!request.remove_id) return { ok: true };
  const remove = await removalTarget(query, userId, new URL(origin).hostname, request.remove_id);
  return remove ? { ok: true, remove } : invalidRequest;
}

async function confirm(
  req: FastifyRequest, user: Account, data: z.infer<typeof managementProof> | z.infer<typeof removal>, query: typeof q,
) {
  const denied = lockedRefusal(user) ?? await checkCurrentPassword(req, user, data.password, query);
  if (denied) return denied;
  // A stale browser tab must not spend a recovery code on a key that is already gone.
  // The browser can revoke keys from a previous hostname. Hosted requests already locked their exact RP and key.
  if ('id' in data && !data.mobileRequest) {
    const [target] = await query('SELECT 1 FROM passkeys WHERE id = $1 AND user_id = $2 FOR UPDATE', [data.id, user.id]);
    if (!target) return { status: 404, body: { error: 'not_found' } };
  }
  const secondFactor = await checkSecondFactor(user, data.code, query);
  if (secondFactor) return secondFactor;
  await resetFailedLogins(user.id, query);
  return null;
}

function allowedOrigin(req: FastifyRequest, origin: string) {
  // A same-origin GET often has no Origin. No ceremony or mutation accepts a missing one.
  const site = req.headers['sec-fetch-site'];
  return (req.headers.origin === origin || (req.method === 'GET' && req.headers.origin === undefined))
    && (site === undefined || site === 'same-origin');
}

async function beginRegistration(query: typeof q, origin: string, user: Account, sessionId: string, mobileRequestHash?: string) {
  const rpID = new URL(origin).hostname;
  const excludeCredentials = await query<{ id: string; transports: string[] }>(
    'SELECT credential_id AS id, transports FROM passkeys WHERE user_id = $1 AND rp_id = $2', [user.id, rpID],
  );
  const options = await generateRegistrationOptions({
    rpName: 'Uchiyomi', rpID, userID: handle(user), userName: user.username || user.display_name,
    userDisplayName: user.display_name, attestationType: 'none', timeout: CHALLENGE_SECONDS * 1000, excludeCredentials,
    authenticatorSelection: { residentKey: 'required', userVerification: 'required' },
  });
  const setCookie = await saveChallenge(query, origin, 'register', { challenge: options.challenge, user, sessionId, mobileRequestHash });
  return { options, setCookie };
}

// Called only from the successful account-creation request. The new password is already proven here.
// A later request with the same refresh cookie must still confirm the password and any second factor.
export async function signupPasskeyOptions(
  req: FastifyRequest, reply: FastifyReply, origin: string, refresh: string, passwordHash: string,
) {
  if (!allowedOrigin(req, origin)) return;
  const session = await validateRefreshToken(refresh);
  if (session?.via !== 'register') return;
  await q('DELETE FROM passkey_challenges WHERE expires_at <= now()');
  const result = await tx(async (query) => {
    const user = await account(query, session.userId, session.sessionId);
    if (!user || user.password_hash !== passwordHash || user.totp_enabled || lockedRefusal(user)) return;
    return beginRegistration(query, origin, user, session.sessionId);
  });
  result?.setCookie(reply);
  return result?.options;
}

interface Options {
  origin: string;
  signedIn: (req: FastifyRequest, reply: FastifyReply, session: StartedSession) => Promise<unknown>;
}

export async function registerPasskeys(app: FastifyInstance, { origin, signedIn }: Options) {
  const rpID = new URL(origin).hostname;
  const expected = { expectedRPID: rpID, expectedOrigin: origin, requireUserVerification: true };
  const guarded = [authenticate, requireCredentialSession];
  const limited = { config: SIGN_IN_LIMIT, bodyLimit: 64 * 1024 };
  const management = { ...limited, preHandler: guarded };

  app.addHook('onRequest', async (req, reply) => {
    reply.header('Cache-Control', 'no-store');
    if (!allowedOrigin(req, origin)) return reply.code(403).send({ error: 'forbidden' });
  });

  app.get('/', { preHandler: guarded }, async (req, reply) => {
    const session = await managementSession(req);
    if (!session || !await one(`SELECT id FROM users WHERE id = $1 AND ${eligible}`, [session.userId])) {
      return refuse(req, reply, ineligible);
    }
    const passkeys = await q(
      `SELECT id, name, created_at AS "createdAt", last_used_at AS "lastUsedAt"
       FROM passkeys WHERE user_id = $1 ORDER BY created_at, id`, [session.userId],
    );
    return { passkeys };
  });

  app.get('/mobile', { preHandler: guarded }, async (req, reply) => withReader(req, reply, async (query, session) => {
    // A record ID selects a browser confirmation. Older readers treat "id" as permission to remove inline.
    const passkeys = await query<ReaderPasskey>(
      `SELECT id AS "removeId", name, created_at AS "createdAt", last_used_at AS "lastUsedAt"
       FROM passkeys WHERE user_id = $1 AND rp_id = $2 ORDER BY created_at, id`, [session.userId, rpID],
    );
    return { eligible: true, passkeys };
  }));

  app.post('/mobile/start', management, async (req, reply) => withReader(req, reply, async (query, session) => {
    const body = startBody.safeParse(req.body);
    if (!body.success) return invalidRequest;
    const { removeId } = body.data;
    if (removeId && !await removalTarget(query, session.userId, rpID, removeId)) return invalidRequest;
    const request = randomToken();
    await query('DELETE FROM mobile_passkey_requests WHERE expires_at <= now()');
    await query(
      `INSERT INTO mobile_passkey_requests (request_hash, origin, user_id, session_id, expires_at, remove_id)
       VALUES ($1, $2, $3, $4, LEAST(now() + interval '10 minutes', $5::timestamptz), $6)`,
      [sha256(request), origin, session.userId, session.sessionId, session.expiresAt, removeId],
    );
    return { request };
  }));

  app.post('/mobile/check', management, async (req, reply) => {
    const body = requestBody.safeParse(req.body);
    if (!body.success) return refuse(req, reply, invalidRequest);
    const session = await managementSession(req);
    if (!session) return refuse(req, reply, ineligible);
    const result = await tx(async (query) => {
      const user = await account(query, session.userId, session.sessionId);
      if (!user) return ineligible;
      return checkMobileRequest(query, origin, sha256(body.data.request), user.id, 'preview');
    });
    return 'status' in result ? refuse(req, reply, result) : result;
  });

  app.post('/mobile/finish', management, async (req, reply) => {
    const body = requestBody.safeParse(req.body);
    if (!body.success) return refuse(req, reply, invalidRequest);
    return withReader(req, reply, async (query, session) => {
      const [result] = await query<{ removal: boolean; added: boolean; removed: boolean }>(
        `DELETE FROM mobile_passkey_requests WHERE request_hash = $1 AND origin = $2
           AND user_id = $3 AND session_id = $4 AND expires_at > clock_timestamp()
           RETURNING remove_id IS NOT NULL AS removal, passkey_id IS NOT NULL AS added, removed_at IS NOT NULL AS removed`,
        [sha256(body.data.request), origin, session.userId, session.sessionId],
      );
      if (!result) return invalidRequest;
      return result.removal ? { removed: result.removed } : { added: result.added };
    });
  });

  app.post('/register/options', management, async (req, reply) => {
    const body = managementProof.safeParse(req.body);
    if (!body.success) {
      if (body.error.issues.some(issue => issue.path[0] === 'mobileRequest')) return refuse(req, reply, invalidRequest);
      return reply.code(400).send({ error: 'bad_request' });
    }
    const session = await managementSession(req);
    if (!session) return refuse(req, reply, ineligible);
    const hash = body.data.mobileRequest && sha256(body.data.mobileRequest);
    await q('DELETE FROM passkey_challenges WHERE expires_at <= now()');
    const result = await tx(async (query) => {
      const user = await account(query, session.userId, session.sessionId);
      if (!user) return ineligible;
      if (hash) {
        const checked = await checkMobileRequest(query, origin, hash, user.id, 'add');
        if ('status' in checked) return checked;
      }
      const denied = await confirm(req, user, body.data, query);
      if (denied) return denied;
      return beginRegistration(query, origin, user, session.sessionId, hash);
    });
    if ('status' in result) return refuse(req, reply, result);
    result.setCookie(reply);
    return result.options;
  });

  app.post('/register/verify', management, async (req, reply) => {
    const session = await managementSession(req);
    if (!session) return refuse(req, reply, ineligible);
    const pending = await takeChallenge(req, reply, origin, 'register');
    const body = registration.safeParse(req.body);
    if (!pending || pending.session_id !== session.sessionId || pending.user_id !== session.userId || !body.success) {
      return refuse(req, reply, invalidKey);
    }
    const { name, response } = body.data;
    const result = await verifyRegistrationResponse({ ...expected, expectedChallenge: pending.challenge, response }).catch(() => null);
    if (!result?.verified || response.clientExtensionResults.credProps?.rk === false
        || result.registrationInfo.credential.id !== response.id) return refuse(req, reply, invalidKey);
    const { credential: key, credentialDeviceType, credentialBackedUp } = result.registrationInfo;
    const denied = await tx(async (query) => {
      const user = await account(query, session.userId, session.sessionId);
      // The challenge is spent. Only a credential_required refusal before takeChallenge can be retried.
      if (!user || pending.account_state !== accountState(user)) return invalidRequest;
      const locked = lockedRefusal(user);
      if (locked) return locked;
      const hash = pending.mobile_request_hash;
      if (hash) {
        const checked = await checkMobileRequest(query, origin, hash, user.id, 'add');
        if ('status' in checked) return checked;
      }
      const [created] = await query<{ id: string }>(
        `INSERT INTO passkeys (user_id, rp_id, name, credential_id, public_key, counter, transports, device_type, backed_up)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT (credential_id) DO NOTHING RETURNING id`,
        [user.id, rpID, name, key.id, Buffer.from(key.publicKey), key.counter, key.transports ?? [], credentialDeviceType, credentialBackedUp],
      );
      if (!created) return { status: 409, body: { error: 'passkey_exists' } };
      if (hash) await query('UPDATE mobile_passkey_requests SET passkey_id = $2 WHERE request_hash = $1', [hash, created.id]);
      return null;
    });
    if (denied) return refuse(req, reply, denied);
    await logAudit('passkey.add', { userId: session.userId, req });
    return { ok: true };
  });

  app.post('/remove', management, async (req, reply) => {
    const body = removal.safeParse(req.body);
    if (!body.success) {
      if (body.error.issues.some(issue => issue.path[0] === 'mobileRequest')) return refuse(req, reply, invalidRequest);
      return reply.code(400).send({ error: 'bad_request' });
    }
    const session = await managementSession(req);
    if (!session) return refuse(req, reply, ineligible);
    const hash = body.data.mobileRequest && sha256(body.data.mobileRequest);
    const denied = await tx(async (query) => {
      const user = await account(query, session.userId, session.sessionId);
      if (!user) return ineligible;
      if (hash) {
        const checked = await checkMobileRequest(query, origin, hash, user.id, { removeId: body.data.id });
        if ('status' in checked) return checked;
      }
      const refused = await confirm(req, user, body.data, query);
      if (refused) return refused;
      await query('DELETE FROM passkeys WHERE id = $1 AND user_id = $2', [body.data.id, user.id]);
      if (hash) await query('UPDATE mobile_passkey_requests SET removed_at = now() WHERE request_hash = $1', [hash]);
      return null;
    });
    if (denied) return refuse(req, reply, denied);
    await logAudit('passkey.remove', { userId: session.userId, req });
    return { ok: true };
  });

  // Conditional UI requests options as soon as a sign-in form appears. Count actual attempts separately.
  app.post('/login/options', { config: { rateLimit: { max: 60, timeWindow: '5 minutes' } } }, async (_req, reply) => {
    await q('DELETE FROM passkey_challenges WHERE expires_at <= now()');
    const options = await generateAuthenticationOptions({ rpID, timeout: CHALLENGE_SECONDS * 1000, userVerification: 'required' });
    const setCookie = await saveChallenge(q, origin, 'login', { challenge: options.challenge });
    setCookie(reply);
    return options;
  });

  app.post('/login/verify', limited, async (req, reply) => {
    const pending = await takeChallenge(req, reply, origin, 'login');
    const body = assertion.safeParse(req.body);
    const fail = async () => {
      await logAudit('login.fail', { detail: { reason: 'invalid_passkey' }, req });
      return refuse(req, reply, invalid);
    };
    if (!pending || !body.success) return fail();
    const { response, ...device } = body.data;
    const key = await one<Passkey>(
      'SELECT id, user_id, public_key, counter, device_type FROM passkeys WHERE credential_id = $1 AND rp_id = $2',
      [response.id, rpID],
    );
    if (!key) return fail();
    const verification = await verifyAuthenticationResponse({
      ...expected, expectedChallenge: pending.challenge, response,
      credential: { id: response.id, publicKey: new Uint8Array(key.public_key), counter: key.counter },
    }).catch(() => null);
    if (!verification?.verified || key.device_type !== verification.authenticationInfo.credentialDeviceType) return fail();
    const { newCounter, credentialBackedUp } = verification.authenticationInfo;
    const result = await tx(async (query) => {
      const user = await account(query, key.user_id);
      if (!user || response.response.userHandle !== handle(user).toString('base64url')) return null;
      const denied = lockedRefusal(user);
      if (denied) return denied;
      // Compare-and-set: another assertion may have advanced the counter or the key may have been removed
      // while the library was verifying. Synced passkeys may legitimately keep returning zero.
      const updated = await query(
        `UPDATE passkeys SET counter = $2, backed_up = $3, last_used_at = now()
          WHERE id = $1 AND counter = $4 RETURNING id`, [key.id, newCounter, credentialBackedUp, key.counter],
      );
      if (!updated.length) return null;
      if (user.totp_enabled) {
        const setCookie = await saveChallenge(query, origin, 'code', { user, passkeyId: key.id });
        return { setCookie };
      }
      return startSession(req, user, { ...device, via: 'passkey' }, query);
    });
    if (!result) return fail();
    if ('setCookie' in result) {
      result.setCookie(reply);
      return reply.code(401).send({ error: 'totp_required' });
    }
    if ('status' in result) return refuse(req, reply, result);
    return signedIn(req, reply, result);
  });

  app.post('/login/code', limited, async (req, reply) => {
    const token = req.cookies[cookie('code')];
    const body = codeBody.safeParse(req.body);
    if (!token || !body.success) return refuse(req, reply, invalid);
    const { code, ...device } = body.data;
    const params = [sha256(token), origin];
    const lookup = `SELECT user_id, account_state FROM passkey_challenges WHERE cookie_hash = $1 AND origin = $2
                    AND purpose = 'code' AND expires_at > clock_timestamp()`;
    const result = await tx(async (query) => {
      const [pending] = await query<PendingLogin>(lookup, params);
      if (!pending) return invalid;
      const user = await account(query, pending.user_id);
      if (!user?.totp_enabled || pending.account_state !== accountState(user)) return invalid;
      // Recheck after waiting on the account lock. Deleting the passkey cascades to this row.
      if (!(await query(lookup + ' FOR UPDATE', params)).length) return invalid;
      const denied = lockedRefusal(user) ?? await checkSecondFactor(user, code, query);
      if (denied?.body.error === 'totp_invalid') return denied; // Retry within the original deadline and lock budget.
      await query('DELETE FROM passkey_challenges WHERE cookie_hash = $1', [params[0]]);
      return denied ?? startSession(req, user, { ...device, via: 'passkey' }, query);
    });
    if (!('status' in result) || result.body.error !== 'totp_invalid') reply.clearCookie(cookie('code'), cookieOptions);
    if ('status' in result) return refuse(req, reply, result);
    return signedIn(req, reply, result);
  });
}
