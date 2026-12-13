// OWNED BY AGENT 1 — safe defaults used when a module (security / payments / ops) is absent or failed to load.
// These keep the app bootable and SAFE: no auth → protected routes deny; no payments → nothing is ever charged.
import fs from 'node:fs';
import path from 'node:path';
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { AppError, Codes } from './errors.js';
import { defaultRedact } from './logger.js';

/**
 * AES-256-GCM helper (envelope "v1:<iv>:<tag>:<ct>", base64url). Key: SKYWAY_DATA_KEY (base64, 32 bytes)
 * or data/keys/data.key (generated once, file mode 600). Security (Agent 8) may reuse or replace it.
 * @param {string} dataDir
 */
export function createAesGcm(dataDir) {
  let key;
  if (process.env.SKYWAY_DATA_KEY) {
    key = Buffer.from(process.env.SKYWAY_DATA_KEY, 'base64');
  } else {
    const file = path.join(dataDir, 'keys', 'data.key');
    if (fs.existsSync(file)) key = Buffer.from(fs.readFileSync(file, 'utf8').trim(), 'base64');
    else {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      key = randomBytes(32);
      fs.writeFileSync(file, key.toString('base64'), { mode: 0o600 });
    }
  }
  if (key.length !== 32) throw new Error('Data key must be 32 bytes');
  return {
    encrypt(plaintext) {
      const iv = randomBytes(12);
      const c = createCipheriv('aes-256-gcm', key, iv);
      const ct = Buffer.concat([c.update(String(plaintext), 'utf8'), c.final()]);
      return `v1:${iv.toString('base64url')}:${c.getAuthTag().toString('base64url')}:${ct.toString('base64url')}`;
    },
    decrypt(envelope) {
      const [v, iv, tag, ct] = String(envelope).split(':');
      if (v !== 'v1') throw new Error('Unknown envelope version');
      const d = createDecipheriv('aes-256-gcm', key, Buffer.from(iv, 'base64url'));
      d.setAuthTag(Buffer.from(tag, 'base64url'));
      return Buffer.concat([d.update(Buffer.from(ct, 'base64url')), d.final()]).toString('utf8');
    },
  };
}

/** @returns {import('./contracts.js').SecurityModule} */
export function fallbackSecurity({ dataDir, logger }) {
  const aes = createAesGcm(dataDir);
  const unauth = (_req, _res, next) => next(new AppError(Codes.UNAUTHENTICATED, 'Login required (security module not installed)', 401));
  return {
    name: 'fallback-security',
    fallback: true,
    authenticate: (_req, _res, next) => next(),
    requireAuth: (req, res, next) => (req.user ? next() : unauth(req, res, next)),
    requireRole: () => (req, _res, next) => next(req.user ? new AppError(Codes.FORBIDDEN, 'Not allowed', 403) : new AppError(Codes.UNAUTHENTICATED, 'Login required', 401)),
    rateLimit: () => (_req, _res, next) => next(),
    encrypt: aes.encrypt,
    decrypt: aes.decrypt,
    mask: (v) => (v ? `${String(v)[0]}${'*'.repeat(Math.max(0, String(v).length - 3))}${String(v).slice(-2)}` : ''),
    redact: defaultRedact,
    async audit(_ctx, entry) { logger.info('audit', { action: entry.action, actorId: entry.actorId, subjectRef: entry.subjectRef }); },
    canViewPII: (user, subjectUserId) => !!user && String(user.id) === String(subjectUserId),
  };
}

/** @returns {import('./contracts.js').PaymentsProvider} */
export function fallbackPayments() {
  return {
    name: 'fallback-payments',
    fallback: true,
    async tokenize() { throw new AppError(Codes.PAYMENTS_UNAVAILABLE, 'Payments module not installed', 503); },
    async charge() { return { chargeId: null, status: 'failed', failureReason: Codes.PAYMENTS_UNAVAILABLE }; },
    async getCharge() { return null; },
    async refund() { throw new AppError(Codes.PAYMENTS_UNAVAILABLE, 'Payments module not installed', 503); },
    health: () => ({ up: false }),
  };
}

/** @returns {import('./contracts.js').OpsModule} */
export function fallbackOps() {
  return {
    name: 'fallback-ops',
    fallback: true,
    pricing: { markupMinor: () => 0, promo: async () => null },
  };
}
