// OWNED BY AGENT 8 (Security) — DEMO CREDENTIALS. FOR DEMONSTRATION AND TESTING ONLY.
// These accounts are seeded with KNOWN passwords and KNOWN TOTP secrets. Never enable in production:
// they are skipped when NODE_ENV=production (unless SKYWAY_DEMO=1) or when SKYWAY_SEED_DEMO_USERS=0.
import { createHash } from 'node:crypto';
import { base32Encode, totp, secondsRemaining, otpauthUri } from './totp.js';

/** Deterministic, published demo secret (160 bit, base32) — NOT secret by design. */
function demoSecret(email) {
  return base32Encode(createHash('sha1').update(`teso-skyway-demo-totp:${email}`).digest());
}

const ACCOUNTS = [
  { id: 'usr_demo_admin', email: 'admin@tesoskyway.test', name: 'Aisha Admin', role: 'admin', password: 'Admin#Demo2026' },
  { id: 'usr_demo_ops', email: 'ops@tesoskyway.test', name: 'Omar Operations', role: 'ops', password: 'Ops#Demo2026' },
  { id: 'usr_demo_consultant', email: 'consultant@tesoskyway.test', name: 'Carla Consultant', role: 'consultant', password: 'Consultant#Demo2026' },
  { id: 'usr_demo_finance', email: 'finance@tesoskyway.test', name: 'Faisal Finance', role: 'finance', password: 'Finance#Demo2026' },
  { id: 'usr_demo_traveller', email: 'traveller@tesoskyway.test', name: 'Tara Traveller', role: 'traveller', password: 'Traveller#Demo2026' },
  { id: 'usr_demo_traveller2', email: 'traveller2@tesoskyway.test', name: 'Tom Traveller', role: 'traveller', password: 'Traveller2#Demo2026' },
].map((a) => Object.freeze({ ...a, totpSecret: demoSecret(a.email) }));

export const DEMO_NOTICE = 'DEMO CREDENTIALS - for demonstration and automated testing only. Known passwords and known TOTP secrets.';

/** The clearly labelled demo credentials list (static; no live codes). */
export function demoAccounts() {
  return ACCOUNTS.map((a) => ({
    label: 'DEMO ONLY',
    id: a.id, email: a.email, name: a.name, role: a.role, password: a.password, totpSecret: a.totpSecret,
    otpauthUri: otpauthUri(a.totpSecret, a.email, 'Teso Skyway DEMO'),
  }));
}

/** Current (and next) TOTP code for a demo account, or null if the e-mail is not a demo account. */
export function demoTotp(email, ms = Date.now()) {
  const a = ACCOUNTS.find((x) => x.email === String(email).toLowerCase());
  if (!a) return null;
  return { code: totp(a.totpSecret, ms), nextCode: totp(a.totpSecret, ms, 1), secondsRemaining: secondsRemaining(ms) };
}

export function isDemoEnabled(config = {}) {
  return config.demoMode === true || process.env.SKYWAY_DEMO === '1';
}
export function isTestHooks(config = {}) {
  return config.testHooks === true || process.env.SKYWAY_TEST_HOOKS === '1';
}
export function shouldSeedDemoUsers(config = {}) {
  if (process.env.SKYWAY_SEED_DEMO_USERS === '0') return false;
  if ((config.env || process.env.NODE_ENV) === 'production' && !isDemoEnabled(config)) return false;
  return true;
}
