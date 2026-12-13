// OWNED BY AGENT 2 — tiny DOM + formatting helpers (no framework). Text is always set via textContent (XSS-safe).
import { t, locale } from './i18n.js';
import { store } from './store.js';

/**
 * h('div', {class:'x', onclick: fn, 'aria-label': '…'}, child, [children], 'text')
 * Children: Node | string | number | null/false (skipped) | arrays.
 */
export function h(tag, attrs, ...children) {
  const el = document.createElement(tag);
  if (attrs) {
    for (const [k, v] of Object.entries(attrs)) {
      if (v == null || v === false) continue;
      if (k === 'class') el.className = v;
      else if (k === 'style' && typeof v === 'object') Object.assign(el.style, v);
      else if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2), v);
      else if (k === 'value') el.value = v;
      else if (k === 'checked' || k === 'selected' || k === 'disabled') { el[k] = !!v; if (v) el.setAttribute(k, ''); }
      else if (k === 'dataset') Object.assign(el.dataset, v);
      else el.setAttribute(k, v === true ? '' : String(v));
    }
  }
  append(el, children);
  return el;
}
function append(el, children) {
  for (const c of children) {
    if (c == null || c === false || c === true) continue;
    if (Array.isArray(c)) append(el, c);
    else el.appendChild(c instanceof Node ? c : document.createTextNode(String(c)));
  }
}
export function clear(el) { while (el.firstChild) el.removeChild(el.firstChild); return el; }
export function mount(el, ...children) { clear(el); append(el, children); return el; }

let uidN = 0;
export const uid = (p = 'id') => `${p}-${++uidN}`;

/** Labelled form field. control gets an id automatically. */
export function field(labelText, control, hint) {
  const id = control.id || uid('f');
  control.id = id;
  let hintEl = null;
  if (hint) { hintEl = h('div', { class: 'hint', id: id + '-hint' }, hint); control.setAttribute('aria-describedby', id + '-hint'); }
  return h('div', { class: 'field' }, h('label', { for: id }, labelText), control, hintEl);
}
export function select(name, options, value, attrs = {}) {
  return h('select', { name, ...attrs }, options.map((o) => {
    const [v, label] = Array.isArray(o) ? o : [o.value ?? o, o.label ?? o];
    return h('option', { value: v, selected: String(v) === String(value) }, label);
  }));
}

// ---------------- money ----------------
/** AED minor → display currency minor using /api/meta rates (AED per 1 unit). */
export function convertMinor(aedMinor, currency = store.currency) {
  if (aedMinor == null || isNaN(aedMinor)) return null;
  if (currency === 'AED') return aedMinor;
  const rate = store.rates?.[currency];
  if (!rate) return aedMinor;
  const x = aedMinor / rate;
  return x < 0 ? -Math.round(-x) : Math.round(x);
}
/** Format minor units already in `currency`. */
export function fmtMinor(minor, currency = store.currency) {
  if (minor == null || isNaN(minor)) return '—';
  try {
    return new Intl.NumberFormat(locale(), { style: 'currency', currency, minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(minor / 100);
  } catch { return `${currency} ${(minor / 100).toFixed(2)}`; }
}
/** Format an AED-minor amount in the user's selected currency. */
export function money(aedMinor, currency = store.currency) {
  const c = store.rates?.[currency] || currency === 'AED' ? currency : 'AED';
  return fmtMinor(convertMinor(aedMinor, c), c);
}

// ---------------- dates ----------------
const toDate = (v) => (v == null || v === '' ? null : new Date(typeof v === 'string' && /^\d+$/.test(v) ? Number(v) : v));
export function fmtDate(v, opts = { day: 'numeric', month: 'short', year: 'numeric' }) {
  const d = toDate(v); if (!d || isNaN(d)) return '—';
  return new Intl.DateTimeFormat(locale(), opts).format(d);
}
export function fmtTime(v) {
  const d = toDate(v); if (!d || isNaN(d)) return '—';
  return new Intl.DateTimeFormat(locale(), { hour: '2-digit', minute: '2-digit', hour12: false }).format(d);
}
export function fmtDateTime(v) {
  const d = toDate(v); if (!d || isNaN(d)) return '—';
  return new Intl.DateTimeFormat(locale(), { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', hour12: false }).format(d);
}
export function fmtDuration(mins) {
  if (mins == null || isNaN(mins)) return '—';
  const hh = Math.floor(mins / 60), mm = Math.round(mins % 60);
  return t('fmt.duration', { h: hh, m: String(mm).padStart(2, '0') });
}
/** YYYY-MM-DD for a Date (local). */
export function isoDay(d) {
  const x = new Date(d);
  return `${x.getFullYear()}-${String(x.getMonth() + 1).padStart(2, '0')}-${String(x.getDate()).padStart(2, '0')}`;
}
export function addDays(dayStr, n) { const d = new Date(dayStr + 'T12:00:00'); d.setDate(d.getDate() + n); return isoDay(d); }
export function relTime(v) {
  const d = toDate(v); if (!d) return '';
  const s = Math.round((Date.now() - d.getTime()) / 1000);
  try {
    const rtf = new Intl.RelativeTimeFormat(locale(), { numeric: 'auto' });
    if (Math.abs(s) < 60) return rtf.format(-s, 'second');
    if (Math.abs(s) < 3600) return rtf.format(-Math.round(s / 60), 'minute');
    if (Math.abs(s) < 86400) return rtf.format(-Math.round(s / 3600), 'hour');
    return rtf.format(-Math.round(s / 86400), 'day');
  } catch { return fmtDateTime(v); }
}

// ---------------- feedback ----------------
export function toast(msg, kind = '') {
  const root = document.getElementById('toast-root');
  if (!root) return;
  const el = h('div', { class: 'toast ' + kind, role: kind === 'bad' ? 'alert' : 'status' }, msg);
  root.appendChild(el);
  setTimeout(() => el.remove(), 5000);
}
/** Screen-reader announcement. */
export function announce(msg) {
  const el = document.getElementById('sr-live');
  if (!el) return;
  el.textContent = '';
  setTimeout(() => { el.textContent = msg; }, 50);
}
export function spinnerCard(text = t('common.loading')) {
  return h('div', { class: 'card loading-card', role: 'status' }, h('span', { class: 'spinner', 'aria-hidden': 'true' }), text);
}
/** Friendly error card (never crashes the page). */
export function errorCard(err, retry) {
  const status = err?.status;
  let msg = t('error.generic');
  if (status === 404 || err?.code === 'NOT_FOUND') msg = t('error.notFound');
  if (status === 0 || err?.code === 'NETWORK') msg = t('error.network');
  if (status === 401) msg = t('error.login');
  if (status === 429) msg = t('error.rateLimited');
  if (status === 501 || status === 503 || err?.code === 'MISSING_ENDPOINT') msg = t('error.unavailable');
  const detail = err?.message && err.message !== msg ? err.message : null;
  return h('div', { class: 'card card-error', role: 'alert' },
    h('h2', null, t('error.title')), h('p', null, msg),
    detail ? h('p', { class: 'muted small' }, detail) : null,
    retry ? h('button', { class: 'btn btn-secondary', type: 'button', onclick: retry }, t('common.retry')) : null);
}
export function statusLabel(status) {
  const map = {
    ok: ['confirmed', 'completed', 'rebooked', 'refunded', 'held', 'succeeded', 'active', 'open'],
    warn: ['refund_offered', 'needs_human', 'awaiting_decision', 'confirming', 'charging', 'finalizing', 'checking_out', 'pending', 'cancelling', 'changed', 'partial'],
    bad: ['cancelled', 'failed', 'expired', 'released', 'declined'],
  };
  let cls = 'status-info';
  if (map.ok.includes(status)) cls = 'status-ok';
  else if (map.warn.includes(status)) cls = 'status-warn';
  else if (map.bad.includes(status)) cls = 'status-bad';
  return h('span', { class: 'status ' + cls }, t('status.' + status) === 'status.' + status ? String(status || '') : t('status.' + status));
}

/** Accessible modal dialog. Returns { el, close }. */
export function modal(title, body, { onClose } = {}) {
  const root = document.getElementById('modal-root');
  const prev = document.activeElement;
  const titleId = uid('mt');
  let closed = false;
  const close = () => {
    if (closed) return; closed = true;
    backdrop.remove(); document.removeEventListener('keydown', onKey);
    if (prev && prev.focus) prev.focus();
    onClose?.();
  };
  const onKey = (e) => {
    if (e.key === 'Escape') close();
    if (e.key === 'Tab') {
      const f = [...dlg.querySelectorAll('button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])')].filter((x) => !x.disabled);
      if (!f.length) return;
      if (e.shiftKey && document.activeElement === f[0]) { e.preventDefault(); f[f.length - 1].focus(); }
      else if (!e.shiftKey && document.activeElement === f[f.length - 1]) { e.preventDefault(); f[0].focus(); }
    }
  };
  const dlg = h('div', { class: 'modal', role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': titleId, tabindex: '-1' },
    h('div', { class: 'row between' }, h('h2', { id: titleId }, title),
      h('button', { class: 'btn btn-ghost btn-sm', type: 'button', onclick: close, 'aria-label': t('common.close') }, '✕')),
    body);
  const backdrop = h('div', { class: 'modal-backdrop', onclick: (e) => { if (e.target === backdrop) close(); } }, dlg);
  root.appendChild(backdrop);
  document.addEventListener('keydown', onKey);
  setTimeout(() => dlg.focus(), 0);
  return { el: dlg, close };
}

/** Random id for idempotency / clientRequestId. */
export function randomId(prefix = '') {
  const a = new Uint8Array(16);
  (globalThis.crypto || window.crypto).getRandomValues(a);
  return prefix + [...a].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/** Read first defined value from several possible field names (defensive against contract drift). */
export function pick(obj, ...keys) {
  if (!obj) return undefined;
  for (const k of keys) {
    const v = k.includes('.') ? k.split('.').reduce((o, p) => (o == null ? o : o[p]), obj) : obj[k];
    if (v !== undefined && v !== null && v !== '') return v;
  }
  return undefined;
}
