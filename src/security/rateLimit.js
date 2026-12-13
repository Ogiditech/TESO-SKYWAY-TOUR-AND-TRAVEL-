// OWNED BY AGENT 8 (Security) — in-memory sliding-window rate limiter (no DB write per request).
//
// Algorithm: sliding-window counter (current fixed window + weighted previous window). O(1) memory per key.
// Limits per limiter name can be overridden with env  RATE_LIMIT_<NAME>_PER_MIN  (0 disables that limiter),
// e.g. RATE_LIMIT_SEARCH_PER_MIN=100000 for a huge load test. RATE_LIMIT_DISABLED=1 disables all limiters.
//
// Client identity (for anonymous traffic):
//   * X-Forwarded-For is honoured only when the TCP peer is loopback (local reverse proxy / local load generator),
//     or always with RATE_LIMIT_TRUST_PROXY=1; never with RATE_LIMIT_TRUST_PROXY=0.
//   * X-Skyway-Client: <id> is honoured when SKYWAY_TEST_HOOKS=1 or SKYWAY_LOADTEST=1 (load test sets one id per
//     simulated user so the holiday-sale test is not throttled as a single client).

export const PRESETS = Object.freeze({
  login: { windowMs: 60_000, max: 10, key: 'ip+email' },   // plus account lockout (5 failures → 15 min) in the service
  mfa: { windowMs: 60_000, max: 20, key: 'ip' },           // /login/totp, /totp/verify
  reset: { windowMs: 60_000, max: 5, key: 'ip+email' },    // /password/reset
  signup: { windowMs: 60_000, max: 20, key: 'ip' },
  admin: { windowMs: 60_000, max: 60, key: 'user' },
  search: { windowMs: 60_000, max: 120, key: 'client' },   // RATE_LIMIT_SEARCH_PER_MIN
  default: { windowMs: 60_000, max: 300, key: 'client' },
});

const stores = new Map(); // name -> Map(key -> { start, curr, prev })
let sweeper = null;

function storeFor(name) {
  let s = stores.get(name);
  if (!s) { s = new Map(); stores.set(name, s); }
  if (!sweeper) {
    sweeper = setInterval(sweepAll, 60_000);
    sweeper.unref?.();
  }
  return s;
}

function sweepAll(windowCap = 10 * 60_000) {
  const now = Date.now();
  for (const s of stores.values()) {
    for (const [k, e] of s) if (now - e.start > 2 * (e.windowMs || windowCap)) s.delete(k);
  }
}

/** Clear every counter (tests). */
export function resetRateLimits(name) {
  if (name) stores.get(name)?.clear(); else for (const s of stores.values()) s.clear();
}

const LOOPBACK = /^(?:127\.|::1$|::ffff:127\.|localhost$)/;

/** Best-effort client address. */
export function clientIp(req) {
  const remote = req.socket?.remoteAddress || req.connection?.remoteAddress || '';
  const trust = process.env.RATE_LIMIT_TRUST_PROXY;
  const xff = req.headers?.['x-forwarded-for'];
  if (xff && trust !== '0') {
    const hops = String(xff).split(',').map((h) => h.trim()).filter(Boolean);
    if (trust === '1' && hops.length) return hops[0];
    if (LOOPBACK.test(remote)) {
      for (let i = hops.length - 1; i >= 0; i--) if (!LOOPBACK.test(hops[i])) return hops[i];
    }
  }
  return remote || req.ip || 'unknown';
}

function clientKey(req) {
  const hdr = req.headers?.['x-skyway-client'];
  if (hdr && (process.env.SKYWAY_TEST_HOOKS === '1' || process.env.SKYWAY_LOADTEST === '1')) return `c:${String(hdr).slice(0, 80)}`;
  return `ip:${clientIp(req)}`;
}

function resolveKey(kind, req) {
  if (typeof kind === 'function') return String(kind(req) ?? clientKey(req));
  const email = String(req.body?.email || '').trim().toLowerCase().slice(0, 200);
  switch (kind) {
    case 'ip': return clientKey(req);
    case 'ip+email': return `${clientKey(req)}|${email}`;
    case 'email': return `e:${email}`;
    case 'user': return req.user?.id ? `u:${req.user.id}` : clientKey(req);
    case 'client':
    default: return req.user?.id ? `u:${req.user.id}` : clientKey(req);
  }
}

function envMaxPerMin(name) {
  const v = process.env[`RATE_LIMIT_${String(name).toUpperCase().replace(/[^A-Z0-9]/g, '_')}_PER_MIN`];
  if (v === undefined || v === '') return undefined;
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 ? n : undefined;
}

/**
 * Count one hit. Returns { ok, remaining, retryAfterS, limit }.
 * @param {string} name @param {string} key @param {{windowMs:number, max:number}} lim
 */
export function hit(name, key, { windowMs, max }) {
  const s = storeFor(name);
  const now = Date.now();
  const aligned = now - (now % windowMs);
  let e = s.get(key);
  if (!e) { e = { start: aligned, curr: 0, prev: 0, windowMs }; s.set(key, e); }
  else if (aligned !== e.start) {
    e.prev = aligned - e.start === windowMs ? e.curr : 0;
    e.curr = 0; e.start = aligned;
  }
  const weight = (windowMs - (now - e.start)) / windowMs;
  const estimate = e.prev * weight + e.curr;
  if (estimate + 1 > max) {
    // time until the weighted estimate falls below max (bounded by the end of the current window)
    let waitMs = e.start + windowMs - now;
    if (e.curr < max && e.prev > 0) {
      const needWeight = (max - 1 - e.curr) / e.prev; // weight at which estimate+1 <= max
      waitMs = Math.max(0, (1 - needWeight) * windowMs - (now - e.start));
    }
    return { ok: false, remaining: 0, retryAfterS: Math.max(1, Math.ceil(waitMs / 1000)), limit: max };
  }
  e.curr++;
  if (s.size > 200_000) sweepAll();
  return { ok: true, remaining: Math.max(0, Math.floor(max - estimate - 1)), retryAfterS: 0, limit: max };
}

/**
 * Express middleware factory. Unspecified fields come from PRESETS[name] (so `rateLimit({ name: 'search' })` works).
 * @param {{name:string, windowMs?:number, max?:number, key?:'ip'|'ip+email'|'user'|'client'|'email'|((req:any)=>string), message?:string}} opts
 */
export function rateLimit(opts = {}) {
  const name = opts.name || 'default';
  const preset = PRESETS[name] || PRESETS.default;
  const windowMs = opts.windowMs || preset.windowMs;
  const keyKind = opts.key || preset.key;
  const envPerMin = envMaxPerMin(name);
  const max = envPerMin !== undefined ? Math.round(envPerMin * (windowMs / 60_000)) : (opts.max ?? preset.max);
  const disabled = process.env.RATE_LIMIT_DISABLED === '1' || max <= 0;
  const message = opts.message || 'Too many requests. Please try again shortly.';

  return function rateLimitMiddleware(req, res, next) {
    if (disabled) return next();
    let r;
    try { r = hit(name, resolveKey(keyKind, req), { windowMs, max }); } catch { return next(); } // never break a request
    res.setHeader('RateLimit-Limit', String(max));
    res.setHeader('RateLimit-Remaining', String(r.remaining));
    if (r.ok) return next();
    res.setHeader('Retry-After', String(r.retryAfterS));
    res.status(429).json({ error: { code: 'RATE_LIMITED', message, details: { retryAfterSeconds: r.retryAfterS } } });
  };
}

/** Named presets as ready-made middleware factories. */
export const limits = {
  login: () => rateLimit({ name: 'login' }),
  mfa: () => rateLimit({ name: 'mfa' }),
  reset: () => rateLimit({ name: 'reset' }),
  signup: () => rateLimit({ name: 'signup' }),
  admin: () => rateLimit({ name: 'admin' }),
  search: () => rateLimit({ name: 'search' }),
};
