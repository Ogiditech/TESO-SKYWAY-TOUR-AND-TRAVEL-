// OWNED BY AGENT 2 — REST client: Bearer token, Idempotency-Key, uniform errors { status, code, message, details }.
import { store } from './store.js';

export class ApiError extends Error {
  constructor(status, code, message, details) { super(message || code || 'Error'); this.status = status; this.code = code; this.details = details; }
}

/**
 * @param {string} path e.g. '/api/flights/search'
 * @param {{method?:string, body?:any, query?:object, idempotencyKey?:string, signal?:AbortSignal, timeoutMs?:number}} [opts]
 */
export async function api(path, { method = 'GET', body, query, idempotencyKey, signal, timeoutMs = 20000, raw = false } = {}) {
  let url = path;
  if (query) {
    const qs = new URLSearchParams();
    for (const [k, v] of Object.entries(query)) {
      if (v === undefined || v === null || v === '') continue;
      qs.set(k, Array.isArray(v) ? v.join(',') : String(v));
    }
    const s = qs.toString();
    if (s) url += (url.includes('?') ? '&' : '?') + s;
  }
  const headers = { Accept: 'application/json' };
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (store.token) headers.Authorization = 'Bearer ' + store.token;
  if (idempotencyKey) headers['Idempotency-Key'] = idempotencyKey;
  headers['Accept-Language'] = document.documentElement.lang || 'en';

  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(new DOMException('timeout', 'TimeoutError')), timeoutMs);
  if (signal) signal.addEventListener('abort', () => ctrl.abort(signal.reason), { once: true });
  let res;
  try {
    res = await fetch(url, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), signal: ctrl.signal, credentials: 'same-origin' });
  } catch (e) {
    clearTimeout(timer);
    if (signal?.aborted) throw e;
    throw new ApiError(0, 'NETWORK', e?.name === 'TimeoutError' || e?.name === 'AbortError' ? 'Request timed out' : 'Network error');
  }
  clearTimeout(timer);
  if (raw) return res;
  let data = null;
  const ct = res.headers.get('content-type') || '';
  if (ct.includes('application/json')) { try { data = await res.json(); } catch { data = null; } }
  else if (res.status !== 204) { try { await res.text(); } catch { /* ignore */ } }
  if (!res.ok) {
    const err = data?.error || {};
    // An HTML 404 means the endpoint is not built yet → degrade gracefully.
    const code = err.code || (res.status === 404 && !ct.includes('json') ? 'MISSING_ENDPOINT' : 'HTTP_' + res.status);
    const e = new ApiError(res.status, code, err.message || res.statusText, err.details);
    if (res.status === 401 && store.token && !path.startsWith('/api/auth/')) {
      store.setAuth(null, null);
      store.emit('unauthorized');
    }
    throw e;
  }
  if (!ct.includes('application/json') && res.ok && res.status !== 204 && method === 'GET') {
    // SPA fallback (index.html served for an unknown /api path) → treat as missing endpoint.
    throw new ApiError(404, 'MISSING_ENDPOINT', 'Endpoint not available');
  }
  return data;
}

export const get = (p, query, opts) => api(p, { ...opts, query });
export const post = (p, body = {}, opts) => api(p, { ...opts, method: 'POST', body });
export const del = (p, opts) => api(p, { ...opts, method: 'DELETE' });

/** Unwrap list responses: [..] | {results} | {items} | {trips} | {notifications} | {data} */
export function listOf(data, ...keys) {
  if (Array.isArray(data)) return data;
  if (!data || typeof data !== 'object') return [];
  for (const k of [...keys, 'results', 'items', 'data', 'list']) if (Array.isArray(data[k])) return data[k];
  return [];
}
