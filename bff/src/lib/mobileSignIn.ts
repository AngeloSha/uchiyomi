import { createHash, randomBytes } from 'node:crypto';
import { q, tx } from './db';
import { issueRefreshToken, type LiveSession } from './auth';

const hash = (value: string) => createHash('sha256').update(value).digest('base64url');
// Null predates session provenance. Those browser sessions were opened with credentials.
// ⚠️ An allowlist on purpose: a home profile ('switch', 'local-pick') or another phone ('mobile') must never mint a
// full session. A new SessionVia stays refused until it is added here deliberately.
const canAuthorize = (via: string | null) =>
  via === null || via === 'password' || via === 'oidc' || via === 'setup' || via === 'register';

/**
 * ⚠️ The code reaches the app through the fixed custom scheme com.uchiyomi.reader (web lib/mobileSignIn.ts). Inside
 * ASWebAuthenticationSession only the starting app receives it, but a sign-in link opened elsewhere goes to whichever
 * app claims that scheme. PKCE does not help when the link was made by that other app, so the explicit
 * "Continue as" confirmation, the 90-second lifetime and single use are the guard. Never skip the confirmation step.
 */
export async function authorizeMobileSignIn(session: LiveSession, challenge: string): Promise<string | null> {
  if (!canAuthorize(session.via)) return null;
  const code = randomBytes(32).toString('base64url');
  await q('DELETE FROM mobile_sign_in_grants WHERE expires_at <= now()');
  await q(
    `INSERT INTO mobile_sign_in_grants (code_hash, challenge, user_id, session_id, expires_at)
     VALUES ($1, $2, $3, $4, LEAST(now() + interval '90 seconds', $5::timestamptz))`,
    [hash(code), challenge, session.userId, session.sessionId, session.expiresAt],
  );
  return code;
}

export async function exchangeMobileSignIn(code: string, verifier: string, device: {
  deviceId?: string; deviceName?: string; ip: string | null; userAgent: string | null;
}): Promise<{ token: string; userId: string } | null> {
  return tx(async (query) => {
    const codeHash = hash(code), challenge = hash(verifier);
    const [grant] = await query<{ user_id: string; session_id: string }>(
      `SELECT user_id, session_id FROM mobile_sign_in_grants
       WHERE code_hash = $1 AND challenge = $2 AND expires_at > now()`, [codeHash, challenge],
    );
    if (!grant) return null;
    // A rotating browser holds FOR SHARE on this account. Wait for its commit before
    // looking up the live successor in a fresh statement, and exclude account-wide revocation
    // until the new phone session commits.
    const [account] = await query(
      `SELECT id FROM users WHERE id = $1 AND NOT disabled AND (password_login OR oidc_sub IS NOT NULL)
       FOR NO KEY UPDATE`, [grant.user_id],
    );
    // A wrong verifier leaves the grant usable; only one of two correct exchanges can consume it.
    const spent = await query('DELETE FROM mobile_sign_in_grants WHERE code_hash = $1 AND expires_at > clock_timestamp() RETURNING code_hash', [codeHash]);
    if (!account || !spent.length) return null;
    // A browser refresh may have rotated the cookie in the meantime. Its session ID stays stable.
    const [source] = await query<{ via: string | null }>(
      `SELECT via FROM refresh_tokens WHERE COALESCE(session_id, id) = $1 AND user_id = $2
         AND revoked_at IS NULL AND expires_at > clock_timestamp() FOR SHARE`, [grant.session_id, grant.user_id],
    );
    if (!source || !canAuthorize(source.via)) return null;
    const token = await issueRefreshToken(grant.user_id, { ...device, via: 'mobile' }, query);
    return { token, userId: grant.user_id };
  });
}
