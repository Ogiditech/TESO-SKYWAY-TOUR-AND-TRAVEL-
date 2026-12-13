// OWNED BY AGENT 8 (Security) — users, sessions/tickets, TOTP checks, lockout, audit, RBAC helpers.
// All functions take the shared ctx (ctx.db, ctx.now, ctx.logger). DB writes are tiny single statements.
import { newId } from '../core/ids.js';
import { AppError, Codes } from '../core/errors.js';
import { encrypt, decrypt, hashPassword, hashPasswordSync, randomToken, sha256 } from './crypto.js';
import { generateSecret, verifyTotp, otpauthUri } from './totp.js';
import { redact } from './redact.js';
import { demoAccounts, shouldSeedDemoUsers } from './demo.js';

export const ROLES = Object.freeze(['traveller', 'consultant', 'ops', 'finance', 'admin']);
export const STAFF_ROLES = Object.freeze(['consultant', 'ops', 'finance', 'admin']);
const PII_ROLES = new Set(['consultant', 'ops', 'admin']);

const envNum = (n, d) => { const v = Number(process.env[n]); return Number.isFinite(v) && v > 0 ? v : d; };
export const SETTINGS = {
  get sessionTtlMs() { return envNum('SEC_SESSION_TTL_MS', 12 * 60 * 60_000); },
  get ticketTtlMs() { return envNum('SEC_TICKET_TTL_MS', 5 * 60_000); },
  get enrolTtlMs() { return envNum('SEC_ENROL_TTL_MS', 15 * 60_000); },
  get lockoutAttempts() { return envNum('SEC_LOCKOUT_ATTEMPTS', 5); },
  get lockoutMs() { return envNum('SEC_LOCKOUT_MS', 15 * 60_000); },
  get ticketMaxAttempts() { return 5; },
  issuer: 'Teso Skyway',
};

const now = (ctx) => (typeof ctx?.now === 'function' ? ctx.now() : Date.now());

// ---- errors (generic messages, no PII) -------------------------------------------------------------
export const errInvalidCredentials = () => new AppError('INVALID_CREDENTIALS', 'Invalid e-mail or password', 401);
export const errInvalidCode = () => new AppError('INVALID_CODE', 'Invalid or expired code', 401);
export const errInvalidTicket = () => new AppError('INVALID_TICKET', 'Login step expired. Please sign in again.', 401);
export const errLocked = (retryAfterS) => new AppError('ACCOUNT_LOCKED', 'Too many failed attempts. Try again later.', 423, { retryAfterSeconds: retryAfterS });
export const errUnauth = () => new AppError(Codes.UNAUTHENTICATED, 'Login required', 401);
export const errForbidden = () => new AppError(Codes.FORBIDDEN, 'Not allowed', 403);

// ---- validation ----------------------------------------------------------------------------------
export function normEmail(email) {
  const e = String(email ?? '').trim().toLowerCase();
  if (e.length < 3 || e.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e)) {
    throw new AppError(Codes.VALIDATION, 'A valid e-mail address is required', 400, { field: 'email' });
  }
  return e;
}
export function validatePassword(pw, field = 'password') {
  const s = typeof pw === 'string' ? pw : '';
  if (s.length < 8 || s.length > 200 || !/[A-Za-z]/.test(s) || !/\d/.test(s)) {
    throw new AppError(Codes.VALIDATION, 'Password must be 8-200 characters and contain letters and digits', 400, { field });
  }
  return s;
}
export function validateName(name) {
  const n = String(name ?? '').trim().replace(/\s+/g, ' ');
  if (n.length < 1 || n.length > 120) throw new AppError(Codes.VALIDATION, 'Name is required (max 120 characters)', 400, { field: 'name' });
  return n;
}
export function validateRole(role) {
  if (!ROLES.includes(role)) throw new AppError(Codes.VALIDATION, `Role must be one of ${ROLES.join(', ')}`, 400, { field: 'role' });
  return role;
}

// ---- users ---------------------------------------------------------------------------------------
export function publicUser(u) {
  if (!u) return null;
  return {
    id: u.id, email: u.email, name: u.name, role: u.role,
    totpEnabled: !!u.totp_enabled, mustReset: !!u.must_reset,
    locked: !!(u.locked_until && u.locked_until > Date.now()), isDemo: !!u.is_demo,
    createdAt: u.created_at, lastLoginAt: u.last_login_at ?? null,
  };
}
export const getUser = (ctx, id) => ctx.db.get('SELECT * FROM sec_users WHERE id = ?', String(id));
export const getUserByEmail = (ctx, email) => ctx.db.get('SELECT * FROM sec_users WHERE email = ?', String(email).trim().toLowerCase());

/** Insert a user. Pass either `password` (async hash) or `passwordHash`. */
export async function createUser(ctx, { email, name, role, password, passwordHash, totpSecret = null, totpEnabled = false, pendingSecret = null, mustReset = false, createdBy = null, isDemo = false, id = null }) {
  const e = normEmail(email);
  const hash = passwordHash || (await hashPassword(validatePassword(password)));
  return insertUser(ctx, { id, email: e, name: validateName(name), role: validateRole(role), hash, totpSecret, totpEnabled, pendingSecret, mustReset, createdBy, isDemo });
}

function insertUser(ctx, { id, email, name, role, hash, totpSecret, totpEnabled, pendingSecret, mustReset, createdBy, isDemo }, { ignoreDuplicate = false } = {}) {
  const t = now(ctx);
  const uid = id || newId('usr');
  const sql = `INSERT ${ignoreDuplicate ? 'OR IGNORE ' : ''}INTO sec_users (id, email, name, role, password_hash, totp_secret_enc, totp_pending_enc, totp_enabled,
      must_reset, is_demo, created_by, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`;
  try {
    ctx.db.run(sql, uid, email, name, role, hash, totpSecret ? encrypt(totpSecret) : null, pendingSecret ? encrypt(pendingSecret) : null,
      totpEnabled ? 1 : 0, mustReset ? 1 : 0, isDemo ? 1 : 0, createdBy, t, t);
  } catch (e) {
    if (/UNIQUE/i.test(String(e.message))) throw new AppError(Codes.CONFLICT, 'An account with this e-mail already exists', 409, { field: 'email' });
    throw e;
  }
  return getUser(ctx, uid) || getUserByEmail(ctx, email);
}

export function listUsers(ctx, { role, q, limit = 200 } = {}) {
  const where = []; const args = [];
  if (role) { where.push('role = ?'); args.push(String(role)); }
  if (q) { where.push('(email LIKE ? OR name LIKE ?)'); args.push(`%${q}%`, `%${q}%`); }
  const sql = `SELECT * FROM sec_users ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY created_at DESC LIMIT ?`;
  return ctx.db.all(sql, ...args, Math.min(1000, Math.max(1, Number(limit) || 200))).map(publicUser);
}

export async function setPassword(ctx, userId, password, { mustReset = false } = {}) {
  const hash = await hashPassword(password);
  ctx.db.run('UPDATE sec_users SET password_hash = ?, must_reset = ?, failed_attempts = 0, locked_until = NULL, updated_at = ? WHERE id = ?',
    hash, mustReset ? 1 : 0, now(ctx), String(userId));
}

// ---- lockout -------------------------------------------------------------------------------------
export function lockedFor(ctx, user) {
  const t = now(ctx);
  return user?.locked_until && user.locked_until > t ? Math.ceil((user.locked_until - t) / 1000) : 0;
}
/** Record a failed password/TOTP attempt. Returns true if the account just got locked. */
export function recordFailure(ctx, user) {
  if (!user) return false;
  const t = now(ctx);
  const max = SETTINGS.lockoutAttempts;
  const r = ctx.db.get(`UPDATE sec_users SET failed_attempts = failed_attempts + 1, updated_at = ? WHERE id = ? RETURNING failed_attempts`, t, user.id);
  if (r && r.failed_attempts >= max) {
    ctx.db.run('UPDATE sec_users SET failed_attempts = 0, locked_until = ? WHERE id = ?', t + SETTINGS.lockoutMs, user.id);
    ctx.db.run('DELETE FROM sec_sessions WHERE user_id = ? AND kind IN (\'mfa\',\'enrol\')', user.id);
    return true;
  }
  return false;
}
export function clearFailures(ctx, userId) {
  ctx.db.run('UPDATE sec_users SET failed_attempts = 0, locked_until = NULL, last_login_at = ?, updated_at = ? WHERE id = ?', now(ctx), now(ctx), String(userId));
}

// ---- TOTP ----------------------------------------------------------------------------------------
export function activeSecret(user) { return user?.totp_secret_enc ? decrypt(user.totp_secret_enc) : null; }
export function pendingSecret(user) { return user?.totp_pending_enc ? decrypt(user.totp_pending_enc) : null; }

/**
 * Check a code against a secret and atomically record the step (replay protection). Returns true/false.
 * Uses wall-clock time (authenticator apps do), not ctx.now().
 */
export function consumeTotp(ctx, user, secret, code) {
  if (!secret) return false;
  const step = verifyTotp(secret, code, { lastUsedStep: user.last_totp_step });
  if (step === null) return false;
  const r = ctx.db.run('UPDATE sec_users SET last_totp_step = ?, updated_at = ? WHERE id = ? AND (last_totp_step IS NULL OR last_totp_step < ?)',
    step, now(ctx), user.id, step);
  return r.changes === 1;
}

/** Ensure the user has a pending secret to enrol (reuse an existing pending one). Returns the enrolment payload. */
export function ensurePendingSecret(ctx, user) {
  let secret = pendingSecret(user);
  if (!secret) {
    secret = generateSecret();
    ctx.db.run('UPDATE sec_users SET totp_pending_enc = ?, updated_at = ? WHERE id = ?', encrypt(secret), now(ctx), user.id);
  }
  return enrolmentPayload(user.email, secret);
}
export function enrolmentPayload(email, secret) {
  return { secret, otpauthUri: otpauthUri(secret, email, SETTINGS.issuer), issuer: SETTINGS.issuer, algorithm: 'SHA1', digits: 6, period: 30 };
}
/** Promote the pending secret to active (after the user proved they can generate codes). */
export function activatePending(ctx, user, step = null) {
  ctx.db.run(`UPDATE sec_users SET totp_secret_enc = totp_pending_enc, totp_pending_enc = NULL, totp_enabled = 1, updated_at = ?
     WHERE id = ? AND totp_pending_enc IS NOT NULL`, now(ctx), user.id);
  if (step != null) ctx.db.run('UPDATE sec_users SET last_totp_step = ? WHERE id = ?', step, user.id);
}

// ---- sessions & tickets --------------------------------------------------------------------------
/** Create a session (kind 'session') or login ticket ('mfa' | 'enrol'). Returns { token, expiresAt }. */
export function createToken(ctx, userId, kind = 'session', { ttlMs, data } = {}) {
  const ttl = ttlMs ?? (kind === 'session' ? SETTINGS.sessionTtlMs : kind === 'enrol' ? SETTINGS.enrolTtlMs : SETTINGS.ticketTtlMs);
  const token = randomToken(kind === 'session' ? 'sts' : 'stm');
  const t = now(ctx);
  ctx.db.run('INSERT INTO sec_sessions (token_hash, kind, user_id, created_at, expires_at, data_json) VALUES (?,?,?,?,?,?)',
    sha256(token), kind, String(userId), t, t + ttl, data ? JSON.stringify(data) : null);
  return { token, expiresAt: t + ttl };
}

/** Test/dev helper: a full session for a user id (skips password + TOTP). */
export function issueSessionFor(ctx, userId) {
  if (!getUser(ctx, userId)) throw new AppError(Codes.NOT_FOUND, 'User not found', 404);
  return createToken(ctx, userId, 'session');
}

/** Resolve a session token to { user, tokenHash } or null. Single indexed read. */
export function lookupSession(ctx, token) {
  if (typeof token !== 'string' || token.length < 20 || token.length > 200) return null;
  const h = sha256(token);
  const row = ctx.db.get(`SELECT s.token_hash, s.expires_at, u.id, u.role, u.name, u.email, u.must_reset
      FROM sec_sessions s JOIN sec_users u ON u.id = s.user_id WHERE s.token_hash = ? AND s.kind = 'session'`, h);
  if (!row || row.expires_at <= now(ctx)) return null;
  return { user: { id: row.id, role: row.role, name: row.name, email: row.email, mustReset: !!row.must_reset }, tokenHash: h, expiresAt: row.expires_at };
}

/** Load a live ticket of one of `kinds`. Throws INVALID_TICKET. */
export function loadTicket(ctx, ticket, kinds) {
  if (typeof ticket !== 'string' || ticket.length < 20 || ticket.length > 200) throw errInvalidTicket();
  const row = ctx.db.get('SELECT * FROM sec_sessions WHERE token_hash = ?', sha256(ticket));
  if (!row || !kinds.includes(row.kind) || row.expires_at <= now(ctx) || row.attempts >= SETTINGS.ticketMaxAttempts) throw errInvalidTicket();
  return row;
}
export function ticketFailed(ctx, row) {
  ctx.db.run('UPDATE sec_sessions SET attempts = attempts + 1 WHERE token_hash = ?', row.token_hash);
}
export function deleteToken(ctx, tokenHash) { ctx.db.run('DELETE FROM sec_sessions WHERE token_hash = ?', tokenHash); }
export function revokeAll(ctx, userId, { exceptHash = null } = {}) {
  if (exceptHash) ctx.db.run('DELETE FROM sec_sessions WHERE user_id = ? AND token_hash <> ?', String(userId), exceptHash);
  else ctx.db.run('DELETE FROM sec_sessions WHERE user_id = ?', String(userId));
}
export function purgeExpired(ctx) {
  return ctx.db.run('DELETE FROM sec_sessions WHERE expires_at <= ?', now(ctx)).changes;
}

// ---- audit ---------------------------------------------------------------------------------------
/**
 * Append an audit record. Never throws (an audit failure is logged, and the caller continues) — except that
 * callers which must not proceed without an audit record can check the returned id.
 * @returns {Promise<string|null>}
 */
export async function audit(ctx, { actorId = null, actorRole = null, action, subjectUserId = null, subjectRef = null, route = null, reason = null, ip = null, details = null } = {}) {
  if (!ctx?.db || !action) return null;
  const id = newId('aud');
  try {
    ctx.db.run(`INSERT INTO sec_audit (id, at, actor_id, actor_role, action, subject_user_id, subject_ref, route, reason, ip, details_json)
       VALUES (?,?,?,?,?,?,?,?,?,?,?)`, id, now(ctx), actorId == null ? null : String(actorId), actorRole, String(action).slice(0, 80),
    subjectUserId == null ? null : String(subjectUserId), subjectRef == null ? null : String(subjectRef).slice(0, 120),
    route ? String(route).slice(0, 200) : null, reason ? String(reason).slice(0, 300) : null, ip ? String(ip).slice(0, 64) : null,
    details == null ? null : JSON.stringify(redact(details)).slice(0, 4000));
    return id;
  } catch (e) {
    ctx.logger?.error?.('audit write failed', { action, error: e.message });
    return null;
  }
}

export function listAudit(ctx, { subjectUserId, actorId, action, since, limit = 200 } = {}) {
  const where = []; const args = [];
  if (subjectUserId) { where.push('subject_user_id = ?'); args.push(String(subjectUserId)); }
  if (actorId) { where.push('actor_id = ?'); args.push(String(actorId)); }
  if (action) { where.push('action = ?'); args.push(String(action)); }
  if (since) { where.push('at >= ?'); args.push(Number(since)); }
  const sql = `SELECT * FROM sec_audit ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY at DESC, id DESC LIMIT ?`;
  return ctx.db.all(sql, ...args, Math.min(1000, Math.max(1, Number(limit) || 200))).map((r) => ({
    id: r.id, at: r.at, actorId: r.actor_id, actorRole: r.actor_role, action: r.action, subjectUserId: r.subject_user_id,
    subjectRef: r.subject_ref, route: r.route, reason: r.reason, details: r.details_json ? JSON.parse(r.details_json) : null,
  }));
}

// ---- RBAC ----------------------------------------------------------------------------------------
/**
 * May `user` see the passport / licence data of `subjectUserId`?
 *   traveller → only their own; consultant / ops / admin → yes (the caller MUST audit); finance → no.
 * `kind` (optional): 'passport' | 'licence' (default) or 'contact' (name/e-mail — finance allowed).
 */
export function canViewPII(user, subjectUserId, kind = 'passport') {
  if (!user || !user.id) return false;
  if (subjectUserId != null && String(user.id) === String(subjectUserId)) return true;
  if (PII_ROLES.has(user.role)) return true;
  if (user.role === 'finance') return kind === 'contact';
  return false;
}

// ---- demo seed -----------------------------------------------------------------------------------
/** Idempotent: INSERT OR IGNORE of the demo accounts (TOTP already enrolled with the published secrets). */
export function seedDemoUsers(ctx) {
  if (!shouldSeedDemoUsers(ctx.config)) return 0;
  let n = 0;
  for (const a of demoAccounts()) {
    if (getUserByEmail(ctx, a.email)) continue;
    insertUser(ctx, {
      id: a.id, email: a.email, name: a.name, role: a.role, hash: hashPasswordSync(a.password), totpSecret: a.totpSecret,
      totpEnabled: true, pendingSecret: null, mustReset: false, createdBy: 'seed', isDemo: true,
    }, { ignoreDuplicate: true });
    n++;
  }
  return n;
}
