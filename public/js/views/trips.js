// OWNED BY AGENT 2 — Screen 7a: My Trips list + receipts.
import { h, mount, money, fmtDate, fmtMinor, errorCard, spinnerCard, statusLabel } from '../ui.js';
import { get, listOf } from '../api.js';
import { t, productLabel } from '../i18n.js';
import { onLive, downloadReceipt } from '../notify.js';

export default async function tripsView(el) {
  async function render() {
    let trips, receipts = [];
    try {
      const [a, r] = await Promise.all([get('/api/trips'), get('/api/payments/receipts').catch(() => null)]);
      trips = listOf(a, 'trips'); receipts = listOf(r, 'receipts');
    } catch (e) { mount(el, h('h1', null, t('trips.title')), errorCard(e, render)); return; }
    const now = Date.now();
    const upcoming = trips.filter((tr) => (tr.items || []).some((i) => (i.endAt || i.startAt || 0) >= now) || !(tr.items || []).length);
    const past = trips.filter((tr) => !upcoming.includes(tr));
    const card = (tr) => {
      const items = tr.items || [];
      const start = Math.min(...items.map((i) => i.startAt || Infinity));
      const needs = items.some((i) => ['refund_offered', 'needs_human'].includes(i.status));
      return h('article', { class: 'card trip-card' + (needs ? ' card-warn' : '') },
        h('div', { class: 'row between' }, h('h2', { class: 'h3' }, h('a', { href: '#/trips/' + encodeURIComponent(tr.ref) }, t('trips.tripRef', { ref: tr.ref }))), statusLabel(tr.status)),
        Number.isFinite(start) ? h('p', { class: 'small muted' }, t('trips.starts', { date: fmtDate(start) })) : null,
        h('ul', { class: 'plain-list small' }, items.map((i) => h('li', { class: 'row between' }, h('span', null, productLabel(i.product) + ' · ' + i.title), statusLabel(i.status)))),
        needs ? h('p', { class: 'small warn-text' }, t('trips.actionNeeded')) : null,
        h('div', { class: 'row between' }, h('span', { class: 'small' }, t('trips.total'), ' ', h('strong', null, money(tr.totalAedMinor))),
          h('a', { class: 'btn btn-secondary btn-sm', href: '#/trips/' + encodeURIComponent(tr.ref) }, t('trips.open'))));
    };
    mount(el,
      h('h1', null, t('trips.title')),
      !trips.length ? h('div', { class: 'card empty' }, h('p', null, t('trips.none')), h('a', { class: 'btn btn-primary', href: '#/' }, t('basket.startSearch'))) : null,
      upcoming.length ? h('section', { class: 'stack', 'aria-labelledby': 'up-h' }, h('h2', { id: 'up-h' }, t('trips.upcoming')), upcoming.map(card)) : null,
      past.length ? h('section', { class: 'stack', 'aria-labelledby': 'past-h' }, h('h2', { id: 'past-h' }, t('trips.past')), past.map(card)) : null,
      receipts.length ? h('section', { class: 'card', 'aria-labelledby': 'rc-h' }, h('h2', { id: 'rc-h' }, t('trips.receipts')),
        h('table', null, h('thead', null, h('tr', null, h('th', { scope: 'col' }, t('trips.receiptNo')), h('th', { scope: 'col' }, t('trips.date')), h('th', { scope: 'col', class: 'text-end' }, t('trips.amount')), h('th', { scope: 'col' }, h('span', { class: 'sr-only' }, t('notif.receipt'))))),
          h('tbody', null, receipts.map((r) => h('tr', null,
            h('td', null, r.number || r.id, r.kind === 'refund' ? h('span', { class: 'chip' }, t('trips.refund')) : null),
            h('td', null, fmtDate(r.createdAt || r.issuedAt)),
            h('td', { class: 'text-end' }, r.amountMinor != null ? fmtMinor(r.amountMinor, r.currency || 'AED') : '—'),
            h('td', null, h('button', { class: 'btn btn-ghost btn-sm', type: 'button', onclick: () => downloadReceipt(r.id, r.number) }, 'PDF'))))))) : null);
  }
  mount(el, spinnerCard());
  await render();
  const unsub = onLive('notification', () => render());
  return unsub;
}
