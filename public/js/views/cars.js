// OWNED BY AGENT 2 — Screen 4: car results (filters/sort, extras, one-way & young-driver fees) + suggested car timed to flight.
import { h, mount, money, fmtDate, fmtDateTime, modal, pick } from '../ui.js';
import { get } from '../api.js';
import { t } from '../i18n.js';
import { navigate } from '../router.js';
import { store } from '../store.js';
import { search, partialBanner, resultsLayout, sortSelect, lazyList, checkGroup, rangeFilter, runSearch } from '../results.js';
import { addToBasket, loadBasket } from '../basket.js';

export function carApiQuery(q) {
  return {
    pickUp: q.pickup, dropOff: q.dropoff && q.dropoff !== q.pickup ? q.dropoff : undefined,
    pickUpDate: q.pickupDate, pickUpTime: q.pickupTime, dropOffDate: q.dropoffDate, dropOffTime: q.dropoffTime, driverAge: q.driverAge || 30,
  };
}

let extrasCache = null;
export async function carExtras() {
  if (extrasCache) return extrasCache;
  try { extrasCache = await get('/api/cars/extras', null, { timeoutMs: 5000 }); } catch { extrasCache = { extras: [], whatToBring: [] }; }
  return extrasCache;
}

export function normCar(o) {
  return {
    id: pick(o, 'offerId', 'id'), raw: o,
    group: o.group?.code || o.group || o.groupCode, groupLabel: o.group?.label || o.groupLabel || o.group,
    model: o.modelText || o.model || '', company: o.company?.name || o.company || '', companyId: o.company?.id, rating: o.company?.rating ?? o.rating,
    branch: o.branch?.name || o.pickUpBranch || '', branchKind: o.branch?.kind, dropBranch: o.dropOffBranch?.name, oneWay: !!o.oneWay,
    seats: o.seats, bags: o.bags, doors: o.doors, transmission: o.transmission,
    days: o.days, perDayMinor: pick(o, 'totalPerDayMinor', 'perDayMinor'), totalMinor: pick(o, 'totalMinor', 'priceMinor'),
    oneWayMinor: o.fees?.oneWayMinor || 0, youngDriverMinor: o.fees?.youngDriverMinor || 0,
    pickUpAt: o.pickUpAt, dropOffAt: o.dropOffAt, driverAge: o.driverAge, carsLeft: o.carsLeft, freeCancellation: o.freeCancellation, mileage: o.mileage,
  };
}

export function carSummary(c) {
  return h('div', { class: 'result-main' },
    h('h2', { class: 'h3' }, `${t('carGroup.' + c.group) === 'carGroup.' + c.group ? c.groupLabel : t('carGroup.' + c.group)} · ${c.model}`),
    h('div', { class: 'small muted' }, [c.company, c.rating ? '★ ' + c.rating : null].filter(Boolean).join(' · ')),
    h('div', { class: 'small' }, [c.seats ? t('cars.seats', { n: c.seats }) : null, c.bags ? t('cars.bags', { n: c.bags }) : null, c.doors ? t('cars.doors', { n: c.doors }) : null, c.transmission ? t('cars.' + c.transmission) : null].filter(Boolean).join(' · ')),
    h('div', { class: 'small muted' }, t('cars.pickupAt', { place: c.branch, time: fmtDateTime(c.pickUpAt) })),
    c.oneWay ? h('div', { class: 'small muted' }, t('cars.dropAt', { place: c.dropBranch || '', time: fmtDateTime(c.dropOffAt) })) : null,
    h('ul', { class: 'plain-list small fees' },
      c.oneWayMinor ? h('li', { class: 'warn-text' }, t('cars.oneWayFee', { p: money(c.oneWayMinor) })) : null,
      c.youngDriverMinor ? h('li', { class: 'warn-text' }, t('cars.youngDriverFee', { p: money(c.youngDriverMinor) })) : null,
      c.freeCancellation ? h('li', { class: 'ok-text' }, t('cars.freeCancel')) : null,
      c.mileage ? h('li', null, t('cars.mileage', { m: c.mileage })) : null),
    c.carsLeft ? h('div', { class: 'small warn-text' }, t('cars.left', { n: c.carsLeft })) : null);
}

/** Extras picker + add (optionally linked to a flight item). */
export async function openCarModal(c, { linkedToItemId, onAdded } = {}) {
  const ex = await carExtras();
  const qty = {};
  const totalOut = h('output', { class: 'price' }, money(c.totalMinor));
  const days = c.days || 1;
  const recalc = () => {
    const extra = (ex.extras || []).reduce((a, e) => a + (qty[e.code] || 0) * (e.perDayMinor || 0) * days, 0);
    totalOut.textContent = money((c.totalMinor || 0) + extra);
  };
  const addBtn = h('button', { class: 'btn btn-primary btn-block', type: 'button' }, linkedToItemId ? t('cars.addLinked') : t('basket.add'));
  const dlg = modal(t('cars.extrasTitle'), h('div', { class: 'stack' },
    carSummary(c),
    (ex.extras || []).length ? h('fieldset', null, h('legend', null, t('cars.extras')),
      ex.extras.map((e) => {
        const id = 'ex-' + e.code;
        const input = h('input', { type: 'number', id, min: '0', max: String(e.maxQty || 1), value: '0', inputmode: 'numeric', class: 'qty-input',
          oninput: () => { qty[e.code] = Math.max(0, Math.min(e.maxQty || 1, Number(input.value) || 0)); recalc(); } });
        return h('div', { class: 'row between extra-row' }, h('label', { for: id }, `${t('extra.' + e.code) === 'extra.' + e.code ? e.label : t('extra.' + e.code)} — ${t('cars.perDay', { p: money(e.perDayMinor) })}`), input);
      })) : null,
    (ex.whatToBring || []).length ? h('details', null, h('summary', null, t('cars.whatToBring')), h('ul', { class: 'small' }, ex.whatToBring.map((w) => h('li', null, typeof w === 'string' ? w : w.label || w.text)))) : null,
    h('p', null, t('cars.totalDays', { n: days }), ' ', totalOut),
    addBtn));
  addBtn.addEventListener('click', async () => {
    const extras = Object.entries(qty).filter(([, n]) => n > 0).map(([code, n]) => ({ code, qty: n }));
    const item = await addToBasket('cars', { offerId: c.id, extras, driverAge: Number(c.driverAge) || undefined }, { button: addBtn, linkedToItemId, linkHint: { kind: 'car', iata: c.raw?.branch?.iata, city: c.raw?.branch?.city, pickUpAt: c.pickUpAt } });
    if (item) { dlg.close(); onAdded?.(item); }
  });
}

/** "Suggested car" for the first flight in the basket (pick-up timed to arrival). Returns element or null. */
export async function suggestedCarCard(basket) {
  const b = basket || await loadBasket().catch(() => null);
  const flight = (b?.items || []).find((i) => i.product === 'flights' && i.status === 'held');
  if (!flight) return null;
  if ((b.items || []).some((i) => i.product === 'cars' && i.status === 'held' && i.linkedToItemId === flight.id)) return null;
  const flightId = flight.params?.flightIds?.[0] ?? flight.params?.flightId ?? flight.meta?.flightId ?? flight.summary?.flightId;
  let data;
  try { data = await get('/api/cars/suggest', { flightId, arrivalAt: flightId ? undefined : flight.endAt, arrivalAirport: flightId ? undefined : flight.summary?.to }, { timeoutMs: 8000 }); } catch { return null; }
  const s = data?.suggestion;
  if (!s) return null;
  const c = normCar(s);
  return h('section', { class: 'card card-info suggest-card', 'aria-labelledby': 'sugg-h' },
    h('h2', { id: 'sugg-h' }, t('cars.suggested')),
    h('p', { class: 'small' }, t('cars.suggestedWhy', { airport: data.airport || '', time: fmtDateTime(data.pickUpAt), mins: data.bufferMinutes ?? 45, flight: flight.title || '' })),
    h('div', { class: 'result-card' }, carSummary(c),
      h('div', { class: 'result-side' }, h('span', { class: 'price' }, money(c.totalMinor)), h('div', { class: 'small muted' }, t('cars.totalDays', { n: c.days || 1 })),
        h('button', { class: 'btn btn-primary', type: 'button', onclick: () => openCarModal(c, { linkedToItemId: flight.id, onAdded: () => navigate('/basket') }) }, t('cars.addLinked')))));
}

export default async function carsView(el, { query }) {
  const q = { ...query };
  if (!q.pickup || !q.pickupDate) {
    // No search yet: show suggestion if a flight is in the basket.
    const sugg = store.token ? await suggestedCarCard() : null;
    if (sugg) { mount(el, h('h1', null, t('cars.title')), sugg); return; }
    navigate('/', { tab: 'cars' }); return;
  }
  const state = { sort: 'price', groups: new Set(), companies: new Set(), maxPrice: null, auto: false };
  await runSearch(el, async () => {
    const [res, sugg] = await Promise.all([search('cars', carApiQuery(q)), store.token ? suggestedCarCard() : null]);
    const all = res.results.map(normCar).filter((c) => c.id);
    const prices = all.map((c) => c.totalMinor).filter((p) => p != null);
    const maxP = prices.length ? Math.max(...prices) : 0, minP = prices.length ? Math.min(...prices) : 0;
    state.maxPrice = maxP;
    const listBox = h('div');
    const groupOrder = ['economy', 'compact', 'suv', 'luxury', 'van'];
    const groups = [...new Set(all.map((c) => c.group))].sort((a, b) => groupOrder.indexOf(a) - groupOrder.indexOf(b));
    const companies = [...new Map(all.map((c) => [c.companyId || c.company, c.company])).entries()];
    function apply() {
      let list = all.filter((c) => (!state.groups.size || state.groups.has(c.group)) && (!state.companies.size || state.companies.has(c.companyId || c.company))
        && (state.maxPrice == null || c.totalMinor <= state.maxPrice));
      const by = {
        price: (a, b) => a.totalMinor - b.totalMinor,
        group: (a, b) => groupOrder.indexOf(a.group) - groupOrder.indexOf(b.group) || a.totalMinor - b.totalMinor,
        rating: (a, b) => (b.rating || 0) - (a.rating || 0),
        seats: (a, b) => (b.seats || 0) - (a.seats || 0) || a.totalMinor - b.totalMinor,
      }[state.sort];
      list = [...list].sort(by);
      mount(listBox, lazyList(list, (c) => h('article', { class: 'card result-card' }, carSummary(c),
        h('div', { class: 'result-side' },
          h('span', { class: 'price' }, money(c.totalMinor)),
          h('div', { class: 'small muted' }, t('cars.totalDays', { n: c.days || 1 }), c.perDayMinor ? ' · ' + t('cars.perDay', { p: money(c.perDayMinor) }) : ''),
          h('button', { class: 'btn btn-primary', type: 'button', onclick: () => openCarModal(c) }, t('cars.select')))),
      { emptyText: all.length ? t('results.noneFiltered') : t('cars.none') }));
    }
    const filters = h('div', null,
      groups.length ? checkGroup(t('cars.group'), groups.map((g) => [g, t('carGroup.' + g)]), state.groups, apply) : null,
      companies.length ? checkGroup(t('cars.company'), companies, state.companies, apply) : null,
      maxP > minP ? rangeFilter(t('results.maxPrice'), { min: minP, max: maxP, step: 100, value: maxP, format: (v) => money(v), onchange: (v) => { state.maxPrice = v; apply(); } }) : null);
    mount(el, resultsLayout({
      title: t('cars.heading', { place: res.raw?.query?.pickUp || q.pickup }),
      subtitle: `${fmtDate(q.pickupDate)} ${q.pickupTime || ''} – ${fmtDate(q.dropoffDate)} ${q.dropoffTime || ''} · ${t('cars.driverAge', { n: q.driverAge || 30 })}`,
      extra: h('div', { class: 'stack' }, sugg, partialBanner(res)),
      filters,
      toolbar: sortSelect([['price', 'sort.price'], ['group', 'sort.group'], ['rating', 'sort.rating'], ['seats', 'sort.seats']], state.sort, (v) => { state.sort = v; apply(); }),
      list: listBox,
    }));
    apply();
  });
}
