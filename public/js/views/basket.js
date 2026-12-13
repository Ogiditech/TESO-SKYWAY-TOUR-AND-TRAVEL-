// OWNED BY AGENT 2 — Screen 6a: trip basket (any mix, one total with subtotal / service fee / 5% VAT / promo, 15-min countdown).
import { h, mount, money, fmtMinor, fmtDateTime, errorCard, spinnerCard, toast, statusLabel, announce, field } from '../ui.js';
import { post, del } from '../api.js';
import { t, productLabel } from '../i18n.js';
import { store } from '../store.js';
import { navigate } from '../router.js';
import { loadBasket, countHeld } from '../basket.js';
import { suggestedCarCard } from './cars.js';
import { onLive } from '../notify.js';

const ICON = { flights: '✈️', hotels: '🏨', cars: '🚗', cruises: '🚢' };

/** Countdown element bound to basket.expiresAt (server-time corrected). Calls onExpire once. */
export function countdown(basket, { onExpire } = {}) {
  const skew = basket.serverTime ? Date.now() - basket.serverTime : 0;
  const el = h('div', { class: 'countdown', role: 'timer', 'aria-live': 'off' });
  const sr = h('span', { class: 'sr-only', 'aria-live': 'polite' });
  const wrap = h('div', { class: 'card countdown-card' }, el, sr);
  let warned = false, done = false;
  function tick() {
    if (!basket.expiresAt) { el.textContent = ''; wrap.hidden = true; return; }
    const left = Math.max(0, basket.expiresAt - (Date.now() - skew));
    const m = Math.floor(left / 60000), s = Math.floor((left % 60000) / 1000);
    el.textContent = t('basket.holdLeft', { time: `${m}:${String(s).padStart(2, '0')}` });
    wrap.classList.toggle('warn', left <= 120000 && left > 0);
    wrap.classList.toggle('expired', left === 0);
    if (left <= 120000 && left > 0 && !warned) { warned = true; sr.textContent = t('basket.twoMinutes'); toast(t('basket.twoMinutes'), 'bad'); }
    if (left === 0 && !done) { done = true; el.textContent = t('basket.expired'); sr.textContent = t('basket.expired'); onExpire?.(); }
  }
  tick();
  const timer = setInterval(tick, 1000);
  return { el: wrap, stop: () => clearInterval(timer) };
}

/** Totals table from basket.totals (display currency lines when present). */
export function totalsTable(totals, { itemsById } = {}) {
  if (!totals) return null;
  const cur = totals.currency || store.currency;
  const d = totals.display || {};
  const aed = totals.aed || {};
  const fm = (dispMinor, aedMinor) => (dispMinor != null ? fmtMinor(dispMinor, cur) : money(aedMinor));
  // "Taxes" = government taxes included in item prices (flight taxes, cruise port taxes) when products report them.
  const taxes = (itemsById ? [...itemsById.values()] : []).reduce((a, i) => a + (Number(i.summary?.price?.taxesIncludedMinor) || Number(i.summary?.taxesMinor) || Number(i.summary?.portTaxesMinor) || Number(i.meta?.taxesMinor) || 0), 0);
  return h('table', { class: 'totals' }, h('tbody', null,
    h('tr', null, h('th', { scope: 'row' }, t('basket.subtotal')), h('td', { class: 'text-end' }, fm(d.subtotalMinor, aed.subtotalMinor))),
    taxes ? h('tr', { class: 'small muted' }, h('th', { scope: 'row' }, t('basket.taxesIncluded')), h('td', { class: 'text-end' }, money(taxes))) : null,
    h('tr', null, h('th', { scope: 'row' }, t('basket.serviceFee')), h('td', { class: 'text-end' }, fm(d.feesMinor, aed.feesMinor))),
    h('tr', null, h('th', { scope: 'row' }, t('basket.vat')), h('td', { class: 'text-end' }, fm(d.vatMinor, aed.vatMinor))),
    (d.discountMinor || aed.discountMinor) ? h('tr', { class: 'ok-text' }, h('th', { scope: 'row' }, t('basket.discount')), h('td', { class: 'text-end' }, '− ' + fm(d.discountMinor, aed.discountMinor))) : null,
    h('tr', { class: 'grand' }, h('th', { scope: 'row' }, t('basket.total')), h('td', { class: 'text-end' }, h('strong', null, fm(d.totalMinor, aed.totalMinor)))),
    cur !== 'AED' && aed.totalMinor != null ? h('tr', { class: 'small muted' }, h('th', { scope: 'row' }, t('basket.chargedIn', { cur })), h('td', { class: 'text-end' }, fmtMinor(aed.totalMinor, 'AED'))) : null));
}

export function itemDetails(it) {
  const s = it.summary || {};
  const lines = [];
  if (it.startAt) lines.push(fmtDateTime(it.startAt) + (it.endAt ? ' – ' + fmtDateTime(it.endAt) : ''));
  for (const k of ['route', 'fare', 'cabin', 'seats', 'passengers', 'hotel', 'room', 'board', 'cancellation', 'nights', 'car', 'company', 'pickUp', 'dropOff', 'ship', 'cabinNumber', 'category', 'guests', 'deposit', 'finalDue']) {
    const v = s[k];
    if (v == null || v === '' || typeof v === 'object' && !Array.isArray(v)) continue;
    lines.push(`${t('sum.' + k) === 'sum.' + k ? k : t('sum.' + k)}: ${Array.isArray(v) ? v.join(', ') : v}`);
  }
  if (Array.isArray(s.segments)) for (const g of s.segments) lines.push(`${g.flightNo || ''} ${g.from || ''} → ${g.to || ''} · ${fmtDateTime(g.departAt)}${Array.isArray(g.seats) && g.seats.length ? ' · ' + t('sum.seats') + ': ' + g.seats.join(', ') : ''}`);
  if (typeof s.text === 'string') lines.push(s.text);
  if (Array.isArray(s.lines)) lines.push(...s.lines.filter((x) => typeof x === 'string'));
  return lines.length ? h('ul', { class: 'plain-list small muted' }, lines.map((l) => h('li', null, l))) : null;
}

export default async function basketView(el) {
  let cd = null;
  let unsub = null;
  async function render() {
    cd?.stop();
    mount(el, spinnerCard());
    let b;
    try { b = await loadBasket(); } catch (e) { mount(el, errorCard(e, render)); return; }
    if (!b) {
      mount(el, h('h1', null, t('basket.title')), h('div', { class: 'card empty' }, h('p', null, t('basket.empty')), h('a', { class: 'btn btn-primary', href: '#/' }, t('basket.startSearch'))));
      return;
    }
    if (b.status === 'checking_out' || b.status === 'awaiting_decision') {
      if (b.checkout?.id) { navigate('/checkout/' + encodeURIComponent(b.checkout.id)); return; }
    }
    const items = b.items || [];
    const active = items.filter((i) => i.status === 'held');
    const gone = items.filter((i) => ['expired', 'released', 'failed'].includes(i.status));
    const itemsById = new Map(active.map((i) => [i.id, i]));
    cd = active.length ? countdown(b, { onExpire: () => setTimeout(render, 2500) }) : null;

    const promoInput = h('input', { type: 'text', name: 'promo', autocomplete: 'off', value: b.promoCode || '' });
    const promoForm = h('form', {
      class: 'row promo-form', onsubmit: async (e) => {
        e.preventDefault();
        try { await post(`/api/baskets/${encodeURIComponent(b.id)}/promo`, { code: promoInput.value.trim() || null }); toast(promoInput.value.trim() ? t('basket.promoApplied') : t('basket.promoRemoved'), 'ok'); render(); }
        catch (err) { toast(err.message || t('basket.promoInvalid'), 'bad'); promoInput.setAttribute('aria-invalid', 'true'); promoInput.focus(); }
      },
    }, h('div', { class: 'grow' }, field(t('basket.promo'), promoInput)), h('button', { class: 'btn btn-secondary', type: 'submit' }, t('basket.apply')));

    // keep basket currency in step with the header selector
    if (b.currency !== store.currency && b.status === 'open') {
      try { await post(`/api/baskets/${encodeURIComponent(b.id)}/currency`, { currency: store.currency }); return render(); } catch { /* keep server currency */ }
    }

    const suggestBox = h('div');
    mount(el,
      h('h1', null, t('basket.title')),
      cd?.el || null,
      b.status === 'expired' ? h('div', { class: 'card card-error', role: 'alert' }, t('basket.expiredState')) : null,
      h('div', { class: 'picker-layout' },
        h('section', { class: 'stack', 'aria-label': t('basket.items') },
          active.length ? h('ul', { class: 'plain-list stack' }, active.map((it) => h('li', null, itemCard(it, b, items)))) : h('div', { class: 'card empty' }, t('basket.noActive')),
          gone.length ? h('details', { class: 'card flat' }, h('summary', null, t('basket.released', { n: gone.length })),
            h('ul', { class: 'plain-list small' }, gone.map((it) => h('li', { class: 'row' }, statusLabel(it.status), ' ', it.title)))) : null,
          suggestBox,
          h('div', { class: 'row' }, ['flights', 'hotels', 'cars', 'cruises'].map((p) => h('a', { class: 'btn btn-ghost btn-sm', href: '#/?tab=' + p }, '+ ' + productLabel(p))))),
        h('aside', { class: 'card sticky-summary', 'aria-label': t('basket.summary') },
          h('h2', { class: 'h3' }, t('basket.summary')),
          totalsTable(b.totals, { itemsById }),
          b.promoLabel ? h('p', { class: 'small ok-text' }, b.promoLabel) : null,
          active.length ? promoForm : null,
          h('button', { class: 'btn btn-primary btn-block', type: 'button', disabled: !active.length || b.status !== 'open', onclick: () => navigate('/checkout') }, t('basket.checkout')),
          h('p', { class: 'small muted' }, t('basket.feeNote')))));
    suggestedCarCard(b).then((c) => { if (c) mount(suggestBox, c); }).catch(() => {});
  }

  function itemCard(it, b, all) {
    const linkedTo = it.linkedToItemId ? all.find((x) => x.id === it.linkedToItemId) : null;
    const rm = h('button', { class: 'btn btn-danger btn-sm', type: 'button' }, t('basket.remove'));
    rm.addEventListener('click', async () => {
      rm.disabled = true;
      try { const nb = await del(`/api/baskets/${encodeURIComponent(b.id)}/items/${encodeURIComponent(it.id)}`); store.setBasket(b.id, countHeld(nb)); announce(t('basket.removed')); render(); }
      catch (e) { rm.disabled = false; toast(e.message || t('error.generic'), 'bad'); }
    });
    return h('article', { class: 'card basket-item' },
      h('div', { class: 'row between' },
        h('div', { class: 'row' }, h('span', { 'aria-hidden': 'true', class: 'item-icon' }, ICON[it.product] || '•'), h('div', null, h('span', { class: 'chip' }, productLabel(it.product)), h('h2', { class: 'h3' }, it.title))),
        h('div', { class: 'text-end' }, h('div', { class: 'price' }, money(it.priceMinor)), h('div', { class: 'small muted' }, t('basket.plusFee', { fee: money((it.feeMinor || 0) + (it.vatMinor || 0)) })))),
      itemDetails(it),
      linkedTo ? h('p', { class: 'small chip' }, '🔗 ', t('basket.linkedFlight', { flight: linkedTo.summary?.segments?.[0]?.flightNo || linkedTo.title })) : null,
      it.summary?.depositMinor ? h('p', { class: 'small' }, t('cruise.depositToday') + ': ' + money(it.summary.depositMinor)) : null,
      h('div', { class: 'row between' }, h('span', { class: 'small muted' }, t('basket.heldUntil', { time: fmtDateTime(it.holdExpiresAt) })), rm));
  }

  await render();
  unsub = onLive('basket', () => render());
  return () => { cd?.stop(); unsub?.(); };
}
