import { hash, verify } from '@node-rs/argon2';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { logAudit } from './audit';
import { clientIp, issueRefreshToken, lockedUntil, recordFailedLogin, resetFailedLogins, spendTotpStep } from './auth';
import { q, tx } from './db';
import { placeholderPasswordHash } from './profiles';
import { recoveryCodeForm, sha256, totpStep } from './totp';

export interface FullUser {
  id: string;
  username: string | null;
  display_name: string;
  role: string;
  password_hash: string;
  disabled: boolean;
  locked_until: string | null;
  totp_enabled: boolean;
  totp_secret: string | null;
  password_login: boolean;
}
export const USER_AUTH_COLS =
  'id, username, display_name, role, password_hash, disabled, locked_until, totp_enabled, totp_secret, password_login';

/** Sign-in's per-address limit, on every route that checks a password (v0.77.1 for the three behind a session). */
export const SIGN_IN_LIMIT = { rateLimit: { max: 10, timeWindow: '5 minutes' } };

const LOCKED_NOW = { error: 'locked', message: 'Account locked after too many failed attempts. Try again in 15 minutes.' };

/**
 * Password recovery by an admin or the profile's manager must also take away a lost passkey.
 * Lock the account first, as enrollment and sign-in do. A member changing their own password keeps their keys.
 */
export async function resetMemberPassword(id: string, password: string | null): Promise<void> {
  const next = password === null ? await placeholderPasswordHash() : await hash(password);
  await tx(async (query) => {
    await query(
      `UPDATE users SET password_hash = $2, password_login = $3, password_changed_at = now(),
          failed_logins = 0, locked_until = NULL WHERE id = $1`, [id, next, password !== null],
    );
    if (password === null) {
      await query(`UPDATE users SET totp_enabled = false, totp_secret = NULL, recovery_codes = '{}', totp_last_step = NULL
                    WHERE id = $1`, [id]);
    }
    await query('DELETE FROM passkey_challenges WHERE user_id = $1', [id]);
    await query('DELETE FROM mobile_passkey_requests WHERE user_id = $1', [id]);
    await query('DELETE FROM passkeys WHERE user_id = $1', [id]);
  });
}

export const deviceFields = {
  deviceId: z.string().max(128).optional(),
  deviceName: z.string().max(128).optional(),
  remember: z.boolean().optional(),
};

export interface Refusal {
  status: number;
  body: { error: string; message?: string; until?: string };
  audit?: { event: string; userId: string; username: string | null; detail: object };
}

// Audit after the transaction. Taking another connection while holding an account lock can exhaust the pool.
export async function refuse(req: FastifyRequest, reply: FastifyReply, result: Refusal) {
  if (result.audit) {
    const { event, ...fields } = result.audit;
    await logAudit(event, { ...fields, req });
  }
  return reply.code(result.status).send(result.body);
}

export function lockedRefusal(user: Pick<FullUser, 'locked_until'>): Refusal | null {
  const lock = lockedUntil(user);
  return lock ? { status: 423, body: { error: 'locked', until: lock.toISOString(), message: 'Account locked after too many attempts. Try again later.' } } : null;
}

// Only a signed-in caller may be checked this way. Public password attempts use the separate source/name budget.
export async function checkCurrentPassword(
  req: FastifyRequest, user: Pick<FullUser, 'id' | 'username' | 'password_hash'>, password: string, query = q,
): Promise<Refusal | null> {
  if (await verify(user.password_hash, password).catch(() => false)) return null;
  const locked = await recordFailedLogin(user.id, query);
  return {
    status: locked ? 423 : 401, body: locked ? LOCKED_NOW : { error: 'wrong_password' },
    audit: { event: 'login.fail', userId: user.id, username: user.username,
      detail: { reason: 'bad_password', route: req.url.split('?')[0], locked } },
  };
}

// All three paths (password, passkey, and fresh verification for management) spend the very same codes.
// Clear the failed-login count only after the last required factor succeeds.
export async function checkSecondFactor(user: FullUser, code?: string, query = q): Promise<Refusal | null> {
  if (!user.totp_enabled) return null;
  if (!code) return { status: 401, body: { error: 'totp_required' } };
  const step = user.totp_secret ? totpStep(user.totp_secret, code) : null;
  if (step !== null && await spendTotpStep(user.id, step, query)) return null;
  const recovery = recoveryCodeForm(code);
  if (recovery && (await query(
    'UPDATE users SET recovery_codes = array_remove(recovery_codes, $2) WHERE id = $1 AND $2 = ANY(recovery_codes) RETURNING id',
    [user.id, sha256(recovery)],
  )).length) return null;
  const locked = await recordFailedLogin(user.id, query);
  return {
    status: locked ? 423 : 401,
    body: locked ? LOCKED_NOW : { error: 'totp_invalid', message: 'Incorrect authentication code.' },
    audit: { event: 'login.totp_fail', userId: user.id, username: user.username, detail: { locked } },
  };
}

export async function startSession(
  req: FastifyRequest, user: Pick<FullUser, 'id' | 'username' | 'role'>,
  options: { via: 'password' | 'passkey'; deviceId?: string; deviceName?: string; remember?: boolean }, query = q,
) {
  const { via, deviceId, deviceName, remember } = options;
  await resetFailedLogins(user.id, query);
  const refresh = await issueRefreshToken(user.id, {
    deviceId, deviceName, via,
    ip: clientIp(req), userAgent: req.headers['user-agent'] || null,
  }, query);
  return { refresh, via, id: user.id, username: user.username, role: user.role, remember };
}
export type StartedSession = Awaited<ReturnType<typeof startSession>>;
