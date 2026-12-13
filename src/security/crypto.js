// OWNED BY AGENT 8 (Security) — data-at-rest encryption, password hashing, tokens, masking.
// Only node:crypto. Nothing here ever logs a plaintext, a key or a hash.
import fs from 'node:fs';
import path from 'node:path';
import {
  createCipheriv, createDecipheriv, createHash, randomBytes, scrypt as scryptCb, scryptSync, timingSafeEqual,
} from 'node:crypto';

// ---------------------------------------------------------------------------------------------
// Data key (AES-256-GCM). SKYWAY_DATA_KEY (32 bytes: base64 / base64url / hex) or <dataDir>/keys/data.key.
// The file format is the same as the core fallback (base64 of 32 random bytes), so both can share it.
// ---------------------------------------------------------------------------------------------
const keyCache = new Map(); // source -> Buffer(32)
let activeSource = null;
let warnFn = null;

function parseKey(raw) {
  const s = String(raw).trim();
  if (/^[0-9a-f]{64}$/i.test(s)) return Buffer.from(s, 'hex');
  const b = Buffer.from(s.replace(/-/g, '+').replace(/_/g, '/'), 'base64');
  if (b.length === 32) return b;
  return null;
}

function loadKeyFile(dataDir) {
  const file = path.join(dataDir, 'keys', 'data.key');
  try {
    const k = parseKey(fs.readFileSync(file, 'utf8'));
    if (k) return k;
    throw new Error('Data key file is not a 32-byte key');
  } catch (e) {
    if (e.code !== 'ENOENT') throw e;
  }
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const key = randomBytes(32);
  try {
    // 'wx' → never overwrite a key written concurrently by another process / the core fallback.
    fs.writeFileSync(file, key.toString('base64'), { mode: 0o600, flag: 'wx' });
  } catch (e) {
    if (e.code === 'EEXIST') return loadKeyFile(dataDir);
    throw e;
  }
  try { fs.chmodSync(file, 0o600); } catch { /* best effort on Windows */ }
  return key;
}

/** Select the key source. Called by the module's init/seed with ctx.config. */
export function configureKeys({ dataDir, warn } = {}) {
  if (warn) warnFn = warn;
  const envKey = process.env.SKYWAY_DATA_KEY;
  if (envKey) {
    const src = 'env';
    if (!keyCache.has(src)) {
      let k = parseKey(envKey);
      if (!k) {
        // Passphrase supplied instead of a raw key: derive one (slow KDF) and warn once.
        k = scryptSync(envKey, 'teso-skyway-data-key-v1', 32);
        warnFn?.('SKYWAY_DATA_KEY is not a 32-byte key; derived one from it (use 32 random bytes in base64)');
      }
      keyCache.set(src, k);
    }
    activeSource = src;
    return;
  }
  const dir = path.resolve(dataDir || process.env.SKYWAY_DATA_DIR || 'data');
  const src = `file:${dir}`;
  if (!keyCache.has(src)) keyCache.set(src, loadKeyFile(dir));
  activeSource = src;
}

function activeKey() {
  if (!activeSource) configureKeys({});
  return keyCache.get(activeSource);
}

/** AES-256-GCM. Envelope "v1:<iv>:<tag>:<ct>" (base64url). null/undefined pass through as null. */
export function encrypt(plaintext) {
  if (plaintext == null) return null;
  const iv = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', activeKey(), iv);
  const ct = Buffer.concat([c.update(String(plaintext), 'utf8'), c.final()]);
  return `v1:${iv.toString('base64url')}:${c.getAuthTag().toString('base64url')}:${ct.toString('base64url')}`;
}

export function isEnvelope(v) {
  return typeof v === 'string' && /^v1:[A-Za-z0-9_-]+:[A-Za-z0-9_-]+:[A-Za-z0-9_-]*$/.test(v);
}

function tryDecrypt(key, iv, tag, ct) {
  const d = createDecipheriv('aes-256-gcm', key, iv);
  d.setAuthTag(tag);
  return Buffer.concat([d.update(ct), d.final()]).toString('utf8');
}

/**
 * Decrypt an envelope. Throws a generic error if it cannot be authenticated (never echoes the input).
 * Values that are not envelopes at all are returned unchanged (legacy plaintext rows).
 */
export function decrypt(envelope) {
  if (envelope == null) return null;
  if (!isEnvelope(envelope)) {
    if (typeof envelope === 'string' && /^v\d+:/.test(envelope)) throw new Error('Unsupported encrypted value');
    return String(envelope);
  }
  const [, ivS, tagS, ctS] = envelope.split(':');
  const iv = Buffer.from(ivS, 'base64url');
  const tag = Buffer.from(tagS, 'base64url');
  const ct = Buffer.from(ctS, 'base64url');
  const primary = activeKey();
  try { return tryDecrypt(primary, iv, tag, ct); } catch { /* try older keys loaded in this process */ }
  for (const k of keyCache.values()) {
    if (k === primary) continue;
    try { return tryDecrypt(k, iv, tag, ct); } catch { /* next */ }
  }
  throw new Error('Unable to decrypt value');
}

// ---------------------------------------------------------------------------------------------
// Passwords: scrypt with a per-user 16-byte salt. Stored "scrypt$<logN>$<r>$<p>$<salt>$<hash>".
// Cost configurable via SEC_SCRYPT_LOG_N (default 15 → N=32768, ~50 ms) — params are stored per hash.
// ---------------------------------------------------------------------------------------------
const KEYLEN = 32;
function costParams() {
  const logN = Math.min(20, Math.max(10, Number(process.env.SEC_SCRYPT_LOG_N) || 15));
  return { logN, r: 8, p: 1 };
}
const scryptOpts = (logN, r, p) => ({ N: 2 ** logN, r, p, maxmem: 256 * 2 ** logN * r + 4 * 1024 * 1024 });

function scryptAsync(pw, salt, logN, r, p) {
  return new Promise((resolve, reject) => scryptCb(pw, salt, KEYLEN, scryptOpts(logN, r, p), (e, k) => (e ? reject(e) : resolve(k))));
}

export async function hashPassword(password) {
  const { logN, r, p } = costParams();
  const salt = randomBytes(16);
  const h = await scryptAsync(String(password).normalize('NFKC'), salt, logN, r, p);
  return `scrypt$${logN}$${r}$${p}$${salt.toString('base64url')}$${h.toString('base64url')}`;
}

export function hashPasswordSync(password) {
  const { logN, r, p } = costParams();
  const salt = randomBytes(16);
  const h = scryptSync(String(password).normalize('NFKC'), salt, KEYLEN, scryptOpts(logN, r, p));
  return `scrypt$${logN}$${r}$${p}$${salt.toString('base64url')}$${h.toString('base64url')}`;
}

// A fixed hash used to keep timing equal when the e-mail is unknown.
let dummyHash = null;
function getDummyHash() {
  if (!dummyHash) dummyHash = hashPasswordSync(randomBytes(16).toString('hex'));
  return dummyHash;
}

/** Constant-time verify. Unknown user → pass null and it still burns the same CPU. */
export async function verifyPassword(password, stored) {
  const target = stored || getDummyHash();
  const parts = String(target).split('$');
  if (parts.length !== 6 || parts[0] !== 'scrypt') return false;
  const [, logN, r, p, saltS, hashS] = parts;
  const expected = Buffer.from(hashS, 'base64url');
  let got;
  try {
    got = await scryptAsync(String(password ?? '').normalize('NFKC'), Buffer.from(saltS, 'base64url'), Number(logN), Number(r), Number(p));
  } catch { return false; }
  return stored != null && got.length === expected.length && timingSafeEqual(got, expected);
}

// ---------------------------------------------------------------------------------------------
// Tokens
// ---------------------------------------------------------------------------------------------
/** 256-bit random token with a short type prefix (sts_ session, stm_ mfa/enrol ticket). */
export function randomToken(prefix = 'sts') {
  return `${prefix}_${randomBytes(32).toString('base64url')}`;
}
export function sha256(s) {
  return createHash('sha256').update(String(s)).digest('hex');
}
export function safeEqual(a, b) {
  const x = Buffer.from(String(a)); const y = Buffer.from(String(b));
  return x.length === y.length && timingSafeEqual(x, y);
}

/** Readable random temporary password (no ambiguous characters), 16 chars incl. symbol and digit. */
export function temporaryPassword() {
  const A = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789';
  const bytes = randomBytes(14);
  let s = '';
  for (const b of bytes) s += A[b % A.length];
  return `${s.slice(0, 7)}-${s.slice(7)}9`;
}

// ---------------------------------------------------------------------------------------------
// Masking for display (never for storage).
// ---------------------------------------------------------------------------------------------
/**
 * @param {any} value
 * @param {'passport'|'licence'|'license'|'card'|'email'|'phone'|'name'|string} [kind]
 */
export function mask(value, kind = 'default') {
  if (value == null || value === '') return '';
  const s = String(value).trim();
  switch (kind) {
    case 'card': {
      const d = s.replace(/\D/g, '');
      return d.length >= 4 ? `**** **** **** ${d.slice(-4)}` : '****';
    }
    case 'passport':
      return s.length <= 3 ? '*'.repeat(s.length) : `${s[0]}${'*'.repeat(s.length - 3)}${s.slice(-2)}`;
    case 'licence':
    case 'license':
      return s.length <= 4 ? '*'.repeat(s.length) : `${s.slice(0, 2)}${'*'.repeat(s.length - 4)}${s.slice(-2)}`;
    case 'email': {
      const [u, d] = s.split('@');
      if (!d) return mask(s);
      return `${u[0] || ''}***@${d}`;
    }
    case 'phone':
      return s.length <= 4 ? '****' : `${'*'.repeat(s.length - 4)}${s.slice(-4)}`;
    case 'name':
      return `${s[0]}${'*'.repeat(Math.max(1, s.length - 1))}`;
    default:
      return s.length <= 4 ? '*'.repeat(s.length) : `${'*'.repeat(s.length - 4)}${s.slice(-4)}`;
  }
}
