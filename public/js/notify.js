// OWNED BY AGENT 2 — notifications bell + panel, live SSE (/api/events/stream?access_token=…) with auto reconnect.
import { store } from './store.js';
import { get, post, listOf } from './api.js';
import { h, mount, clear, relTime, announce, toast, uid } from './ui.js';
import { t } from './i18n.js';

let es = null;
let retryMs = 2000;
let retryTimer = null;
let items = [];
let panelOpen = false;
let lastFocus = null;
const bellId = 'notif-bell';

export function onLive(event, fn) { return store.on('live:' + event, fn); }

export function bellButton() {
  const n = store.unread;
  return h('button', {
    id: bellId, class: 'icon-btn', type: 'button', 'aria-haspopup': 'dialog', 'aria-expanded': panelOpen ? 'true' : 'false',
    'aria-label': n ? t('notif.bellUnread', { n }) : t('notif.bell'), onclick: togglePanel,
  }, h('span', { 'aria-hidden': 'true' }, '🔔'), n ? h('span', { class: 'badge-count', 'aria-hidden': 'true' }, n > 99 ? '99+' : String(n)) : null);
}

export async function initNotifications() {
  disconnect();
  items = [];
  store.setUnread(0);
  if (!store.token) return;
  await loadList();
  connect();
}

async function loadList() {
  try {
    const data = await get('/api/notifications');
    items = listOf(data, 'notifications');
    store.setUnread(data?.unread ?? items.filter((i) => !i.readAt).length);
    if (panelOpen) renderPanel();
  } catch { /* endpoint missing → bell stays empty */ }
}

function disconnect() {
  clearTimeout(retryTimer);
  if (es) { try { es.close(); } catch { /* ignore */ } es = null; }
}

function connect() {
  if (!store.token || typeof EventSource === 'undefined') return;
  disconnect();
  const src = new EventSource('/api/events/stream?access_token=' + encodeURIComponent(store.token));
  es = src;
  src.addEventListener('open', () => { retryMs = 2000; });
  src.addEventListener('notification', (e) => {
    let n; try { n = JSON.parse(e.data); } catch { return; }
    if (!n || items.some((x) => x.id === n.id)) return;
    items.unshift(n);
    store.setUnread(store.unread + 1);
    announce(t('notif.new') + ': ' + (n.title || ''));
    toast(n.title || t('notif.new'), n.severity === 'danger' ? 'bad' : n.severity === 'success' ? 'ok' : '');
    if (panelOpen) renderPanel();
    store.emit('live:notification', n);
  });
  for (const ev of ['booking', 'basket', 'trip']) {
    src.addEventListener(ev, (e) => { let d = null; try { d = JSON.parse(e.data); } catch { /* ignore */ } store.emit('live:' + ev, d); });
  }
  src.addEventListener('error', () => {
    // Browser retries by itself while CONNECTING; if CLOSED (e.g. 401/500) we reconnect with backoff.
    if (src.readyState === EventSource.CLOSED && store.token) {
      retryTimer = setTimeout(() => { loadList(); connect(); }, retryMs);
      retryMs = Math.min(retryMs * 2, 30000);
    }
  });
}
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && store.token && (!es || es.readyState === EventSource.CLOSED)) { loadList(); connect(); }
});
window.addEventListener('online', () => { if (store.token) { loadList(); connect(); } });

// ---------------- panel ----------------
function togglePanel() { panelOpen ? closePanel() : openPanel(); }
function openPanel() {
  lastFocus = document.activeElement;
  panelOpen = true;
  renderPanel();
  document.getElementById(bellId)?.setAttribute('aria-expanded', 'true');
  setTimeout(() => document.querySelector('.notif-panel h2')?.focus(), 0);
  document.addEventListener('keydown', escClose);
}
function closePanel() {
  panelOpen = false;
  clear(document.getElementById('notif-panel-root'));
  document.removeEventListener('keydown', escClose);
  document.getElementById(bellId)?.setAttribute('aria-expanded', 'false');
  (document.getElementById(bellId) || lastFocus)?.focus?.();
}
function escClose(e) { if (e.key === 'Escape') closePanel(); }
document.addEventListener('route', () => { if (panelOpen) closePanel(); });

/** Download a receipt PDF with the Bearer token (no token in URLs). */
export async function downloadReceipt(id, number) {
  try {
    const res = await fetch(`/api/payments/receipts/${encodeURIComponent(id)}.pdf`, { headers: { Authorization: 'Bearer ' + (store.token || '') } });
    if (!res.ok) throw new Error(String(res.status));
    const url = URL.createObjectURL(await res.blob());
    const a = h('a', { href: url, download: (number || id) + '.pdf' });
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 30000);
  } catch { toast(t('notif.receiptFailed'), 'bad'); }
}

/** Receipt id from notification data (payments module may use several names). */
export function receiptIdOf(data) {
  if (!data) return null;
  return data.receiptId || data.receipt?.id || (data.chargeId && (data.kind === 'receipt' ? data.chargeId : null)) || data.refundReceiptId || null;
}

export function notificationItem(n, { onRead } = {}) {
  const sev = { success: 'ok', warning: 'warn', danger: 'bad', info: 'info' }[n.severity] || 'info';
  const data = n.data || {};
  const rid = receiptIdOf(data);
  const tripRef = data.tripRef || data.ref;
  return h('li', { class: 'notif-item ' + (n.readAt ? '' : 'unread') },
    h('div', { class: 'row between' },
      h('span', { class: 'status status-' + sev }, t('severity.' + (n.severity || 'info'))),
      h('time', { class: 'muted small', datetime: new Date(n.createdAt || Date.now()).toISOString() }, relTime(n.createdAt))),
    h('strong', null, n.title || ''),
    n.body ? h('p', { class: 'small' }, n.body) : null,
    h('div', { class: 'row small' },
      tripRef ? h('a', { href: '#/trips/' + encodeURIComponent(tripRef) }, t('notif.viewTrip', { ref: tripRef })) : null,
      rid ? h('button', { class: 'btn btn-ghost btn-sm', type: 'button', onclick: () => downloadReceipt(rid, data.number) }, t('notif.receipt')) : null,
      data.refundOffered || n.kind === 'trip.refund_offered' ? h('a', { href: '#/trips/' + encodeURIComponent(tripRef || '') }, t('trip.oneTapRefund')) : null,
      !n.readAt ? h('button', { class: 'btn btn-ghost btn-sm', type: 'button', onclick: () => markRead(n, onRead) }, t('notif.markRead')) : null));
}

async function markRead(n, after) {
  try { await post(`/api/notifications/${encodeURIComponent(n.id)}/read`); } catch { /* ignore */ }
  const it = items.find((x) => x.id === n.id); if (it && !it.readAt) { it.readAt = Date.now(); store.setUnread(store.unread - 1); }
  n.readAt = n.readAt || Date.now();
  if (panelOpen) renderPanel();
  after?.();
}
export async function markAllRead() {
  try { await post('/api/notifications/read-all'); } catch { /* ignore */ }
  items.forEach((i) => { i.readAt = i.readAt || Date.now(); });
  store.setUnread(0);
  if (panelOpen) renderPanel();
}
export function currentNotifications() { return items; }
export { loadList as reloadNotifications };

function renderPanel() {
  const root = document.getElementById('notif-panel-root');
  const titleId = uid('np');
  const panel = h('section', { class: 'notif-panel', role: 'dialog', 'aria-labelledby': titleId },
    h('div', { class: 'row between' },
      h('h2', { id: titleId, tabindex: '-1' }, t('notif.title')),
      h('div', { class: 'row' },
        store.unread ? h('button', { class: 'btn btn-ghost btn-sm', type: 'button', onclick: markAllRead }, t('notif.markAll')) : null,
        h('button', { class: 'btn btn-ghost btn-sm', type: 'button', onclick: closePanel, 'aria-label': t('common.close') }, '✕'))),
    h('p', { class: 'small muted' }, es && es.readyState === 1 ? t('notif.live') : t('notif.reconnecting')),
    items.length ? h('ul', { class: 'notif-list' }, items.slice(0, 50).map((n) => notificationItem(n))) : h('p', { class: 'empty' }, t('notif.empty')),
    h('a', { href: '#/notifications', class: 'btn btn-secondary btn-sm' }, t('notif.all')));
  mount(root, panel);
}
