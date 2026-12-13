// OWNED BY AGENT 8 (Security) — strict deep redaction for the logger, and error sanitising for HTTP responses.
// Installed by the core with logger.setRedactor(security.redact). Never throws.

// ---- string patterns ----------------------------------------------------------------------------
// 13–19 digits, optionally separated by single spaces / dashes (card PANs).
const CARD_RE = /(?<![\dA-Za-z])(?:\d[ -]?){12,18}\d(?![\dA-Za-z])/g;
// Licence-like: DXB-1234567, UAE-DL-12345678, DL1234567890, DL 12345678, D1234-56789-01234 (UK style ignored), LIC12345678
const LICENCE_RES = [
  /\b(?:[A-Z]{1,4}-){1,2}\d{5,12}\b/gi,
  /\b[A-Z]{2,3}\d{10,12}\b/g,
  /\b(?:DL|LIC|LN)[ -]?\d{5,12}\b/gi,
  /\b[A-Z]{5}\d{6}[A-Z0-9]{2}\d[A-Z]{2}\b/g, // UK DVLA format, e.g. MORGA753116SM9IJ
];
// Passport-like: 1–2 letters + 6–9 digits (P1234567, AB1234567, n12345678), or 9 alnum starting with letter+digit run
const PASSPORT_RE = /\b[A-Z]{1,2}\d{6,9}\b/gi;
const BEARER_RE = /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/gi;
const QUERY_SECRET_RE = /([?&;](?:access_token|token|ticket|secret|password|code|otp|totp)=)[^&\s"']+/gi;
const OWN_TOKEN_RE = /\bst[sm]_[A-Za-z0-9_-]{16,}/g; // our session / ticket tokens
const OTPAUTH_RE = /(otpauth:\/\/[^\s"']*?[?&]secret=)[A-Z2-7=]+/gi;
const JSON_PAIR_RE = /("(?:password|newPassword|currentPassword|passportNumber|passport|licenceNumber|licenseNumber|licence|license|cardNumber|pan|cvc|cvv|secret|totpSecret|token|otp|totp)"\s*:\s*)"(?:[^"\\]|\\.)*"/gi;

function luhn(digits) {
  let sum = 0; let dbl = false;
  for (let i = digits.length - 1; i >= 0; i--) {
    let d = digits.charCodeAt(i) - 48;
    if (dbl) { d *= 2; if (d > 9) d -= 9; }
    sum += d; dbl = !dbl;
  }
  return sum % 10 === 0;
}

function cardReplacer(m) {
  const digits = m.replace(/\D/g, '');
  if (digits.length < 13 || digits.length > 19) return m;
  const grouped = /^\d{4}([ -])\d{4}\1\d{4}\1\d{1,7}$/.test(m.trim()) || /^\d{4}[ -]\d{6}[ -]\d{5}$/.test(m.trim());
  // Luhn-valid runs are cards. Grouped 4-4-4-4 style runs are treated as cards even if the check digit is wrong
  // (a mistyped card is still a card). Plain non-Luhn digit runs (e.g. epoch ms) are left alone.
  if (luhn(digits) || grouped) return `[CARD ****${digits.slice(-4)}]`;
  return m;
}

/** Redact one string. */
export function redactString(input) {
  let s = String(input);
  if (s.length > 20000) s = `${s.slice(0, 20000)}…[truncated]`;
  s = s.replace(BEARER_RE, '$1 [REDACTED]')
    .replace(OTPAUTH_RE, '$1[REDACTED]')
    .replace(QUERY_SECRET_RE, '$1[REDACTED]')
    .replace(OWN_TOKEN_RE, '[TOKEN REDACTED]')
    .replace(JSON_PAIR_RE, '$1"[REDACTED]"')
    .replace(CARD_RE, cardReplacer);
  for (const re of LICENCE_RES) s = s.replace(re, '[LICENCE REDACTED]');
  s = s.replace(PASSPORT_RE, '[PASSPORT REDACTED]');
  return s;
}

// ---- key patterns -------------------------------------------------------------------------------
const SENSITIVE_KEY_RE = /pass(?:port|word|code|phrase)|pwd|licen[cs]e|card|cvc|cvv|cvn|secret|token|totp|authorization|cookie|private.?key|api.?key|iban|security.?code/i;
const PAN_KEY_RE = /^pan$|^pan[_A-Z0-9-]|[_-]pan$|[a-z]Pan(?:$|[A-Z_])/; // case-sensitive on purpose (not "company"/"japan")
const OTP_KEY_RE = /^otp|[_-]otp|[a-z]Otp|^mfa.?code$|^code2fa$/;

/** Does a field name hold secrets/PII? */
export function isSensitiveKey(k) {
  const key = String(k);
  return SENSITIVE_KEY_RE.test(key) || PAN_KEY_RE.test(key) || OTP_KEY_RE.test(key);
}

/**
 * Deep redaction (strings, arrays, plain/class objects, Errors, Maps/Sets). Returns a new value; input untouched.
 * @param {any} value
 */
export function redact(value) {
  try { return walk(value, 0, new WeakSet()); } catch { return '[redaction failed]'; }
}

function walk(v, depth, seen) {
  if (v == null) return v;
  const t = typeof v;
  if (t === 'string') return redactString(v);
  if (t === 'number' || t === 'boolean') return v;
  if (t === 'bigint') return redactString(v.toString());
  if (t === 'function' || t === 'symbol') return undefined;
  if (depth > 8) return '[DEPTH]';
  if (seen.has(v)) return '[CIRCULAR]';
  seen.add(v);
  if (v instanceof Date) return Number.isNaN(v.getTime()) ? null : v.toISOString();
  if (Buffer.isBuffer(v) || ArrayBuffer.isView(v)) return `[BINARY ${v.byteLength} bytes]`;
  if (v instanceof Error) {
    const out = { name: v.name, message: redactString(v.message ?? '') };
    if (v.code !== undefined) out.code = walk(v.code, depth + 1, seen);
    if (v.status !== undefined) out.status = v.status;
    if (v.details !== undefined) out.details = walk(v.details, depth + 1, seen);
    if (v.stack) out.stack = redactString(v.stack);
    if (v.cause !== undefined) out.cause = walk(v.cause, depth + 1, seen);
    return out;
  }
  if (Array.isArray(v)) return v.slice(0, 500).map((x) => walk(x, depth + 1, seen));
  if (v instanceof Map) return walk(Object.fromEntries(v), depth, seen);
  if (v instanceof Set) return walk([...v], depth, seen);
  const out = {};
  for (const [k, val] of Object.entries(v)) {
    out[k] = isSensitiveKey(k) && val != null && val !== '' ? '[REDACTED]' : walk(val, depth + 1, seen);
  }
  return out;
}

// ---- HTTP error sanitising ----------------------------------------------------------------------
const GENERIC_5XX = { code: 'INTERNAL', message: 'Something went wrong' };

/**
 * Turn any thrown value into a safe HTTP response: { status, body: { error: { code, message, details? } } }.
 * AppError-like (has string code + numeric status < 500) keeps its code/message (redacted). Everything else → generic.
 * @param {any} err
 */
export function sanitizeError(err) {
  if (err?.type === 'entity.parse.failed') return { status: 400, body: { error: { code: 'VALIDATION', message: 'Malformed JSON body' } } };
  if (err?.type === 'entity.too.large') return { status: 413, body: { error: { code: 'VALIDATION', message: 'Request body too large' } } };
  const status = Number.isInteger(err?.status) ? err.status : Number.isInteger(err?.statusCode) ? err.statusCode : 500;
  const isApp = err && (err.name === 'AppError' || err.name === 'SupplierError' || typeof err.code === 'string') && typeof err.message === 'string' && Number.isInteger(err.status);
  if (!isApp) {
    if (status >= 400 && status < 500) return { status, body: { error: { code: 'BAD_REQUEST', message: 'Bad request' } } };
    return { status: 500, body: { error: GENERIC_5XX } };
  }
  const body = { error: { code: String(err.code), message: redactString(err.message).slice(0, 300) } };
  if (err.details !== undefined && status < 500) body.error.details = redact(err.details);
  if (status >= 500 && err.name !== 'SupplierError' && err.code !== 'PAYMENTS_UNAVAILABLE') body.error.message = GENERIC_5XX.message;
  return { status, body };
}

/** Express error middleware built on sanitizeError (core may use its own; this is a drop-in). */
export function errorHandler(logger) {
  // eslint-disable-next-line no-unused-vars
  return (err, req, res, _next) => {
    const { status, body } = sanitizeError(err);
    if (status >= 500) logger?.error?.('request failed', { method: req.method, path: req.path, error: redact(err) });
    if (!res.headersSent) res.status(status).json(body);
  };
}
