// OWNED BY AGENT 8 (Security & Identity) — SecurityModule (ARCHITECTURE.md §5.3).
//
//  * Users & roles (sec_users), scrypt passwords, TOTP 2-step login (RFC 6238), hashed session tokens (sec_sessions)
//  * authenticate / requireAuth / requireRole / canViewPII
//  * AES-256-GCM encrypt/decrypt ("v1:<iv>:<tag>:<ct>"), mask, deep redact for the logger, sanitizeError
//  * in-memory sliding-window rateLimit with presets (login, search …)
//  * audit log (sec_audit) of who viewed which traveller's data
//
// NOTE: every function on the module is a closure (no `this`), because the core spreads the module object.
import { AppError, Codes } from '../core/errors.js';
import { configureKeys, encrypt, decrypt, mask } from './crypto.js';
import { redact, sanitizeError, errorHandler, redactString } from './redact.js';
import { rateLimit, limits, PRESETS, resetRateLimits, clientIp } from './rateLimit.js';
import { migrations } from './migrations.js';
import { mountRoutes } from './routes.js';
import { demoAccounts, demoTotp } from './demo.js';
import * as S from './service.js';

export { encrypt, decrypt, mask, redact, redactString, sanitizeError, errorHandler, rateLimit, limits, PRESETS, resetRateLimits, clientIp, demoAccounts, demoTotp };
export { canViewPII, issueSessionFor, audit, listAudit, ROLES, STAFF_ROLES } from './service.js';
export { totp, verifyTotp, generateSecret, otpauthUri } from './totp.js';

/** Build an independent module instance (tests may create several apps in one process). */
export function createSecurityModule() {
  let boundCtx = null;
  let purgeTimer = null;

  function bind(ctx) {
    if (!ctx) return;
    boundCtx = ctx;
    configureKeys({ dataDir: ctx.config?.dataDir, warn: (m) => ctx.logger?.warn?.(m) });
  }

  function tokenFrom(req) {
    const h = req.headers?.authorization;
    if (typeof h === 'string' && /^Bearer\s+/i.test(h)) return h.replace(/^Bearer\s+/i, '').trim();
    const q = req.query?.access_token; // for EventSource (SSE), which cannot set headers
    return typeof q === 'string' ? q : null;
  }

  /** Sets req.user = { id, role, name, email, mustReset } when a valid session token is present. Never rejects. */
  function authenticate(req, _res, next) {
    try {
      const ctx = boundCtx || req.ctx;
      const token = tokenFrom(req);
      if (ctx?.db && token) {
        const s = S.lookupSession(ctx, token);
        if (s) {
          req.user = s.user;
          Object.defineProperty(req, 'authSession', { value: { tokenHash: s.tokenHash, expiresAt: s.expiresAt }, enumerable: false, configurable: true });
        }
      }
    } catch (e) {
      (boundCtx?.logger)?.warn?.('authenticate failed', { error: e.message });
    }
    next();
  }

  function requireAuth(req, _res, next) {
    next(req.user ? undefined : new AppError(Codes.UNAUTHENTICATED, 'Login required', 401));
  }

  /** 403 unless req.user.role is one of `roles` (admin is always allowed). Accepts arrays too. */
  function requireRole(...roles) {
    const allowed = new Set(roles.flat().filter(Boolean));
    return function requireRoleMiddleware(req, _res, next) {
      if (!req.user) return next(new AppError(Codes.UNAUTHENTICATED, 'Login required', 401));
      if (req.user.role === 'admin' || allowed.has(req.user.role)) return next();
      next(new AppError(Codes.FORBIDDEN, 'Not allowed', 403));
    };
  }

  const mod = {
    name: 'security',
    migrations,

    seed(ctx) {
      bind(ctx);
      const n = S.seedDemoUsers(ctx);
      if (n) ctx.logger?.info?.('security demo accounts seeded', { count: n });
    },

    init(ctx) {
      bind(ctx);
      // DB that existed before the security module: make sure demo accounts exist if demo/test mode wants them.
      const anyUser = ctx.db.get('SELECT id FROM sec_users LIMIT 1');
      if (!anyUser && (ctx.config?.seedOnStart !== false)) S.seedDemoUsers(ctx);
      const purge = () => { try { S.purgeExpired(ctx); } catch { /* db closed */ } };
      if (typeof ctx.jobs?.every === 'function') ctx.jobs.every('security.purgeSessions', 10 * 60_000, purge);
      else if (!purgeTimer) { purgeTimer = setInterval(purge, 10 * 60_000); purgeTimer.unref?.(); }
    },

    routes(router, ctx) {
      bind(ctx);
      mountRoutes(router, ctx, { requireAuth, requireRole });
    },

    authenticate,
    requireAuth,
    requireRole,
    rateLimit,
    limits,
    encrypt,
    decrypt,
    mask,
    redact,
    sanitizeError,
    errorHandler,
    canViewPII: S.canViewPII,

    /** Append to sec_audit: { actorId, actorRole, action, subjectUserId, subjectRef, route?, reason?, details? } */
    async audit(ctx, entry) {
      return S.audit(ctx || boundCtx, entry);
    },

    // ---- helpers for other modules / tests ----
    issueSessionFor: (ctx, userId) => S.issueSessionFor(ctx || boundCtx, userId),
    demoAccounts,
    demoTotp,
    getUser: (ctx, id) => S.publicUser(S.getUser(ctx || boundCtx, id)),
    /** Public profile (no hashes / secrets) of the account with this email, or null. Used by ops "book on behalf". */
    findUserByEmail: (ctx, email) => {
      const u = S.getUserByEmail(ctx || boundCtx, email);
      return u ? S.publicUser(u) : null;
    },
    listAudit: (ctx, filter) => S.listAudit(ctx || boundCtx, filter),
    resetRateLimits,
    ROLES: S.ROLES,
    STAFF_ROLES: S.STAFF_ROLES,
  };
  return mod;
}

const security = createSecurityModule();
export default security;
