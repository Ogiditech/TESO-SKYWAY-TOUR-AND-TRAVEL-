// OWNED BY AGENT 1 — central logger. Every record goes through the redactor before it is written.
// Security (Agent 8) installs a stricter redactor with logger.setRedactor(security.redact).
import fs from 'node:fs';
import path from 'node:path';

const LEVELS = { debug: 10, info: 20, warn: 30, error: 40, silent: 100 };

const SENSITIVE_KEY = /pass(port|word)|licen[cs]e|card|^pan$|cvc|cvv|secret|token|totp|otp|authorization|cookie/i;
// 13–19 digits optionally separated by spaces/dashes (card numbers)
const CARD_RE = /\b(?:\d[ -]?){12,18}\d\b/g;
// passport-like: 1-2 letters followed by 6-9 digits (e.g. N1234567, AB1234567)
const PASSPORT_RE = /\b[A-Z]{1,2}\d{6,9}\b/g;
// licence-like: letter/digit mix with a dash or 2-3 letters + 5-12 digits (e.g. DXB-1234567, DL1234567890)
const LICENCE_RE = /\b(?:[A-Z]{2,4}-\d{5,12}|[A-Z]{2,3}\d{10,12})\b/g;

function maskCard(m) {
  const digits = m.replace(/\D/g, '');
  return `[CARD ****${digits.slice(-4)}]`;
}

/** Default redaction of a string. */
export function redactString(s) {
  return s.replace(CARD_RE, maskCard).replace(LICENCE_RE, '[LICENCE REDACTED]').replace(PASSPORT_RE, '[PASSPORT REDACTED]');
}

/** Default deep redactor (strings, arrays, plain objects, errors). */
export function defaultRedact(value, depth = 0) {
  if (value == null) return value;
  if (typeof value === 'string') return redactString(value);
  if (typeof value !== 'object') return value;
  if (depth > 6) return '[DEPTH]';
  if (value instanceof Error) {
    return { name: value.name, code: value.code, message: redactString(String(value.message)), stack: value.stack ? redactString(value.stack) : undefined };
  }
  if (Array.isArray(value)) return value.map((v) => defaultRedact(v, depth + 1));
  const out = {};
  for (const [k, v] of Object.entries(value)) {
    out[k] = SENSITIVE_KEY.test(k) && v != null && typeof v !== 'object' ? '[REDACTED]' : defaultRedact(v, depth + 1);
  }
  return out;
}

/**
 * @param {{level?:string, file?:string|null, stdout?:boolean}} [opts]
 * @returns {import('./contracts.js').Logger}
 */
export function createLogger({ level = 'info', file = null, stdout = true } = {}) {
  let redactor = defaultRedact;
  let threshold = LEVELS[level] ?? LEVELS.info;
  let stream = null;
  if (file) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    stream = fs.createWriteStream(file, { flags: 'a' });
  }

  function write(lvl, msg, fields) {
    if (LEVELS[lvl] < threshold) return;
    let rec;
    try {
      // Redact both with the installed redactor and the default one (defence in depth).
      const safeFields = fields === undefined ? undefined : defaultRedact(redactor(fields));
      rec = { t: new Date().toISOString(), level: lvl, msg: redactString(String(redactor(String(msg)))), ...(safeFields && typeof safeFields === 'object' && !Array.isArray(safeFields) ? safeFields : safeFields !== undefined ? { data: safeFields } : {}) };
    } catch {
      rec = { t: new Date().toISOString(), level: lvl, msg: '[log redaction failed]' };
    }
    const line = JSON.stringify(rec);
    if (stdout) (lvl === 'error' || lvl === 'warn' ? process.stderr : process.stdout).write(line + '\n');
    if (stream && !stream.writableEnded && !stream.destroyed) stream.write(line + '\n'); // ignore writes after close()
  }

  const logger = {
    debug: (m, f) => write('debug', m, f),
    info: (m, f) => write('info', m, f),
    warn: (m, f) => write('warn', m, f),
    error: (m, f) => write('error', m, f),
    child(bindings) {
      const parent = logger;
      return {
        ...parent,
        debug: (m, f) => parent.debug(m, { ...bindings, ...f }),
        info: (m, f) => parent.info(m, { ...bindings, ...f }),
        warn: (m, f) => parent.warn(m, { ...bindings, ...f }),
        error: (m, f) => parent.error(m, { ...bindings, ...f }),
        child: (b) => parent.child({ ...bindings, ...b }),
      };
    },
    /** @param {(v:any)=>any} fn */
    setRedactor(fn) { if (typeof fn === 'function') redactor = fn; },
    setLevel(l) { threshold = LEVELS[l] ?? threshold; },
    close() { return new Promise((r) => (stream ? stream.end(r) : r())); },
  };
  return logger;
}
