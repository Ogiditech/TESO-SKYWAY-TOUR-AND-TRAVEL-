// OWNED BY AGENT 8 (Security) — RFC 4226 HOTP / RFC 6238 TOTP (SHA-1, 30 s, 6 digits) with node:crypto.
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

export const TOTP_PERIOD_S = 30;
export const TOTP_DIGITS = 6;
export const TOTP_WINDOW = 1; // accept previous / current / next step

const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

export function base32Encode(buf) {
  let bits = 0; let value = 0; let out = '';
  for (const byte of buf) {
    value = (value << 8) | byte; bits += 8;
    while (bits >= 5) { out += B32[(value >>> (bits - 5)) & 31]; bits -= 5; }
  }
  if (bits > 0) out += B32[(value << (5 - bits)) & 31];
  return out;
}

export function base32Decode(str) {
  const s = String(str).toUpperCase().replace(/[\s=-]/g, '');
  let bits = 0; let value = 0; const out = [];
  for (const ch of s) {
    const i = B32.indexOf(ch);
    if (i < 0) throw new Error('Invalid base32 secret');
    value = (value << 5) | i; bits += 5;
    if (bits >= 8) { out.push((value >>> (bits - 8)) & 255); bits -= 8; }
  }
  return Buffer.from(out);
}

/** New 160-bit secret, base32 (32 chars) — the RFC 4226 recommended length. */
export function generateSecret() {
  return base32Encode(randomBytes(20));
}

export function hotp(secretB32, counter) {
  const key = base32Decode(secretB32);
  const msg = Buffer.alloc(8);
  msg.writeBigUInt64BE(BigInt(counter));
  const h = createHmac('sha1', key).update(msg).digest();
  const off = h[h.length - 1] & 0x0f;
  const bin = ((h[off] & 0x7f) << 24) | (h[off + 1] << 16) | (h[off + 2] << 8) | h[off + 3];
  return String(bin % 10 ** TOTP_DIGITS).padStart(TOTP_DIGITS, '0');
}

export const stepAt = (ms = Date.now()) => Math.floor(ms / 1000 / TOTP_PERIOD_S);

/** Code for time `ms` (+ `offset` steps). */
export function totp(secretB32, ms = Date.now(), offset = 0) {
  return hotp(secretB32, stepAt(ms) + offset);
}

export function secondsRemaining(ms = Date.now()) {
  return TOTP_PERIOD_S - (Math.floor(ms / 1000) % TOTP_PERIOD_S);
}

/**
 * Verify a code. Returns the matched step (number) or null. Steps <= lastUsedStep are rejected (replay protection);
 * the caller must persist the returned step atomically.
 */
export function verifyTotp(secretB32, code, { ms = Date.now(), window = TOTP_WINDOW, lastUsedStep = null } = {}) {
  const c = String(code ?? '').replace(/\s/g, '');
  if (!/^\d{6}$/.test(c)) return null;
  const now = stepAt(ms);
  let matched = null;
  for (let d = -window; d <= window; d++) {
    const step = now + d;
    const expected = Buffer.from(hotp(secretB32, step));
    // compare every candidate (no early exit) to keep timing flat
    if (timingSafeEqual(expected, Buffer.from(c)) && matched === null) matched = step;
  }
  if (matched === null) return null;
  if (lastUsedStep != null && matched <= Number(lastUsedStep)) return null;
  return matched;
}

/** otpauth:// URI for authenticator apps (Google Authenticator, Microsoft Authenticator, 1Password …). */
export function otpauthUri(secretB32, accountName, issuer = 'Teso Skyway') {
  const label = encodeURIComponent(`${issuer}:${accountName}`);
  const q = new URLSearchParams({ secret: secretB32, issuer, algorithm: 'SHA1', digits: String(TOTP_DIGITS), period: String(TOTP_PERIOD_S) });
  return `otpauth://totp/${label}?${q.toString()}`;
}
