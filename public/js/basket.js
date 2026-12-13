// OWNED BY AGENT 2 — basket helpers shared by all result screens (ensure basket, add item idempotently).
import { store } from './store.js';
import { get, post } from './api.js';
import { navigate, parseHash } from './router.js';
import { toast, randomId, announce } from './ui.js';
import { t } from './i18n.js';

/** Load the current open basket (or null). Updates header count. */
export async function loadBasket() {
  if (!store.token) return null;
  let b = null;
  if (store.basketId) {
    try { b = await get('/api/baskets/' + encodeURIComponent(store.basketId)); } catch (e) { if (e.status !== 404 && e.status !== 403) throw e; }
    if (b && b.status !== 'open' && b.status !== 'checking_out' && b.status !== 'awaiting_decision') b = null;
  }
  if (!b) {
    try { b = await get('/api/baskets/current'); } catch (e) { if (e.status !== 404) throw e; }
  }
  store.setBasket(b?.id ?? null, b ? countHeld(b) : 0);
  return b;
}
export function countHeld(b) { return (b?.items || []).filter((i) => i.status === 'held' || i.status === 'confirmed').length; }

export async function refreshBasketCount() {
  try { await loadBasket(); } catch { /* ignore */ }
}

async function ensureBasket() {
  const b = await loadBasket();
  if (b && b.status === 'open') return b;
  const res = await post('/api/baskets', { currency: store.currency, tripRef: store.scratch.addToTripRef || undefined });
  store.setBasket(res.id, 0);
  return { id: res.id, items: [] };
}

const DAY = 86400000;
const norm = (v) => String(v || '').trim().toLowerCase();
/** Flight arrivals of held flight items: [{item, to, toCity, arriveAt, arriveDay, flightNo}] */
function arrivals(basket) {
  const out = [];
  for (const it of (basket?.items || []).filter((i) => i.product === 'flights' && i.status === 'held')) {
    const segs = Array.isArray(it.summary?.segments) && it.summary.segments.length ? it.summary.segments : [{ to: it.meta?.to, arriveAt: it.endAt }];
    for (const sg of segs) {
      const arriveAt = Number(sg.arriveAt) || null;
      const arriveDay = sg.arriveLocal ? String(sg.arriveLocal).slice(0, 10) : arriveAt ? new Date(arriveAt).toISOString().slice(0, 10) : null;
      out.push({ item: it, to: norm(sg.to), toCity: norm(sg.toCity), arriveAt, arriveDay, flightNo: sg.flightNo || '' });
    }
  }
  return out;
}
/**
 * Hard rule 4: link a hotel / car to a held flight automatically when it clearly follows that flight, so the core
 * moves its dates if the airline changes the flight.
 * hint = { kind:'hotel', city, cityCode, checkIn:'YYYY-MM-DD' } | { kind:'car', iata, city, pickUpAt }
 */
export function autoLinkTarget(basket, hint) {
  if (!hint) return null;
  for (const a of arrivals(basket)) {
    if (hint.kind === 'hotel') {
      const placeOk = [norm(hint.city), norm(hint.cityCode)].some((c) => c && (c === a.toCity || c === a.to));
      if (!placeOk || !a.arriveDay || !hint.checkIn) continue;
      const diff = Math.abs(Date.parse(hint.checkIn + 'T00:00:00Z') - Date.parse(a.arriveDay + 'T00:00:00Z')) / DAY;
      if (diff <= 1) return a;
    } else if (hint.kind === 'car') {
      const placeOk = [norm(hint.iata), norm(hint.city)].some((c) => c && (c === a.to || c === a.toCity));
      const at = Number(hint.pickUpAt);
      if (placeOk && a.arriveAt && at >= a.arriveAt && at <= a.arriveAt + DAY) return a;
    }
  }
  return null;
}

/**
 * Add a product to the basket. Requires login (redirects with ?next=). Double-tap safe via clientRequestId.
 * @param {string} product @param {object} params @param {{linkedToItemId?:string, button?:HTMLButtonElement, requestId?:string, goToBasket?:boolean}} [opts]
 * @returns {Promise<object|null>} created item
 */
export async function addToBasket(product, params, opts = {}) {
  if (!store.token) {
    const { path, query } = parseHash();
    toast(t('basket.loginFirst'));
    navigate('/login', { next: path + (Object.keys(query).length ? '?' + new URLSearchParams(query) : '') });
    return null;
  }
  const btn = opts.button;
  if (btn) { if (btn.dataset.busy === '1') return null; btn.dataset.busy = '1'; btn.disabled = true; }
  const clientRequestId = opts.requestId || (btn && (btn.dataset.req ||= randomId('add-'))) || randomId('add-');
  try {
    const bk = await ensureBasket();
    const basketId = bk.id;
    let linkedToItemId = opts.linkedToItemId;
    let linkNote = null;
    if (!linkedToItemId && opts.linkHint) {
      const a = autoLinkTarget(bk, opts.linkHint);
      if (a) { linkedToItemId = a.item.id; linkNote = t('basket.autoLinked', { flight: a.flightNo || a.item.title }); }
    }
    const res = await post(`/api/baskets/${encodeURIComponent(basketId)}/items`,
      { product, params, linkedToItemId: linkedToItemId || undefined, clientRequestId }, { timeoutMs: 30000 });
    const basket = res?.basket;
    store.setBasket(basketId, basket ? countHeld(basket) : store.basketCount + 1);
    toast(linkNote ? t('basket.added') + ' · ' + linkNote : t('basket.added'), 'ok');
    announce(linkNote ? t('basket.added') + '. ' + linkNote : t('basket.added'));
    if (btn) delete btn.dataset.req; // next tap is a deliberate new add
    if (opts.goToBasket) navigate('/basket');
    return res?.item || res;
  } catch (e) {
    const msg = e.code === 'SOLD_OUT' || e.code === 'UNAVAILABLE' || e.status === 409 ? t('basket.soldOut') : (e.message || t('error.generic'));
    toast(msg, 'bad');
    if (e.code === 'BASKET_LOCKED') { store.setBasket(null, 0); }
    return null;
  } finally {
    if (btn) { btn.dataset.busy = ''; btn.disabled = false; }
  }
}
