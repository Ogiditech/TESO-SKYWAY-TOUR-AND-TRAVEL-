// Teso Skyway staff app — API client (token in sessionStorage, never localStorage).
const TOKEN_KEY = 'skyway.ops.token';
const USER_KEY = 'skyway.ops.user';

export const session = {
  get token() { return sessionStorage.getItem(TOKEN_KEY); },
  get user() { try { return JSON.parse(sessionStorage.getItem(USER_KEY) || 'null'); } catch { return null; } },
  set(token, user) {
    if (token) sessionStorage.setItem(TOKEN_KEY, token);
    if (user) sessionStorage.setItem(USER_KEY, JSON.stringify(user));
  },
  clear() { sessionStorage.removeItem(TOKEN_KEY); sessionStorage.removeItem(USER_KEY); },
};

export class ApiError extends Error {
  constructor(status, code, message, details) { super(message); this.status = status; this.code = code; this.details = details; }
}

let onUnauthorized = () => {};
export function setUnauthorizedHandler(fn) { onUnauthorized = fn; }

export async function api(path, { method = 'GET', body, headers = {}, auth = true } = {}) {
  const h = { Accept: 'application/json', ...headers };
  if (body !== undefined) h['Content-Type'] = 'application/json';
  if (auth && session.token) h.Authorization = `Bearer ${session.token}`;
  let res;
  try {
    res = await fetch(path, { method, headers: h, body: body !== undefined ? JSON.stringify(body) : undefined });
  } catch {
    throw new ApiError(0, 'NETWORK', 'Network error — check your connection');
  }
  const text = await res.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = null; }
  if (!res.ok) {
    const e = data?.error || {};
    if (res.status === 401 && auth) onUnauthorized();
    throw new ApiError(res.status, e.code || `HTTP_${res.status}`, e.message || res.statusText || 'Request failed', e.details);
  }
  return data;
}

const pickToken = (d) => d?.token || d?.accessToken || d?.access_token || d?.session?.token || null;
const needsTotp = (d) => !pickToken(d) && !!(d?.totpRequired || d?.mfaRequired || d?.requiresTotp || d?.twoFactorRequired || d?.challengeId || d?.ticket || d?.pendingToken || d?.mfaToken || d?.step === 'totp');

async function finish(d) {
  const token = pickToken(d);
  let user = d?.user || null;
  session.set(token, user);
  if (!user) {
    for (const p of ['/api/auth/me', '/api/auth/session']) {
      try { const me = await api(p); user = me?.user || me; if (user?.role) break; } catch { /* try next */ }
    }
    if (user) session.set(null, user);
  }
  return { token, user };
}

/** Step 1. Returns { done:true, user } or { done:false, challenge } when an authenticator code is needed. */
export async function login(email, password) {
  const d = await api('/api/auth/login', { method: 'POST', body: { email, password }, auth: false });
  if (needsTotp(d)) return { done: false, challenge: d };
  if (!pickToken(d)) throw new ApiError(500, 'LOGIN', 'Unexpected login response');
  return { done: true, ...(await finish(d)) };
}

/** Step 2: authenticator-app code. */
export async function loginTotp(challenge, code, email, newPassword) {
  const fields = {};
  for (const k of ['challengeId', 'ticket', 'pendingToken', 'mfaToken', 'loginToken', 'challenge', 'userId']) if (challenge?.[k] != null) fields[k] = challenge[k];
  const path = challenge?.enrolmentRequired ? '/api/auth/totp/verify' : '/api/auth/login/totp';
  const body = { ...fields, email, code, totp: code };
  if (newPassword) body.newPassword = newPassword;
  const d = await api(path, { method: 'POST', body, auth: false });
  if (!pickToken(d)) throw new ApiError(500, 'LOGIN', 'Unexpected login response');
  return { done: true, ...(await finish(d)) };
}

export async function logout() {
  try { await api('/api/auth/logout', { method: 'POST' }); } catch { /* ignore */ }
  session.clear();
}

/**
 * Staff live stream (topic ops). Falls back gracefully: returns a controller with close(); `onState` gets 'live'|'reconnecting'|'off'.
 */
export function openOpsStream({ onEvent, onState = () => {} }) {
  if (!('EventSource' in window) || !session.token) { onState('off'); return { close() {} }; }
  const url = `/api/events/stream?topics=ops&access_token=${encodeURIComponent(session.token)}`;
  let es = new EventSource(url);
  const kinds = ['hello', 'disruption', 'disruption_outcome', 'help_request', 'queue', 'supplier', 'book_on_behalf', 'notification', 'booking'];
  for (const k of kinds) es.addEventListener(k, (ev) => { let data = null; try { data = JSON.parse(ev.data); } catch { /* ignore */ } onEvent(k, data); });
  es.onopen = () => onState('live');
  es.onerror = () => onState(es.readyState === 2 ? 'off' : 'reconnecting');
  return { close() { es?.close(); es = null; onState('off'); } };
}
