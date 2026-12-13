// Small DOM + formatting helpers (no framework). Everything user/server-provided goes through textContent.

/** h('div.card#id', {attrs}, ...children) */
export function h(tag, attrs = {}, ...children) {
  const m = /^([a-z0-9]+)?((?:[.#][\w-]+)*)$/i.exec(tag) || [];
  const el = document.createElement(m[1] || 'div');
  for (const part of (m[2] || '').match(/[.#][\w-]+/g) || []) {
    if (part[0] === '.') el.classList.add(part.slice(1)); else el.id = part.slice(1);
  }
  if (attrs && (typeof attrs !== 'object' || attrs instanceof Node || Array.isArray(attrs))) { children.unshift(attrs); attrs = {}; }
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v == null || v === false) continue;
    if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2).toLowerCase(), v);
    else if (k === 'class') el.className = v;
    else if (k === 'dataset') Object.assign(el.dataset, v);
    else if (k in el && typeof v !== 'string') el[k] = v;
    else el.setAttribute(k, v === true ? '' : String(v));
  }
  append(el, children);
  return el;
}
function append(el, children) {
  for (const c of children.flat(Infinity)) {
    if (c == null || c === false) continue;
    el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
}
export function clear(el, ...children) { el.replaceChildren(); append(el, children); return el; }

const nf = new Intl.NumberFormat('en-AE', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
export const aed = (minor) => (minor == null ? '—' : `AED ${nf.format(minor / 100)}`);
export const pct = (x, digits = 1) => (x == null || !Number.isFinite(x) ? '—' : `${(x * 100).toFixed(digits)}%`);
export const num = (x) => (x == null ? '—' : new Intl.NumberFormat('en-AE').format(x));
export const dt = (ms) => (ms ? new Date(ms).toLocaleString('en-GB', { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' }) : '—');
export const dateOnly = (ms) => (ms ? new Date(ms).toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric' }) : '—');
export function age(ms) {
  if (ms == null) return '—';
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.round(s / 60);
  if (m < 60) return `${m} min`;
  const hr = Math.floor(m / 60);
  if (hr < 48) return `${hr} h ${m % 60} min`;
  return `${Math.floor(hr / 24)} d`;
}
export const secs = (ms) => (ms == null ? '—' : `${(ms / 1000).toFixed(1)} s`);

/** Status pill. level: green|yellow|red|grey */
export function pill(text, level = 'grey', title) {
  return h(`span.pill.pill-${level}`, { title: title || null }, text);
}

const STATUS_LEVEL = {
  confirmed: 'green', rebooked: 'green', healthy: 'green', completed: 'green', resolved: 'green', accepted: 'green', up: 'green',
  refund_offered: 'yellow', degraded: 'yellow', assigned: 'yellow', processing: 'yellow', fanned_out: 'yellow', offered: 'yellow', cancelling: 'yellow',
  needs_human: 'red', down: 'red', failed: 'red', open: 'red', cancelled: 'grey', refunded: 'grey',
};
export function statusPill(status) {
  return pill(String(status || '—').replace(/_/g, ' '), STATUS_LEVEL[status] || 'grey');
}

let toastHost;
export function toast(message, level = 'info') {
  toastHost ||= document.getElementById('toasts');
  if (!toastHost) return;
  const t = h(`div.toast.toast-${level}`, { role: level === 'error' ? 'alert' : 'status' }, message);
  toastHost.append(t);
  setTimeout(() => t.remove(), 5000);
}

export function debounce(fn, ms = 300) {
  let t;
  return (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); };
}

/** Run an async action from a button, disabling it meanwhile and toasting errors. */
export async function busy(btn, fn) {
  if (btn) { btn.disabled = true; btn.setAttribute('aria-busy', 'true'); }
  try { return await fn(); } catch (e) { toast(e.message || 'Something went wrong', 'error'); return undefined; } finally {
    if (btn) { btn.disabled = false; btn.removeAttribute('aria-busy'); }
  }
}

export function field(label, input, hint) {
  const id = input.id || `f-${Math.random().toString(36).slice(2, 9)}`;
  input.id = id;
  return h('div.field', h('label', { for: id }, label), input, hint ? h('small.hint', hint) : null);
}

export const PRODUCT_LABELS = { flights: 'Flights', hotels: 'Hotels', cars: 'Cars', cruises: 'Cruises' };
export const productLabel = (p) => PRODUCT_LABELS[p] || p;
