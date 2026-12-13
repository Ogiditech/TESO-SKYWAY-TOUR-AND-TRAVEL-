// OWNED BY AGENT 3 (Flights) — search (one-way / return / multi-city, nonstop + one-stop connections),
// price calendar, flight details and seat map.
// Supplier fan-out goes through ctx.search.fanOut (deadline-bounded, cached, coalesced; hard rule 3).
import { validation, notFound } from '../../core/errors.js';
import { AIRCRAFT, FARE_NAMES, CABINS, HUB_CODES, distanceKm } from './data.js';
import {
  now, parseCabin, parsePassengers, priceItinerary, fareInclusions, flightView, airports, getFlight,
  localDayStart, localIso, seatsLeftMany, activeSeatRows, sellableSeats, layoutSeats, seatFeeMinor,
} from './common.js';
import { allAirlineSuppliers } from './suppliers.js';

const DAY = 86_400_000;
const MAX_VIA_HUBS = 4; // connection hubs tried per slice (the least detour first)
const MIN_CONNECT_MS = 75 * 60_000;
const MAX_CONNECT_MS = 26 * 3_600_000; // > 24 h + minimum connection: a daily onward flight always fits, so every airport pair (all reach Dubai) is bookable
const OPTIONS_PER_SLICE = 12;
const MAX_RESULTS = 80;

// ------------------------------------------------------------------ query parsing

const LEG_RE = /^([A-Za-z]{3})[-:>]([A-Za-z]{3})[-:@](\d{4}-\d{2}-\d{2})$/;

/** Parse the requested slices: [{from, to, date}] */
export function parseSlices(q) {
  let slices = [];
  if (q.legs) {
    let raw = q.legs;
    if (typeof raw === 'string') {
      const s = raw.trim();
      if (s.startsWith('[')) {
        try { raw = JSON.parse(s); } catch { throw validation('legs must be JSON or FROM:TO:YYYY-MM-DD,...'); }
      } else {
        raw = s.split(/[,;|]/).filter(Boolean).map((x) => {
          const m = LEG_RE.exec(x.trim());
          if (!m) throw validation('legs must look like DXB:LHR:2027-01-10,LHR:JFK:2027-01-15');
          return { from: m[1], to: m[2], date: m[3] };
        });
      }
    }
    if (!Array.isArray(raw)) throw validation('legs must be a list');
    slices = raw.map((l) => ({ from: String(l.from || '').toUpperCase(), to: String(l.to || '').toUpperCase(), date: String(l.date || '') }));
  } else {
    const from = String(q.from || q.origin || '').toUpperCase();
    const to = String(q.to || q.destination || q.dest || '').toUpperCase();
    const date = String(q.date || q.departDate || q.departureDate || '');
    slices.push({ from, to, date });
    const ret = q.returnDate || q.return || q.inboundDate;
    if (ret) slices.push({ from: to, to: from, date: String(ret) });
  }
  if (slices.length < 1 || slices.length > 6) throw validation('Between 1 and 6 legs are allowed');
  return slices;
}

/**
 * Accept an IATA code, a city ('london', 'New York'), an airport name ('heathrow') or a picker label like
 * 'London — London Heathrow (LHR)'. A city with several airports resolves to its main one (listed first).
 */
export function resolveAirport(ap, input) {
  const raw = String(input ?? '').trim();
  if (!raw) return '';
  const up = raw.toUpperCase();
  if (ap.has(up)) return up;
  const code = /\(([A-Z]{3})\)/.exec(up)?.[1] || /^([A-Z]{3})\b/.exec(up)?.[1];
  if (code && ap.has(code)) return code;
  const norm = (x) => String(x).toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9 ]/g, ' ').replace(/\s+/g, ' ').trim();
  const q = norm(raw.split(/ — | - |,/)[0]);
  // Main airport first: hubs, then the order of the reference data (e.g. London → LHR before LGW).
  const rank = (c) => (HUB_CODES.includes(c) ? 0 : 1);
  const list = [...ap.values()].sort((x, y) => rank(x.code) - rank(y.code));
  return (list.find((a) => norm(a.city) === q) || list.find((a) => norm(a.name) === q)
    || list.find((a) => norm(a.city).startsWith(q)) || list.find((a) => norm(a.name).includes(q)))?.code || up;
}

function validateSlices(ctx, slices) {
  const ap = airports(ctx);
  for (const s of slices) { s.from = resolveAirport(ap, s.from); s.to = resolveAirport(ap, s.to); }
  const today = now(ctx) - DAY; // allow "today" in any timezone
  for (const s of slices) {
    if (!ap.has(s.from)) throw validation(`Unknown airport ${s.from || '(missing from)'}`);
    if (!ap.has(s.to)) throw validation(`Unknown airport ${s.to || '(missing to)'}`);
    if (s.from === s.to) throw validation('from and to must differ');
    const start = localDayStart(s.date, ap.get(s.from).tz_offset_min);
    if (start + DAY < today) throw validation('date is in the past');
    s.fromMs = start;
    s.toMs = start + DAY;
  }
}

/** Search legs sent to suppliers: every slice direct + via hubs (first hop that day, second hop up to +48 h). */
function supplierLegs(ctx, slices) {
  const routes = new Set(ctx.db.all('SELECT id FROM flt_routes').map((r) => r.id));
  const legs = [];
  const add = (from, to, fromMs, toMs) => {
    const key = `${from}-${to}-${fromMs}-${toMs}`;
    let i = legs.findIndex((l) => l.key === key);
    if (i < 0) { legs.push({ key, from, to, fromMs, toMs }); i = legs.length - 1; }
    return i;
  };
  const plan = slices.map((s) => {
    const direct = routes.has(`${s.from}-${s.to}`) ? add(s.from, s.to, s.fromMs, s.toMs) : null;
    const via = [];
    // Only the hubs with the smallest detour (and none at all when a non-stop exists on a short sector).
    const hubs = HUB_CODES
      .filter((h) => h !== s.from && h !== s.to && routes.has(`${s.from}-${h}`) && routes.has(`${h}-${s.to}`))
      .map((h) => ({ h, km: distanceKm(s.from, h) + distanceKm(h, s.to) }))
      .sort((a, b) => a.km - b.km)
      .slice(0, MAX_VIA_HUBS);
    for (const { h } of hubs) {
      via.push({ hub: h, first: add(s.from, h, s.fromMs, s.toMs), second: add(h, s.to, s.fromMs, s.toMs + 48 * 3_600_000) });
    }
    return { direct, via };
  });
  return { legs, plan };
}

// ------------------------------------------------------------------ merge (dedupe codeshares)

/** Merge offers from all airlines: one entry per (leg, operating flight); codeshare numbers collected. */
export function mergeOffers(all) {
  const byKey = new Map();
  for (const o of all) {
    const key = `${o.legIndex}|${o.flightId}`;
    let m = byKey.get(key);
    if (!m) {
      m = { legIndex: o.legIndex, flightId: o.flightId, flight: o.flight, seatsLeft: o.seatsLeft, marketing: [] };
      byKey.set(key, m);
    }
    if (!o.codeshare) { m.flight = o.flight; m.seatsLeft = o.seatsLeft; }
    if (!m.marketing.some((x) => x.airline === o.marketingAirline)) {
      m.marketing.push({ airline: o.marketingAirline, flightNo: o.marketingFlightNo, codeshare: !!o.codeshare });
    }
  }
  return [...byKey.values()].sort((a, b) => a.legIndex - b.legIndex || a.flight.depart_at - b.flight.depart_at);
}

// ------------------------------------------------------------------ itineraries

function segmentView(ctx, offer, cabin) {
  return {
    ...flightView(ctx, offer.flight),
    operatingAirline: offer.flight.airline,
    marketingCarriers: offer.marketing.sort((a, b) => Number(a.codeshare) - Number(b.codeshare)),
    seatsLeft: offer.seatsLeft?.[cabin] ?? 0,
    cabin,
  };
}

function buildSliceOptions(ctx, slice, plan, byLeg, cabin, pax, filters) {
  const opts = [];
  if (plan.direct != null) for (const o of byLeg.get(plan.direct) || []) opts.push([o]);
  for (const v of plan.via) {
    const firsts = byLeg.get(v.first) || [];
    const seconds = byLeg.get(v.second) || [];
    for (const a of firsts) {
      for (const b of seconds) {
        const gap = b.flight.depart_at - a.flight.arrive_at;
        if (gap >= MIN_CONNECT_MS && gap <= MAX_CONNECT_MS) opts.push([a, b]);
      }
    }
  }
  const ap = airports(ctx);
  const tz = ap.get(slice.from)?.tz_offset_min ?? 0;
  const out = [];
  for (const segs of opts) {
    const flights = segs.map((s) => s.flight);
    const first = flights[0], last = flights[flights.length - 1];
    const stops = segs.length - 1 + flights.reduce((a, f) => a + (f.stops || 0), 0);
    const durationMin = Math.round((last.arrive_at - first.depart_at) / 60_000);
    const airlinesSet = new Set(segs.flatMap((s) => [s.flight.airline, ...s.marketing.map((m) => m.airline)]));
    if (filters.maxStops != null && stops > filters.maxStops) continue;
    if (filters.maxDurationMin != null && durationMin > filters.maxDurationMin) continue;
    if (filters.airlines && ![...airlinesSet].some((a) => filters.airlines.has(a))) continue;
    if (filters.departAfter != null || filters.departBefore != null) {
      const hm = Number(localIso(first.depart_at, tz).slice(11, 13)) * 60 + Number(localIso(first.depart_at, tz).slice(14, 16));
      if (filters.departAfter != null && hm < filters.departAfter) continue;
      if (filters.departBefore != null && hm > filters.departBefore) continue;
    }
    const basic = priceItinerary(ctx, flights, 'Basic', cabin, pax);
    out.push({ segs, flights, stops, durationMin, basicMinor: basic.totalMinor, departAt: first.depart_at, arriveAt: last.arrive_at, airlines: [...new Set(flights.map((f) => f.airline))] });
  }
  out.sort((a, b) => a.basicMinor - b.basicMinor || a.durationMin - b.durationMin);
  // keep the cheapest options plus the fastest and the earliest so every sort has candidates
  const keep = new Set(out.slice(0, OPTIONS_PER_SLICE));
  [...out].sort((a, b) => a.durationMin - b.durationMin).slice(0, 4).forEach((o) => keep.add(o));
  [...out].sort((a, b) => a.departAt - b.departAt).slice(0, 4).forEach((o) => keep.add(o));
  [...out].filter((o) => o.stops === 0).slice(0, 6).forEach((o) => keep.add(o));
  return [...keep];
}

function combine(lists, cap = 400) {
  let acc = [[]];
  for (const list of lists) {
    const next = [];
    for (const a of acc) for (const o of list) {
      // multi-city / return sanity: a later slice must leave after the previous one lands
      const prev = a[a.length - 1];
      if (prev && o.departAt < prev.arriveAt + MIN_CONNECT_MS) continue;
      next.push([...a, o]);
      if (next.length >= cap) break;
    }
    acc = next;
  }
  return acc;
}

function itineraryView(ctx, sliceOpts, cabin, pax) {
  const flights = sliceOpts.flatMap((s) => s.flights);
  const segOffers = sliceOpts.flatMap((s) => s.segs);
  const seatsLeft = Math.min(...segOffers.map((o) => o.seatsLeft?.[cabin] ?? 0));
  const fares = FARE_NAMES.map((fare) => {
    const p = priceItinerary(ctx, flights, fare, cabin, pax);
    // Rate breakdown: airline rate + Teso Skyway consultancy (pct of the rate, flat minimum) + VAT on the consultancy.
    const consultancyMinor = ctx.money.feeFor('flights', p.totalMinor);
    const consultancyVatMinor = ctx.money.vatOn(consultancyMinor);
    return { fare, totalMinor: p.totalMinor, perPaxMinor: p.perPaxMinor, taxesMinor: p.taxesMinor, inclusions: fareInclusions(fare),
      seatsLeft, consultancyPct: ctx.money.feePctFor('flights'), consultancyMinor, consultancyVatMinor,
      payableMinor: p.totalMinor + consultancyMinor + consultancyVatMinor };
  });
  const flightIds = flights.map((f) => f.id);
  return {
    id: flightIds.join('+'),
    flightIds,
    currency: 'AED',
    priceMinor: fares[0].totalMinor,
    fares,
    cabin, passengers: pax, seatsLeft,
    stops: sliceOpts.reduce((a, s) => a + s.stops, 0),
    durationMin: sliceOpts.reduce((a, s) => a + s.durationMin, 0),
    departAt: sliceOpts[0].departAt,
    arriveAt: sliceOpts[sliceOpts.length - 1].arriveAt,
    airlines: [...new Set(sliceOpts.flatMap((s) => s.airlines))],
    slices: sliceOpts.map((s) => ({
      from: s.flights[0].origin, to: s.flights[s.flights.length - 1].dest, stops: s.stops, durationMin: s.durationMin,
      departAt: s.departAt, arriveAt: s.arriveAt, segments: s.segs.map((o) => segmentView(ctx, o, cabin)),
    })),
    holdParams: { flightIds, fare: 'Basic', passengers: pax, cabin },
  };
}

function hhmm(v) {
  if (v == null || v === '') return null;
  const m = /^(\d{1,2})(?::(\d{2}))?$/.exec(String(v));
  if (!m) throw validation('time filters must be HH:MM');
  return Number(m[1]) * 60 + Number(m[2] || 0);
}

function parseFilters(q) {
  const num = (v) => (v == null || v === '' ? null : Number(v));
  const f = {
    maxStops: num(q.maxStops ?? q.stops),
    maxDurationMin: num(q.maxDurationMin ?? q.maxDuration),
    maxPriceMinor: num(q.maxPriceMinor) ?? (q.maxPrice != null && q.maxPrice !== '' ? Math.round(Number(q.maxPrice) * 100) : null),
    airlines: q.airlines ? new Set(String(q.airlines).toUpperCase().split(',').map((s) => s.trim()).filter(Boolean)) : null,
    departAfter: hhmm(q.departAfter),
    departBefore: hhmm(q.departBefore),
  };
  for (const k of ['maxStops', 'maxDurationMin', 'maxPriceMinor']) if (f[k] != null && !Number.isFinite(f[k])) throw validation(`${k} must be a number`);
  return f;
}

const SORTS = {
  price: (a, b) => a.priceMinor - b.priceMinor || a.departAt - b.departAt,
  time: (a, b) => a.departAt - b.departAt || a.priceMinor - b.priceMinor,
  departure: (a, b) => a.departAt - b.departAt || a.priceMinor - b.priceMinor,
  arrival: (a, b) => a.arriveAt - b.arriveAt || a.priceMinor - b.priceMinor,
  stops: (a, b) => a.stops - b.stops || a.priceMinor - b.priceMinor,
  duration: (a, b) => a.durationMin - b.durationMin || a.priceMinor - b.priceMinor,
};

/**
 * Flight search.
 * q: from, to, date, returnDate? | legs (multi-city), passengers (1-9), cabin (economy|business),
 *    sort (price|time|stops|duration|arrival), order (asc|desc), filters: maxStops, airlines, departAfter, departBefore,
 *    maxPrice (AED) / maxPriceMinor, maxDurationMin
 * @returns {Promise<{results:any[], partial:boolean, suppliersFailed:string[], cachedAt:number, ...}>}
 */
export async function searchFlights(ctx, q = {}) {
  const slices = parseSlices(q);
  validateSlices(ctx, slices);
  const cabin = parseCabin(q.cabin);
  const pax = parsePassengers(q.passengers ?? q.adults ?? q.pax);
  const sortKey = String(q.sort || 'price').toLowerCase();
  if (!SORTS[sortKey]) throw validation('sort must be price, time, stops, duration or arrival');
  const filters = parseFilters(q);

  const { legs, plan } = supplierLegs(ctx, slices);
  const suppliers = allAirlineSuppliers(ctx);
  const key = `flights:${legs.map((l) => l.key).join('|')}:${cabin}:${pax}`;
  const query = { legs: legs.map(({ from, to, fromMs, toMs }) => ({ from, to, fromMs, toMs })), cabin, passengers: pax, at: now(ctx) };
  const fan = await ctx.search.fanOut({ key, suppliers, query, merge: mergeOffers });

  const at = now(ctx);
  const byLeg = new Map();
  for (const o of fan.results) {
    if (o.flight.depart_at <= at) continue;
    if (!byLeg.has(o.legIndex)) byLeg.set(o.legIndex, []);
    byLeg.get(o.legIndex).push(o);
  }
  const perSlice = slices.map((s, i) => buildSliceOptions(ctx, s, plan[i], byLeg, cabin, pax, i === 0 ? filters : { ...filters, departAfter: null, departBefore: null }));
  let results = combine(perSlice).map((c) => itineraryView(ctx, c, cabin, pax));
  if (filters.maxPriceMinor != null) results = results.filter((r) => r.priceMinor <= filters.maxPriceMinor);
  results.sort(SORTS[sortKey]);
  if (String(q.order || 'asc').toLowerCase() === 'desc') results.reverse();
  const total = results.length;
  results = results.slice(0, Math.min(MAX_RESULTS, Number(q.limit) || MAX_RESULTS));

  return {
    results,
    partial: fan.partial,
    suppliersFailed: fan.suppliersFailed,
    cachedAt: fan.cachedAt,
    cache: fan.cache,
    tookMs: fan.tookMs,
    total,
    tripType: q.legs ? 'multi-city' : slices.length === 2 ? 'return' : 'one-way',
    query: { slices: slices.map(({ from, to, date }) => ({ from, to, date })), cabin, passengers: pax, sort: sortKey },
    filtersAvailable: {
      airlines: [...new Set(results.flatMap((r) => r.airlines))],
      maxStops: results.reduce((a, r) => Math.max(a, r.stops), 0),
      priceRangeMinor: results.length ? [Math.min(...results.map((r) => r.priceMinor)), Math.max(...results.map((r) => r.priceMinor))] : null,
    },
  };
}

// ------------------------------------------------------------------ calendar

/**
 * Cheapest Basic fare per day (nonstop, seats available) for a route over a month.
 * q: from, to, month=YYYY-MM (default current month), cabin, passengers
 */
export async function priceCalendar(ctx, q = {}) {
  const from = resolveAirport(airports(ctx), q.from);
  const to = resolveAirport(airports(ctx), q.to);
  const ap = airports(ctx);
  if (!ap.has(from) || !ap.has(to) || from === to) throw validation('from and to must be known, different airports');
  const cabin = parseCabin(q.cabin);
  const pax = parsePassengers(q.passengers);
  const tz = ap.get(from).tz_offset_min;
  const month = q.month ? String(q.month) : localIso(now(ctx), tz).slice(0, 7);
  if (!/^\d{4}-\d{2}$/.test(month)) throw validation('month must be YYYY-MM');
  const startMs = localDayStart(`${month}-01`, tz);
  const [y, m] = month.split('-').map(Number);
  const daysInMonth = new Date(Date.UTC(y, m, 0)).getUTCDate();
  const endMs = startMs + daysInMonth * DAY;
  const key = `flights:calendar:${from}-${to}:${month}:${cabin}:${pax}`;
  const { value, cache } = await ctx.cache.wrap(key, () => {
    const at = now(ctx);
    const flights = ctx.db.all(`SELECT * FROM flt_flights WHERE origin = ? AND dest = ? AND depart_at >= ? AND depart_at < ? AND depart_at > ? AND status = 'scheduled'`,
      from, to, startMs, endMs, at);
    const left = seatsLeftMany(ctx, flights, at);
    const days = [];
    for (let d = 0; d < daysInMonth; d++) {
      days.push({ date: `${month}-${String(d + 1).padStart(2, '0')}`, minPriceMinor: null, flights: 0, airline: null, flightId: null });
    }
    for (const f of flights) {
      if ((left.get(f.id)?.[cabin] ?? 0) < pax) continue;
      const idx = Math.floor((f.depart_at - startMs) / DAY);
      const day = days[idx];
      if (!day) continue;
      const p = priceItinerary(ctx, [f], 'Basic', cabin, pax).totalMinor;
      day.flights++;
      if (day.minPriceMinor == null || p < day.minPriceMinor) { day.minPriceMinor = p; day.airline = f.airline; day.flightId = f.id; }
    }
    const priced = days.filter((d) => d.minPriceMinor != null).map((d) => d.minPriceMinor);
    const cheapest = priced.length ? Math.min(...priced) : null;
    for (const d of days) d.cheapest = cheapest != null && d.minPriceMinor === cheapest;
    return { from, to, month, cabin, passengers: pax, currency: 'AED', fare: 'Basic', days, cheapestMinor: cheapest, cachedAt: Date.now() };
  }, { ttlMs: 60_000, staleMs: 5 * 60_000 });
  return { ...value, cache };
}

// ------------------------------------------------------------------ details & seat map

export function flightDetails(ctx, flightId, q = {}) {
  const f = getFlight(ctx, flightId);
  if (!f) throw notFound('Flight');
  const pax = parsePassengers(q.passengers);
  const left = seatsLeftMany(ctx, [f]).get(f.id);
  const codeshares = ctx.db.all('SELECT airline, flight_no AS flightNo FROM flt_codeshares WHERE flight_id = ?', f.id);
  const fares = {};
  for (const cabin of CABINS) {
    if (!sellableSeats(f.aircraft, f.capacity).byCabin[cabin]) continue;
    fares[cabin] = FARE_NAMES.map((fare) => {
      const p = priceItinerary(ctx, [f], fare, cabin, pax);
      return { fare, totalMinor: p.totalMinor, perPaxMinor: p.perPaxMinor, taxesMinor: p.taxesMinor, inclusions: fareInclusions(fare) };
    });
  }
  return {
    ...flightView(ctx, f), aircraftName: AIRCRAFT[f.aircraft]?.name, capacity: f.capacity, seatsLeft: left, codeshares,
    passengers: pax, currency: 'AED', fares,
  };
}

/** Seat map: every sellable seat with state free | taken | held and type standard | extra_legroom | exit_row. */
export function seatMap(ctx, flightId, q = {}) {
  const f = getFlight(ctx, flightId);
  if (!f) throw notFound('Flight');
  const at = now(ctx);
  const active = new Map(activeSeatRows(ctx, f.id, at).map((r) => [r.seat, r.status]));
  const sellable = sellableSeats(f.aircraft, f.capacity).map;
  const wantCabin = q.cabin ? parseCabin(q.cabin) : null;
  const def = AIRCRAFT[f.aircraft];
  const cabins = [];
  for (const c of def.cabins) {
    if (wantCabin && c.cabin !== wantCabin) continue;
    const rows = new Map();
    for (const s of layoutSeats(f.aircraft)) {
      if (s.cabin !== c.cabin || s.row < c.fromRow || s.row > c.toRow) continue;
      const st = !sellable.has(s.seat) ? 'taken' : active.get(s.seat) === 'sold' ? 'taken' : active.get(s.seat) === 'held' ? 'held' : 'free';
      if (!rows.has(s.row)) rows.set(s.row, []);
      rows.get(s.row).push({
        seat: s.seat, letter: s.letter, block: s.block, type: s.type, state: st, window: s.window, aisle: s.aisle,
        blocked: !sellable.has(s.seat) || undefined,
        feeMinor: Object.fromEntries(FARE_NAMES.map((n) => [n, seatFeeMinor(n, s.type)])),
      });
    }
    cabins.push({ cabin: c.cabin, groups: c.groups, rows: [...rows.entries()].map(([row, seats]) => ({ row, exit: c.exitRows.includes(row), seats })) });
  }
  const all = cabins.flatMap((c) => c.rows.flatMap((r) => r.seats));
  return {
    flightId: f.id, flightNo: f.flight_no, aircraft: f.aircraft, aircraftName: def.name, status: f.status, cabins,
    counts: { free: all.filter((s) => s.state === 'free').length, held: all.filter((s) => s.state === 'held').length, taken: all.filter((s) => s.state === 'taken').length },
    legend: { states: ['free', 'taken', 'held'], types: ['standard', 'extra_legroom', 'exit_row'] },
    serverTime: at,
  };
}
