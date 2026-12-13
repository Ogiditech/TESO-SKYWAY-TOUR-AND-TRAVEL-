// OWNED BY AGENT 2 — checkout progress / result: live status (poll + SSE), awaiting_decision ("Keep the rest" /
// "Cancel everything" → POST /api/checkouts/:id/decision), final result with trip link and refunds.
import { h, mount, money, fmtMinor, errorCard, spinnerCard, statusLabel, announce, toast } from '../ui.js';
import { get, post } from '../api.js';
import { t, productLabel } from '../i18n.js';
import { store } from '../store.js';
import { onLive } from '../notify.js';
import { refreshBasketCount } from '../basket.js';

const TERMINAL = new Set(['completed', 'failed']);

export default async function resultView(el, { params }) {
  const id = params.id;
  let timer = null, stopped = false, lastStatus = null, deciding = false;
  const unsub = onLive('booking', (d) => { if (!d || d.checkoutId === id) refresh(); });

  async function refresh() {
    if (stopped) return;
    clearTimeout(timer);
    let c;
    try { c = await get('/api/checkouts/' + encodeURIComponent(id)); } catch (e) {
      if (e.status === 0) { timer = setTimeout(refresh, 3000); return; }
      mount(el, errorCard(e, refresh)); return;
    }
    if (c.status !== lastStatus) { announce(t('result.status.' + c.status)); lastStatus = c.status; }
    render(c);
    if (TERMINAL.has(c.status)) {
      store.resetCheckoutKey(c.basketId);
      if (c.status === 'completed') store.setBasket(null, 0);
      refreshBasketCount();
    } else timer = setTimeout(refresh, c.status === 'awaiting_decision' ? 4000 : 1500);
  }

  function itemsList(c) {
    return h('ul', { class: 'plain-list stack' }, (c.items || []).map((i) => h('li', { class: 'card flat row between' },
      h('div', null, h('span', { class: 'chip' }, productLabel(i.product)), ' ', h('strong', null, i.title),
        i.supplierRef ? h('div', { class: 'small muted' }, t('result.supplierRef', { ref: i.supplierRef })) : null,
        i.status === 'failed' || i.status === 'released' ? h('div', { class: 'small error-text' }, t('result.itemFailed')) : null),
      h('div', { class: 'text-end' }, statusLabel(i.status), h('div', { class: 'small' }, money(i.priceMinor))))));
  }

  function render(c) {
    const cur = c.currency || store.currency;
    let head;
    if (c.status === 'completed') {
      const refunds = (c.refunds || []).filter((r) => r.status !== 'not_needed');
      head = h('div', { class: 'card card-ok', role: 'status' },
        h('h2', null, '✓ ', t('result.confirmed')),
        c.tripRef ? h('p', null, t('result.tripRef'), ' ', h('strong', { class: 'ref' }, c.tripRef)) : null,
        c.amountMinor != null ? h('p', null, t('result.charged', { amount: fmtMinor(c.amountMinor, cur) })) : null,
        refunds.length ? h('p', { class: 'warn-text' }, t('result.partialRefund', { n: refunds.length, amount: fmtMinor(refunds.reduce((a, r) => a + (r.amountMinor || 0), 0), cur) })) : null,
        h('div', { class: 'row' },
          c.tripRef ? h('a', { class: 'btn btn-primary', href: '#/trips/' + encodeURIComponent(c.tripRef) }, t('result.viewTrip')) : null,
          h('a', { class: 'btn btn-secondary', href: '#/' }, t('result.searchMore'))));
    } else if (c.status === 'failed') {
      head = h('div', { class: 'card card-error', role: 'alert' },
        h('h2', null, t('result.failed')),
        h('p', null, t('result.notCharged')),
        c.error ? h('p', { class: 'small muted' }, t('result.reason', { reason: c.error })) : null,
        h('div', { class: 'row' }, h('a', { class: 'btn btn-primary', href: '#/' }, t('result.searchAgain')), h('a', { class: 'btn btn-secondary', href: '#/basket' }, t('basket.title'))));
    } else if (c.status === 'awaiting_decision') {
      const keepBtn = h('button', { class: 'btn btn-primary', type: 'button' }, t('result.keepRest'));
      const cancelBtn = h('button', { class: 'btn btn-danger', type: 'button' }, t('result.cancelAll'));
      const decide = async (keep) => {
        if (deciding) return; deciding = true; keepBtn.disabled = cancelBtn.disabled = true;
        try { const r = await post(`/api/checkouts/${encodeURIComponent(id)}/decision`, { keep }); render(r); refresh(); }
        catch (e) { toast(e.message || t('error.generic'), 'bad'); keepBtn.disabled = cancelBtn.disabled = false; } finally { deciding = false; }
      };
      keepBtn.addEventListener('click', () => decide(true));
      cancelBtn.addEventListener('click', () => decide(false));
      const ok = (c.items || []).filter((i) => i.status === 'confirmed');
      const left = c.decisionDeadline ? Math.max(0, Math.round((c.decisionDeadline - Date.now()) / 60000)) : null;
      head = h('div', { class: 'card card-warn', role: 'alertdialog', 'aria-labelledby': 'dec-h', 'aria-describedby': 'dec-p' },
        h('h2', { id: 'dec-h' }, t('result.someFailed')),
        h('p', { id: 'dec-p' }, t('result.decisionText', { n: ok.length, amount: money(ok.reduce((a, i) => a + (i.priceMinor || 0), 0)) })),
        left != null ? h('p', { class: 'small muted' }, t('result.decideWithin', { n: left })) : null,
        h('div', { class: 'row' }, keepBtn, cancelBtn));
      setTimeout(() => keepBtn.focus(), 0);
    } else {
      head = h('div', { class: 'card card-info loading-card', role: 'status' }, h('span', { class: 'spinner', 'aria-hidden': 'true' }),
        h('div', null, h('strong', null, t('result.status.' + c.status)), h('p', { class: 'small muted' }, t('result.dontClose'))));
    }
    mount(el, h('h1', null, t('result.title')), head, h('section', { 'aria-label': t('basket.items') }, itemsList(c)));
  }

  mount(el, spinnerCard(t('result.status.confirming')));
  await refresh();
  return () => { stopped = true; clearTimeout(timer); unsub(); };
}
