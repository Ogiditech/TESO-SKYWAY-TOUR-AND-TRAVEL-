// OWNED BY AGENT 2 — Screen 2: flight results (filters, sort, price calendar, fare families, seat map, add to basket).
import { h, mount, money, fmtTime, fmtDate, fmtDuration, modal, pick, addDays } from '../ui.js';
import { get, listOf } from '../api.js';
import { t } from '../i18n.js';
import { navigate } from '../router.js';
import { search, partialBanner, resultsLayout, sortSelect, lazyList, checkGroup, rangeFilter, calendarStrip, runSearch } from '../results.js';
import { seatPicker } from '../seatmap.js';
import { addToBasket } from '../basket.js';

export const FARES = ['Basic', 'Standard', 'Flex'];

/** URL query → flights API query (kept in one place so it can follow the flights module's names). */
export function apiQuery(q) {
  const passengers = Math.max(1, Number(q.adults || 1) + Number(q.children || 0));
  const out = {
    from: q.from, to: q.to, date: q.date, returnDate: q.returnDate || undefined, cabin: q.cabin || 'economy',
    passengers, adults: q.adults, children: q.children, infants: q.infants,
    tripType: q.tripType || (q.returnDate ? 'return' : 'oneway'),
  };
  if (q.tripType === 'multicity' && q.from2 && q.to2 && q.date2) {
    out.legs = JSON.stringify([{ from: q.from, to: q.to, date: q.date }, { from: q.from2.toUpperCase(), to: q.to2.toUpperCase(), date: q.date2 }]);
  }
  return out;
}

/** Normalise one search result into { id, segments, fares[], priceMinor, stops, durationMin, departAt, arriveAt, airlines } */
export function normFlight(r) {
  let segments = Array.isArray(r.slices) ? r.slices.flatMap((sl) => sl.segments || []) : (r.flights || r.segments || r.legs || r.itinerary || null);
  if (Array.isArray(segments) && segments.length && Array.isArray(segments[0]?.flights)) segments = segments.flatMap((l) => l.flights);
  if (!Array.isArray(segments) || !segments.length) segments = [r.flight || r];
  let fares = r.fares || r.fareFamilies || r.prices || null;
  if (fares && !Array.isArray(fares)) fares = Object.entries(fares).map(([name, f]) => ({ name, ...(typeof f === 'object' ? f : { totalMinor: f }) }));
  if (!fares || !fares.length) fares = [{ name: r.fare || 'Standard', totalMinor: pick(r, 'totalMinor', 'priceMinor', 'price.totalMinor') }];
  fares = fares.map((f) => ({
    name: f.name || f.fare || f.family || f.code || 'Standard',
    totalMinor: pick(f, 'totalMinor', 'priceMinor', 'price.totalMinor', 'amountMinor'),
    perPaxMinor: pick(f, 'perPaxMinor', 'perPassengerMinor'),
    taxesMinor: pick(f, 'taxesMinor'),
    inclusions: f.inclusions || f.includes || {},
    seatsLeft: pick(f, 'seatsLeft', 'available', 'remaining'),
    fareId: pick(f, 'fareId', 'id', 'offerId'),
    seatFeeMinor: f.seatFeeMinor || null,
    soldOut: !!(f.soldOut || f.available === 0 || f.seatsLeft === 0),
    consultancyPct: f.consultancyPct ?? null, consultancyMinor: f.consultancyMinor ?? null,
    consultancyVatMinor: f.consultancyVatMinor ?? null, payableMinor: f.payableMinor ?? null,
  })).sort((a, b) => FARES.indexOf(a.name) - FARES.indexOf(b.name));
  const priced = fares.filter((f) => f.totalMinor != null && !f.soldOut);
  const first = segments[0] || {}, last = segments[segments.length - 1] || {};
  const departAt = pick(r, 'departAt') ?? pick(first, 'departAt', 'departureAt', 'depart');
  const arriveAt = pick(r, 'arriveAt') ?? pick(last, 'arriveAt', 'arrivalAt', 'arrive');
  const stops = r.stops ?? (segments.length - 1 + segments.reduce((a, s) => a + (Number(s.stops) || 0), 0));
  return {
    id: pick(r, 'offerId', 'id', 'flightId') ?? first.flightId,
    raw: r, segments, fares,
    priceMinor: priced.length ? Math.min(...priced.map((f) => f.totalMinor)) : null,
    stops: Number(stops) || 0,
    durationMin: pick(r, 'durationMin', 'totalDurationMin') ?? (segments.reduce((a, s) => a + (Number(s.durationMin) || 0), 0) || (arriveAt && departAt ? Math.round((arriveAt - departAt) / 60000) : null)),
    departAt, arriveAt,
    airlines: [...new Set(segments.map((s) => s.airlineName || s.airline).filter(Boolean))],
    seatsLeft: pick(r, 'seatsLeft'),
    holdParams: r.holdParams || null,
  };
}

const hourOf = (ms, local) => { if (local) return Number(String(local).slice(11, 13)); const d = new Date(ms); return d.getHours(); };
const bucket = (hr) => (hr < 6 ? 'night' : hr < 12 ? 'morning' : hr < 18 ? 'afternoon' : 'evening');
const localTime = (iso, ms) => (iso && /T\d\d:\d\d/.test(iso) ? iso.slice(11, 16) : fmtTime(ms));

export function segmentLine(s) {
  const seats = s.seatsLeft ?? null;
  return h('div', { class: 'seg' },
    h('div', { class: 'row small' }, h('strong', null, t('flights.flightNo') + ' ' + (s.flightNo || '')),
      seats != null ? h('span', { class: 'chip ' + (seats < 10 ? 'warn-text' : '') }, seats < 10 ? t('flights.seatsLeft', { n: seats }) : t('flights.seatsAvail', { n: seats })) : null),
    h('div', { class: 'seg-times' },
      h('span', { class: 'small muted' }, t('flights.departs') + ' '), h('strong', null, localTime(s.departLocal, s.departAt)), ' ', h('span', null, s.from || s.origin || ''),
      h('span', { class: 'seg-arrow', 'aria-hidden': 'true' }, ' → '), h('span', { class: 'sr-only' }, t('flights.to')),
      h('span', { class: 'small muted' }, t('flights.arrives') + ' '), h('strong', null, localTime(s.arriveLocal, s.arriveAt)), ' ', h('span', null, s.to || s.dest || '')),
    h('div', { class: 'small muted' }, [s.airlineName || s.airline, fmtDate(s.departLocal || s.departAt, { weekday: 'short', day: 'numeric', month: 'short' }), fmtDuration(s.durationMin), s.stops ? t('flights.stopsN', { n: s.stops }) + (s.via ? ' (' + s.via + ')' : '') : null].filter(Boolean).join(' · ')));
}

/** Airline rate + consultancy % + VAT on consultancy = total payable (all AED minor, shown in the chosen currency). */
export function rateBreakdown(x) {
  if (!x || x.consultancyMinor == null) return null;
  const row = (label, v, strong) => h('div', { class: 'row between' }, h('span', null, label), strong ? h('strong', null, money(v)) : h('span', null, money(v)));
  return h('div', { class: 'rate-breakdown small', 'aria-label': t('rate.breakdown') },
    row(t('rate.airline'), x.totalMinor),
    row(t('rate.consultancy', { pct: x.consultancyPct }), x.consultancyMinor),
    row(t('rate.vat'), x.consultancyVatMinor),
    row(t('rate.payable'), x.payableMinor, true));
}

export function inclusionsList(inc) {
  if (!inc || !Object.keys(inc).length) return null;
  const li = [];
  if (inc.cabinBagKg != null) li.push(t('fare.cabinBag', { kg: inc.cabinBagKg }));
  if (inc.checkedBags != null) li.push(inc.checkedBags ? t('fare.checkedBags', { n: inc.checkedBags, kg: inc.checkedBagKg || '' }) : t('fare.noCheckedBag'));
  if (inc.seatChoice) li.push(t('fare.seat.' + inc.seatChoice));
  if (inc.changes) li.push(inc.changes === 'fee' ? t('fare.changes.fee', { fee: inc.changeFeeAed ?? '' }) : t('fare.changes.' + inc.changes));
  if (inc.refund) li.push(inc.refund === 'fee' ? t('fare.refund.fee', { fee: inc.refundFeeAed ?? '' }) : t('fare.refund.' + inc.refund));
  if (inc.miles) li.push(t('fare.miles', { n: inc.miles }));
  if (!li.length) for (const [k, v] of Object.entries(inc)) li.push(`${k}: ${v}`);
  return h('ul', { class: 'inclusions small' }, li.map((x) => h('li', null, x)));
}

/** Fare + seat modal; resolves when added. linked: { onAdded(item) } */
export function openFareModal(f, q, { onAdded, preselectFare } = {}) {
  const passengers = Math.max(1, Number(q.adults || 1) + Number(q.children || 0));
  let fare = preselectFare || f.fares.find((x) => x.name === 'Standard' && !x.soldOut)?.name || f.fares.find((x) => !x.soldOut)?.name;
  const seats = {}; // flightId -> [ids]
  const body = h('div', { class: 'stack' });
  const dlg = modal(t('flights.chooseFare'), body);

  function render() {
    const fareObj = f.fares.find((x) => x.name === fare);
    const addBtn = h('button', { class: 'btn btn-primary btn-block', type: 'button' }, t('basket.add'));
    addBtn.addEventListener('click', async () => {
      const seatIds = f.segments.map((s) => seats[s.flightId || s.id] || []);
      const allSeats = seatIds.flat();
      const params = {
        ...(f.holdParams || {}), flightIds: f.holdParams?.flightIds || f.segments.map((s) => s.flightId || s.id),
        fare, cabin: f.holdParams?.cabin || q.cabin || 'economy', passengers: f.holdParams?.passengers || passengers,
        seats: allSeats.length ? (f.segments.length > 1 ? Object.fromEntries(f.segments.map((s, i) => [s.flightId || s.id, seatIds[i]])) : allSeats) : undefined,
      };
      const item = await addToBasket('flights', params, { button: addBtn });
      if (item) { dlg.close(); onAdded?.(item); }
    });
    mount(body,
      h('div', { class: 'card flat' }, f.segments.map(segmentLine)),
      h('fieldset', { class: 'fare-families' }, h('legend', null, t('flights.fareFamily')),
        h('div', { class: 'grid grid-3' }, f.fares.map((x) => {
          const id = 'fare-' + x.name;
          return h('label', { class: 'fare-card card' + (x.name === fare ? ' selected' : '') + (x.soldOut ? ' disabled' : ''), for: id },
            h('div', { class: 'row between' },
              h('span', { class: 'row' }, h('input', { type: 'radio', name: 'fare', id, value: x.name, checked: x.name === fare, disabled: x.soldOut, onchange: () => { fare = x.name; render(); } }),
                h('strong', null, t('fare.' + x.name.toLowerCase()) || x.name)),
              h('span', { class: 'price' }, x.soldOut ? t('flights.soldOut') : money(x.totalMinor))),
            x.perPaxMinor ? h('div', { class: 'small muted' }, t('flights.perPax', { price: money(x.perPaxMinor) })) : null,
            x.seatsLeft != null && x.seatsLeft < 10 ? h('div', { class: 'small warn-text' }, t('flights.seatsLeft', { n: x.seatsLeft })) : null,
            x.soldOut ? null : rateBreakdown(x),
            inclusionsList(x.inclusions));
        }))),
      h('details', { class: 'card flat seat-details', open: true },
        h('summary', null, h('strong', null, t('seat.choose')), ' ', h('span', { class: 'small muted' }, t('seat.optional'))),
        f.segments.map((s) => h('div', { class: 'stack' },
          f.segments.length > 1 ? h('h3', null, `${s.from || ''} → ${s.to || ''} · ${s.flightNo || ''}`) : null,
          seatPicker({
            flightId: s.flightId || s.id, count: passengers, fare, cabin: q.cabin || 'economy',
            label: t('seat.mapFor', { flight: s.flightNo || '' }),
            seatFee: (seat) => (seat.feeMinor && typeof seat.feeMinor === 'object' ? seat.feeMinor[fare] ?? null : fareObj?.seatFeeMinor ? fareObj.seatFeeMinor[seat.type] ?? seat.feeMinor : seat.feeMinor),
            onChange: (ids) => { seats[s.flightId || s.id] = ids; },
          })))),
      h('p', { class: 'small muted' }, t('flights.holdNote')),
      addBtn);
  }
  render();
}

export default async function flightsView(el, { query }) {
  const q = { ...query };
  const state = { sort: 'price', stops: new Set(), airlines: new Set(), times: new Set(), maxPrice: null };
  if (!q.from || !q.to || !q.date) { navigate('/', { tab: 'flights' }); return; }

  await runSearch(el, async () => {
    const [res, cal] = await Promise.all([search('flights', apiQuery(q)), loadCalendar(q)]);
    const all = res.results.map(normFlight).filter((f) => f.id != null);
    const prices = all.map((f) => f.priceMinor).filter((p) => p != null);
    const maxP = prices.length ? Math.max(...prices) : 0;
    const minP = prices.length ? Math.min(...prices) : 0;
    state.maxPrice = maxP;
    const listBox = h('div');
    const airlines = [...new Set(all.flatMap((f) => f.airlines))].sort();

    function apply() {
      let list = all.filter((f) => {
        const sb = f.stops >= 2 ? '2' : String(f.stops);
        if (state.stops.size && !state.stops.has(sb)) return false;
        if (state.airlines.size && !f.airlines.some((a) => state.airlines.has(a))) return false;
        if (state.times.size && !state.times.has(bucket(hourOf(f.departAt, f.segments[0]?.departLocal)))) return false;
        if (state.maxPrice != null && f.priceMinor != null && f.priceMinor > state.maxPrice) return false;
        return true;
      });
      const by = {
        price: (a, b) => (a.priceMinor ?? 1e15) - (b.priceMinor ?? 1e15),
        time: (a, b) => (a.departAt ?? 0) - (b.departAt ?? 0),
        stops: (a, b) => a.stops - b.stops || (a.priceMinor ?? 0) - (b.priceMinor ?? 0),
        duration: (a, b) => (a.durationMin ?? 1e9) - (b.durationMin ?? 1e9),
      }[state.sort];
      list = [...list].sort(by);
      mount(listBox, lazyList(list, (f) => card(f), { emptyText: all.length ? t('results.noneFiltered') : t('flights.none') }));
    }

    function card(f) {
      const btn = h('button', { class: 'btn btn-primary', type: 'button', onclick: () => openFareModal(f, q) }, t('flights.select'));
      return h('article', { class: 'card result-card', 'aria-label': `${f.airlines.join(', ')} ${f.segments[0]?.from || ''} ${f.segments[f.segments.length - 1]?.to || ''}` },
        h('div', { class: 'result-main' }, f.segments.map(segmentLine)),
        h('div', { class: 'result-side' },
          h('div', { class: 'small muted' }, f.stops ? t('flights.stopsN', { n: f.stops }) : t('flights.nonstop'), ' · ', fmtDuration(f.durationMin)),
          h('div', { class: 'row small fare-chips' }, f.fares.map((x) => h('span', { class: 'chip' }, `${t('fare.' + x.name.toLowerCase())} ${x.soldOut ? '✕' : money(x.totalMinor)}`))),
          h('div', null, h('span', { class: 'small muted' }, t('results.from') + ' '), h('span', { class: 'price' }, money(f.priceMinor))),
          h('div', { class: 'small muted' }, t('flights.totalFor', { n: Math.max(1, Number(q.adults || 1) + Number(q.children || 0)) })),
          rateBreakdown(f.fares.find((x) => !x.soldOut && x.totalMinor === f.priceMinor)),
          btn));
    }

    const filters = h('div', null,
      checkGroup(t('flights.stops'), [['0', t('flights.nonstop')], ['1', t('flights.stopsN', { n: 1 })], ['2', t('flights.stops2')]], state.stops, apply),
      airlines.length ? checkGroup(t('flights.airline'), airlines.map((a) => [a, a]), state.airlines, apply) : null,
      checkGroup(t('flights.departTime'), ['morning', 'afternoon', 'evening', 'night'].map((b) => [b, t('time.' + b)]), state.times, apply),
      maxP > minP ? rangeFilter(t('results.maxPrice'), { min: minP, max: maxP, step: 100, value: maxP, format: (v) => money(v), onchange: (v) => { state.maxPrice = v; apply(); } }) : null);

    const strip = calendarStrip(cal, q.date, (d) => navigate('/flights', { ...q, date: d, returnDate: q.returnDate && q.returnDate < d ? addDays(d, 3) : q.returnDate }), { label: t('flights.calendar') });
    mount(el, resultsLayout({
      title: t('flights.heading', { from: q.from, to: q.to }),
      subtitle: [fmtDate(q.date), q.returnDate ? t('flights.returning', { date: fmtDate(q.returnDate) }) : null, t('cabin.' + (q.cabin || 'economy'))].filter(Boolean).join(' · '),
      extra: h('div', { class: 'stack' }, strip, partialBanner(res)),
      filters,
      toolbar: sortSelect([['price', 'sort.price'], ['time', 'sort.departure'], ['stops', 'sort.stops'], ['duration', 'sort.duration']], state.sort, (v) => { state.sort = v; apply(); }),
      list: listBox,
    }));
    apply();
  });
}

/** Price calendar around the selected date: GET /api/flights/calendar → [{date, minPriceMinor}] */
export async function loadCalendar(q) {
  const from = addDays(q.date, -3), to = addDays(q.date, 3);
  try {
    const data = await get('/api/flights/calendar', { from: q.from, to: q.to, origin: q.from, dest: q.to, start: from, end: to, startDate: from, endDate: to, month: q.date.slice(0, 7), cabin: q.cabin, passengers: Math.max(1, Number(q.adults || 1) + Number(q.children || 0)) }, { timeoutMs: 6000 });
    const days = listOf(data, 'days', 'calendar', 'prices').map((d) => ({ date: d.date || d.day, priceMinor: pick(d, 'minPriceMinor', 'priceMinor', 'lowestMinor', 'fromMinor', 'minMinor') ?? null, available: d.available }));
    const byDate = new Map(days.map((d) => [d.date, d]));
    const out = [];
    for (let i = -3; i <= 3; i++) { const d = addDays(q.date, i); out.push(byDate.get(d) || { date: d, priceMinor: null, available: true }); }
    return out.filter((d) => d.date >= new Date().toISOString().slice(0, 10));
  } catch { return []; }
}
