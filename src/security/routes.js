// OWNED BY AGENT 8 (Security) — /api/auth routes. Request bodies are never logged; responses never echo secrets
// except the TOTP enrolment secret shown once to its owner (and the demo list in demo mode).
import express from 'express';
import { AppError, Codes } from '../core/errors.js';
import { hashPassword, verifyPassword, temporaryPassword } from './crypto.js';
import { rateLimit, clientIp } from './rateLimit.js';
import { demoAccounts, demoTotp, DEMO_NOTICE, isDemoEnabled, isTestHooks } from './demo.js';
import * as S from './service.js';

const str = (v) => (typeof v === 'string' ? v : '');

/**
 * @param {import('express').Router} router
 * @param {any} ctx
 * @param {{requireAuth:Function, requireRole:Function}} mw
 */
export function mountRoutes(router, ctx, { requireAuth, requireRole }) {
  router.use(express.json({ limit: '20kb' })); // no-op if the core already parsed the body
  router.use((_req, res, next) => { res.setHeader('Cache-Control', 'no-store'); next(); });

  const login = rateLimit({ name: 'login' });
  const mfa = rateLimit({ name: 'mfa' });
  const reset = rateLimit({ name: 'reset' });
  const signup = rateLimit({ name: 'signup' });
  const admin = rateLimit({ name: 'admin' });
  const isAdmin = requireRole('admin');
  const ipOf = (req) => clientIp(req);
  const auditReq = (req, entry) => S.audit(ctx, { actorId: req.user?.id ?? entry.actorId ?? null, actorRole: req.user?.role ?? entry.actorRole ?? null, route: `${req.method} ${req.baseUrl}${req.route?.path ?? ''}`, ip: ipOf(req), ...entry });

  function sessionResponse(user, sess) {
    return { token: sess.token, tokenType: 'Bearer', expiresAt: sess.expiresAt, user: S.publicUser(S.getUser(ctx, user.id)) };
  }

  /** Common guard for the second step: locked? must change password first? */
  function preStepChecks(user, body) {
    const lock = S.lockedFor(ctx, user);
    if (lock) throw S.errLocked(lock);
    if (user.must_reset) {
      if (!body.newPassword) throw new AppError('PASSWORD_CHANGE_REQUIRED', 'Choose a new password to finish signing in', 400, { field: 'newPassword' });
      S.validatePassword(body.newPassword, 'newPassword');
    }
  }

  // ---------------- sign-up (traveller self-service) ----------------
  router.post('/signup', signup, async (req, res) => {
    const email = S.normEmail(req.body?.email);
    const name = S.validateName(req.body?.name);
    const password = S.validatePassword(req.body?.password);
    const user = await S.createUser(ctx, { email, name, role: 'traveller', password, createdBy: 'self' });
    const enrol = S.ensurePendingSecret(ctx, user);
    const sess = S.createToken(ctx, user.id, 'session');
    await auditReq(req, { actorId: user.id, actorRole: 'traveller', action: 'auth.signup', subjectUserId: user.id });
    res.status(201).json({
      ...sessionResponse(user, sess),
      totpEnrolmentRequired: true,
      totp: enrol,
      next: 'Add the secret to your authenticator app, then POST /api/auth/totp/verify { code }',
    });
  });

  // ---------------- login step 1: e-mail + password ----------------
  router.post('/login', login, async (req, res) => {
    const email = str(req.body?.email).trim().toLowerCase();
    const password = str(req.body?.password);
    const user = email ? S.getUserByEmail(ctx, email) : null;
    const lock = S.lockedFor(ctx, user);
    const ok = await verifyPassword(password, user?.password_hash ?? null); // runs even if user unknown (timing)
    if (lock) throw S.errLocked(lock);
    if (!user || !ok) {
      if (user) {
        const locked = S.recordFailure(ctx, user);
        await auditReq(req, { actorId: user.id, actorRole: user.role, action: locked ? 'auth.locked' : 'auth.login_failed', subjectUserId: user.id });
        if (locked) throw S.errLocked(Math.ceil(S.SETTINGS.lockoutMs / 1000));
      }
      throw S.errInvalidCredentials();
    }
    if (user.totp_enabled) {
      const t = S.createToken(ctx, user.id, 'mfa');
      return res.json({ mfaRequired: true, ticket: t.token, expiresAt: t.expiresAt, mustReset: !!user.must_reset, next: 'POST /api/auth/login/totp { ticket, code }' });
    }
    // No authenticator yet (new staff account / admin reset / unfinished sign-up): enrol before any session.
    const enrol = S.ensurePendingSecret(ctx, S.getUser(ctx, user.id));
    const t = S.createToken(ctx, user.id, 'enrol');
    res.json({
      mfaRequired: true, enrolmentRequired: true, ticket: t.token, expiresAt: t.expiresAt, mustReset: !!user.must_reset, totp: enrol,
      next: 'Add the secret to your authenticator app, then POST /api/auth/totp/verify { ticket, code' + (user.must_reset ? ', newPassword }' : ' }'),
    });
  });

  // ---------------- login step 2: ticket + TOTP code ----------------
  router.post('/login/totp', mfa, async (req, res) => {
    const row = S.loadTicket(ctx, req.body?.ticket, ['mfa']);
    const user = S.getUser(ctx, row.user_id);
    if (!user || !user.totp_enabled) throw S.errInvalidTicket();
    preStepChecks(user, req.body || {});
    if (!S.consumeTotp(ctx, user, S.activeSecret(user), req.body?.code)) {
      S.ticketFailed(ctx, row);
      const locked = S.recordFailure(ctx, user);
      await auditReq(req, { actorId: user.id, actorRole: user.role, action: locked ? 'auth.locked' : 'auth.totp_failed', subjectUserId: user.id });
      if (locked) throw S.errLocked(Math.ceil(S.SETTINGS.lockoutMs / 1000));
      throw S.errInvalidCode();
    }
    S.deleteToken(ctx, row.token_hash);
    if (user.must_reset) await S.setPassword(ctx, user.id, req.body.newPassword);
    S.clearFailures(ctx, user.id);
    const sess = S.createToken(ctx, user.id, 'session');
    await auditReq(req, { actorId: user.id, actorRole: user.role, action: 'auth.login', subjectUserId: user.id });
    res.json(sessionResponse(user, sess));
  });

  // ---------------- TOTP enrolment confirmation ----------------
  // a) with an enrol ticket (from /login) → completes login, returns a session
  // b) with a session (right after /signup or /totp/enrol) → enables the pending secret
  router.post('/totp/verify', mfa, async (req, res) => {
    const body = req.body || {};
    if (body.ticket) {
      const row = S.loadTicket(ctx, body.ticket, ['enrol']);
      const user = S.getUser(ctx, row.user_id);
      if (!user) throw S.errInvalidTicket();
      preStepChecks(user, body);
      const secret = S.pendingSecret(user);
      if (!secret || !S.consumeTotp(ctx, user, secret, body.code)) {
        S.ticketFailed(ctx, row);
        const locked = S.recordFailure(ctx, user);
        if (locked) throw S.errLocked(Math.ceil(S.SETTINGS.lockoutMs / 1000));
        throw S.errInvalidCode();
      }
      S.activatePending(ctx, user);
      S.deleteToken(ctx, row.token_hash);
      if (user.must_reset) await S.setPassword(ctx, user.id, body.newPassword);
      S.clearFailures(ctx, user.id);
      const sess = S.createToken(ctx, user.id, 'session');
      await auditReq(req, { actorId: user.id, actorRole: user.role, action: 'auth.totp_enrolled', subjectUserId: user.id });
      await auditReq(req, { actorId: user.id, actorRole: user.role, action: 'auth.login', subjectUserId: user.id });
      return res.json({ ...sessionResponse(user, sess), totpEnabled: true });
    }
    if (!req.user) throw S.errUnauth();
    const user = S.getUser(ctx, req.user.id);
    const secret = S.pendingSecret(user);
    if (!secret) throw new AppError('NO_PENDING_ENROLMENT', 'No authenticator enrolment in progress', 409);
    if (!S.consumeTotp(ctx, user, secret, body.code)) {
      const locked = S.recordFailure(ctx, user);
      if (locked) throw S.errLocked(Math.ceil(S.SETTINGS.lockoutMs / 1000));
      throw S.errInvalidCode();
    }
    S.activatePending(ctx, user);
    await auditReq(req, { action: 'auth.totp_enrolled', subjectUserId: user.id });
    res.json({ ok: true, totpEnabled: true, user: S.publicUser(S.getUser(ctx, user.id)) });
  });

  // Start (re-)enrolment of a new authenticator for the signed-in user. If one is active, its current code is required.
  router.post('/totp/enrol', mfa, requireAuth, async (req, res) => {
    const user = S.getUser(ctx, req.user.id);
    if (user.totp_enabled && !S.consumeTotp(ctx, user, S.activeSecret(user), req.body?.code)) {
      S.recordFailure(ctx, user);
      throw S.errInvalidCode();
    }
    ctx.db.run('UPDATE sec_users SET totp_pending_enc = NULL WHERE id = ?', user.id);
    const enrol = S.ensurePendingSecret(ctx, S.getUser(ctx, user.id));
    await auditReq(req, { action: 'auth.totp_enrol_started', subjectUserId: user.id });
    res.json({ totp: enrol, next: 'POST /api/auth/totp/verify { code }' });
  });

  // ---------------- session ----------------
  router.post('/logout', async (req, res) => {
    if (req.authSession?.tokenHash) {
      S.deleteToken(ctx, req.authSession.tokenHash);
      await auditReq(req, { action: 'auth.logout', subjectUserId: req.user?.id });
    }
    res.json({ ok: true });
  });

  router.get('/me', requireAuth, (req, res) => {
    const u = S.getUser(ctx, req.user.id);
    if (!u) throw S.errUnauth();
    res.json({ user: S.publicUser(u), sessionExpiresAt: req.authSession?.expiresAt ?? null });
  });

  // ---------------- password ----------------
  // Forgotten password: e-mail + current authenticator code + new password (no e-mail/SMS).
  router.post('/password/reset', reset, async (req, res) => {
    const email = str(req.body?.email).trim().toLowerCase();
    const newPassword = S.validatePassword(req.body?.newPassword, 'newPassword');
    const newHash = await hashPassword(newPassword); // always (equal timing for unknown e-mails)
    const user = email ? S.getUserByEmail(ctx, email) : null;
    const lock = S.lockedFor(ctx, user);
    if (lock) throw S.errLocked(lock);
    const generic = () => new AppError('INVALID_CODE', 'Invalid e-mail or authenticator code', 401);
    if (!user || !user.totp_enabled) throw generic();
    if (!S.consumeTotp(ctx, user, S.activeSecret(user), req.body?.code)) {
      const locked = S.recordFailure(ctx, user);
      await auditReq(req, { actorId: user.id, actorRole: user.role, action: locked ? 'auth.locked' : 'auth.reset_failed', subjectUserId: user.id });
      if (locked) throw S.errLocked(Math.ceil(S.SETTINGS.lockoutMs / 1000));
      throw generic();
    }
    ctx.db.run('UPDATE sec_users SET password_hash = ?, must_reset = 0, failed_attempts = 0, locked_until = NULL, updated_at = ? WHERE id = ?', newHash, ctx.now?.() ?? Date.now(), user.id);
    S.revokeAll(ctx, user.id);
    await auditReq(req, { actorId: user.id, actorRole: user.role, action: 'auth.password_reset', subjectUserId: user.id });
    res.json({ ok: true, next: 'Sign in with your new password' });
  });

  // Signed-in password change (current password required). Other sessions are revoked.
  router.post('/password/change', login, requireAuth, async (req, res) => {
    const user = S.getUser(ctx, req.user.id);
    const newPassword = S.validatePassword(req.body?.newPassword, 'newPassword');
    if (!(await verifyPassword(str(req.body?.currentPassword), user.password_hash))) {
      S.recordFailure(ctx, user);
      throw S.errInvalidCredentials();
    }
    await S.setPassword(ctx, user.id, newPassword);
    S.revokeAll(ctx, user.id, { exceptHash: req.authSession?.tokenHash });
    await auditReq(req, { action: 'auth.password_changed', subjectUserId: user.id });
    res.json({ ok: true });
  });

  // ---------------- admin ----------------
  router.get('/admin/users', requireAuth, isAdmin, admin, (req, res) => {
    res.json({ users: S.listUsers(ctx, { role: req.query.role, q: req.query.q, limit: req.query.limit }) });
  });

  // Admin creates an account (staff role) with a temporary password. The user enrols TOTP and changes the
  // password at first sign-in (must_reset).
  router.post('/admin/users', requireAuth, isAdmin, admin, async (req, res) => {
    const role = S.validateRole(str(req.body?.role) || 'consultant');
    const tempPassword = req.body?.password ? S.validatePassword(req.body.password) : temporaryPassword();
    const user = await S.createUser(ctx, { email: req.body?.email, name: req.body?.name, role, password: tempPassword, mustReset: true, createdBy: req.user.id });
    await auditReq(req, { action: 'admin.user_created', subjectUserId: user.id, details: { role } });
    res.status(201).json({
      user: S.publicUser(user), temporaryPassword: tempPassword,
      next: 'Give the temporary password to the user in person. At first sign-in they enrol an authenticator app and choose a new password.',
    });
  });

  // Admin resets an account: new temporary password, authenticator removed (re-enrol at next login), sessions revoked.
  router.post('/admin/users/:id/reset', requireAuth, isAdmin, admin, async (req, res) => {
    const target = S.getUser(ctx, req.params.id);
    if (!target) throw new AppError(Codes.NOT_FOUND, 'User not found', 404);
    if (target.id === req.user.id) throw new AppError(Codes.CONFLICT, 'Ask another administrator to reset your own account', 409);
    const tempPassword = temporaryPassword();
    const hash = await hashPassword(tempPassword);
    ctx.db.run(`UPDATE sec_users SET password_hash = ?, must_reset = 1, totp_enabled = 0, totp_secret_enc = NULL, totp_pending_enc = NULL,
        last_totp_step = NULL, failed_attempts = 0, locked_until = NULL, updated_at = ? WHERE id = ?`, hash, ctx.now?.() ?? Date.now(), target.id);
    S.revokeAll(ctx, target.id);
    await auditReq(req, { action: 'admin.user_reset', subjectUserId: target.id, reason: str(req.body?.reason).slice(0, 300) || null });
    res.json({
      user: S.publicUser(S.getUser(ctx, target.id)), temporaryPassword: tempPassword, totpReenrolmentRequired: true,
      next: 'At next sign-in the user enrols a new authenticator and chooses a new password.',
    });
  });

  // ---------------- audit ----------------
  // Admin: everything (filters subjectUserId, actorId, action, since, limit). Anyone signed in: records about themselves.
  router.get('/audit', requireAuth, (req, res) => {
    const q = req.query || {};
    const isAdminUser = req.user.role === 'admin';
    if (!isAdminUser && String(q.subjectUserId || '') !== String(req.user.id)) throw S.errForbidden();
    res.json({ entries: S.listAudit(ctx, { subjectUserId: q.subjectUserId, actorId: isAdminUser ? q.actorId : undefined, action: q.action, since: q.since, limit: q.limit }) });
  });

  // ---------------- demo credentials (demo / test-hooks mode only) ----------------
  router.get('/demo-accounts', (req, res) => {
    const demo = isDemoEnabled(ctx.config); const hooks = isTestHooks(ctx.config);
    if (!demo && !hooks) throw new AppError(Codes.NOT_FOUND, 'API route not found', 404);
    const t = Date.now();
    res.json({
      notice: DEMO_NOTICE,
      howToSignIn: 'POST /api/auth/login {email,password} -> ticket; POST /api/auth/login/totp {ticket, code: totpCode}. ' +
        'A code can be used once; for a second sign-in within 30 s use totpNextCode.',
      accounts: demoAccounts().map((a) => ({ ...a, ...withCodes(a.email, t) })),
    });
  });
}

function withCodes(email, t) {
  const c = demoTotp(email, t);
  return c ? { totpCode: c.code, totpNextCode: c.nextCode, totpSecondsRemaining: c.secondsRemaining } : {};
}
