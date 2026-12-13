// OWNED BY AGENT 6 (CRUISES) — REST routes mounted at /api/cruises.
//   GET /search                       destination, month=YYYY-MM, minNights, maxNights (or length=3-7), port, line, guests, sort=price|date|length, order=asc|desc
//   GET /calendar                     cheapest price per month and per sailing date (same filters, no month)
//   GET /options                      destinations, departure ports, lines (for the search form)
//   GET /sailings/:id                 itinerary + categories + pricing breakdown (?guests=)
//   GET /sailings/:id/deckplan        cabins per deck with state free/held/sold (?guests= marks cabins too small)
//   GET /:id                          alias of /sailings/:id
import { validation, notFound } from '../../core/errors.js';
import { DESTINATIONS, DEPARTURE_PORTS, LINES, CATEGORIES, CATEGORY_LABEL } from './data.js';
import { suppliers } from './suppliers.js';
import * as repo from './repo.js';
import { priceCabin, paymentPlan, markupFor, cabinFareMinor } from './pricing.js';

const nowOf = (ctx) => (typeof ctx.now === 'function' ? ctx.now() : Date.now());

function norm(v) { return v == null ? '' : String(v).trim(); }
function intParam(v, name, min, max) {
  if (v == null || v === '') return null;
  const n = Number(v);
  if (!Number.isInteger(n) || n < min || n > max) throw validation(`${name} must be a whole number between ${min} and ${max}`);
  return n;
}

/** Parse + normalise search filters. */
export function parseQuery(q = {}, { allowMonth = true } = {}) {
  const out = {};
  const dest = norm(q.destination).toLowerCase();
  if (dest) {
    const d = Object.values(DESTINATIONS).find((x) => x.code === dest || x.name.toLowerCase() === dest || x.code.replace('-', ' ') === dest);
    if (!d) throw validation(`Unknown destination. Use one of: ${Object.keys(DESTINATIONS).join(', ')}`);
    out.destination = d.code;
  }
  if (allowMonth && norm(q.month)) {
    if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(norm(q.month))) throw validation('month must be YYYY-MM');
    out.month = norm(q.month);
  }
  let minN = intParam(q.minNights, 'minNights', 1, 30);
  let maxN = intParam(q.maxNights, 'maxNights', 1, 30);
  if (norm(q.length)) {
    const m = /^(\d{1,2})(?:\s*-\s*(\d{1,2}))?$/.exec(norm(q.length));
    if (!m) throw validation('length must look like 7 or 3-7');
    minN = Number(m[1]); maxN = Number(m[2] ?? m[1]);
  }
  if (minN != null && maxN != null && minN > maxN) throw validation('minNights must not exceed maxNights');
  if (minN != null) out.minNights = minN;
  if (maxN != null) out.maxNights = maxN;
  const port = norm(q.port || q.departurePort);
  if (port) {
    const up = port.toUpperCase();
    const code = DEPARTURE_PORTS.find((c) => c === up) || DEPARTURE_PORTS.find((c) => repo.portName(c).toLowerCase() === port.toLowerCase());
    if (!code) throw validation(`Unknown departure port. Use one of: ${DEPARTURE_PORTS.join(', ')}`);
    out.port = code;
  }
  const line = norm(q.line || q.cruiseLine);
  if (line) {
    const l = LINES.find((x) => x.code.toLowerCase() === line.toLowerCase() || x.supplier === line.toLowerCase() || x.name.toLowerCase() === line.toLowerCase() || x.id === line);
    if (!l) throw validation(`Unknown cruise line. Use one of: ${LINES.map((x) => x.code).join(', ')}`);
    out.lineId = l.id;
  }
  out.guests = intParam(q.guests, 'guests', 1, 8) ?? 2;
  return out;
}

/** Turn a supplier offer (net fares) into a priced result for `guests`. */
export function priceOffer(ctx, offer, guests, now) {
  const line = { code: offer.lineCode, gratuity_minor: offer.gratuityMinor };
  const sailingLike = { id: offer.sailingId, nights: offer.nights, port_tax_minor: offer.portTaxMinor, depart_at: offer.departAt, destination: offer.destination };
  const categories = CATEGORIES.map((cat) => {
    const c = offer.categories.find((x) => x.category === cat);
    if (!c) return null;
    if (!c.available || c.minFactor == null) {
      return { category: cat, label: CATEGORY_LABEL[cat], available: 0, fromPriceMinor: null };
    }
    const p = priceCabin(ctx, { sailing: sailingLike, line, category: cat, fareMinor: c.fareMinor, priceFactor: c.minFactor, guests, now });
    return { category: cat, label: CATEGORY_LABEL[cat], available: c.available, fromPriceMinor: p.totalMinor, depositFromMinor: p.depositMinor,
      perGuestFromMinor: Math.round(p.totalMinor / guests), breakdown: p.breakdown };
  }).filter(Boolean);
  const priced = categories.filter((c) => c.fromPriceMinor != null);
  const from = priced.length ? Math.min(...priced.map((c) => c.fromPriceMinor)) : null;
  const plan = from != null ? paymentPlan({ totalMinor: from, departAt: offer.departAt, now }) : null;
  return {
    sailingId: offer.sailingId, line: { id: offer.lineId, code: offer.lineCode, name: offer.lineName }, supplier: offer.supplier,
    ship: { id: offer.shipId, name: offer.shipName }, route: { code: offer.routeCode, name: offer.routeName },
    destination: { code: offer.destination, name: repo.destName(offer.destination) },
    departurePort: { code: offer.departurePort, name: repo.portName(offer.departurePort) },
    departAt: offer.departAt, returnAt: offer.returnAt, nights: offer.nights, ports: offer.ports,
    guests, fromPriceMinor: from, depositFromMinor: plan?.depositMinor ?? null, finalDueAt: plan?.finalDueAt ?? null,
    fullPaymentNow: plan?.fullPaymentNow ?? null, categories, soldOut: from == null, currency: 'AED',
  };
}

/** Fan out to cruise-line suppliers (deadline-bounded, cached) and price the results. */
export async function runSearch(ctx, query) {
  const chosen = suppliers.filter((s) => !query.lineId || s.line.id === query.lineId).map((s) => ctx.suppliers?.get?.(s.name) || s);
  const supplierQuery = { destination: query.destination, month: query.month, minNights: query.minNights, maxNights: query.maxNights, port: query.port, guests: query.guests };
  const key = `cruises:${JSON.stringify([supplierQuery, query.lineId || null])}`;
  let res;
  if (ctx.search?.fanOut) {
    res = await ctx.search.fanOut({ key, suppliers: chosen, query: supplierQuery });
  } else {
    const got = await Promise.allSettled(chosen.map((s) => s.search(supplierQuery)));
    res = { results: got.flatMap((g) => (g.status === 'fulfilled' ? g.value : [])), partial: got.some((g) => g.status !== 'fulfilled'),
      suppliersFailed: chosen.filter((_, i) => got[i].status !== 'fulfilled').map((s) => s.name), cachedAt: Date.now(), cache: 'none' };
  }
  const now = nowOf(ctx);
  const seen = new Set();
  const results = [];
  for (const o of res.results || []) {
    if (seen.has(o.sailingId) || o.departAt <= now) continue; // dedupe; cached entries may age past departure
    seen.add(o.sailingId);
    results.push(priceOffer(ctx, o, query.guests, now));
  }
  return { results, partial: !!res.partial, suppliersFailed: res.suppliersFailed || [], cachedAt: res.cachedAt ?? null, cache: res.cache };
}

function sortResults(results, sort = 'price', order = 'asc') {
  const dir = order === 'desc' ? -1 : 1;
  const by = {
    price: (a, b) => ((a.fromPriceMinor ?? Infinity) - (b.fromPriceMinor ?? Infinity)) || (a.departAt - b.departAt),
    date: (a, b) => (a.departAt - b.departAt) || ((a.fromPriceMinor ?? Infinity) - (b.fromPriceMinor ?? Infinity)),
    length: (a, b) => (a.nights - b.nights) || ((a.fromPriceMinor ?? Infinity) - (b.fromPriceMinor ?? Infinity)),
  }[sort];
  if (!by) throw validation('sort must be price, date or length');
  return results.sort((a, b) => {
    if (a.soldOut !== b.soldOut) return a.soldOut ? 1 : -1; // sold-out sailings always last
    return dir * by(a, b);
  });
}

/** Sailing details with per-category pricing for `guests`. */
export function sailingDetails(ctx, id, guests = 2) {
  const { db } = ctx;
  const s = repo.sailing(db, id);
  if (!s) throw notFound('Sailing');
  const now = nowOf(ctx);
  const line = repo.line(db, s.line_id);
  const ship = repo.ship(db, s.ship_id);
  const avail = repo.availability(db, [s.id], { guests, now }).get(s.id) || new Map();
  const totals = new Map(db.all('SELECT category, COUNT(*) AS n, MIN(size_m2) AS smin, MAX(size_m2) AS smax, MAX(max_guests) AS gmax FROM crz_cabins WHERE ship_id = ? GROUP BY category', s.ship_id).map((r) => [r.category, r]));
  const categories = CATEGORIES.map((cat) => {
    const fareMinor = repo.fare(db, s.id, cat);
    const t = totals.get(cat);
    if (fareMinor == null || !t) return null;
    const a = avail.get(cat);
    const p = a ? priceCabin(ctx, { sailing: s, line, category: cat, fareMinor, priceFactor: a.minFactor, guests, now }) : null;
    return {
      category: cat, label: CATEGORY_LABEL[cat], cabins: t.n, available: a?.free ?? 0, sizeM2: { min: t.smin, max: t.smax }, maxGuests: t.gmax,
      fromPriceMinor: p?.totalMinor ?? null, depositMinor: p?.depositMinor ?? null, balanceMinor: p?.balanceMinor ?? null,
      finalDueAt: p?.finalDueAt ?? null, fullPaymentNow: p?.fullPaymentNow ?? null, breakdown: p?.breakdown ?? null,
    };
  }).filter(Boolean);
  const plan = paymentPlan({ totalMinor: 0, departAt: s.depart_at, now });
  return {
    sailingId: s.id, status: s.status, line: { id: line.id, code: line.code, name: line.name, color: line.color },
    ship: { id: ship.id, name: ship.name, built: ship.built, tonnage: ship.tonnage }, route: { code: s.route_code, name: s.route_name },
    destination: { code: s.destination, name: repo.destName(s.destination) }, departurePort: { code: s.departure_port, name: repo.portName(s.departure_port) },
    departAt: s.depart_at, returnAt: s.return_at, nights: s.nights, itinerary: repo.itinerary(s), itineraryVersion: s.version,
    guests, categories, currency: 'AED',
    paymentTerms: plan.fullPaymentNow
      ? { fullPaymentNow: true, finalDueAt: null, text: 'Departure is less than 90 days away: full payment is taken at booking.' }
      : { fullPaymentNow: false, depositRate: 0.2, finalDueAt: plan.finalDueAt, text: '20% deposit now; the balance is charged automatically 90 days before departure.' },
    priceIncludes: ['cabin fare', 'port taxes (per guest)', 'gratuities (per guest per night)'],
  };
}

/** Deck plan with live cabin state (expired holds are free). */
export function deckPlan(ctx, id, guests = null) {
  const { db } = ctx;
  const s = repo.sailing(db, id);
  if (!s) throw notFound('Sailing');
  const now = nowOf(ctx);
  const ship = repo.ship(db, s.ship_id);
  const line = repo.line(db, s.line_id);
  const fares = Object.fromEntries(db.all('SELECT category, fare_minor FROM crz_sailing_prices WHERE sailing_id = ?', s.id).map((r) => [r.category, r.fare_minor]));
  const deckNames = Object.fromEntries(JSON.parse(ship.decks_json || '[]').map((d) => [d.deck, d.name]));
  const g = guests || 2;
  const decks = new Map();
  for (const c of repo.deckCabins(db, s, now)) {
    const state = s.status !== 'scheduled' ? 'sold' : (c.hstate === 'sold' ? 'sold' : c.hstate === 'held' ? 'held' : 'free');
    if (!decks.has(c.deck)) decks.set(c.deck, []);
    const fits = c.max_guests >= g;
    let priceMinor = null;
    if (fits && fares[c.category] != null) {
      const fare = cabinFareMinor({ fareMinor: fares[c.category], priceFactor: c.price_factor, guests: g, nights: s.nights });
      priceMinor = fare + Math.max(0, markupFor(ctx, { baseMinor: fare, meta: { sailingId: s.id, line: line.code, destination: s.destination, category: c.category, nights: s.nights, guests: g } }))
        + s.port_tax_minor * g + line.gratuity_minor * g * s.nights;
    }
    decks.get(c.deck).push({ cabinId: c.id, number: c.number, deck: c.deck, position: c.position, side: c.side, category: c.category,
      sizeM2: c.size_m2, maxGuests: c.max_guests, state, fitsGuests: fits, totalPriceMinor: priceMinor });
  }
  const out = [...decks.entries()].sort((a, b) => a[0] - b[0]).map(([deck, cabins]) => ({
    deck, name: deckNames[deck] || `Deck ${deck}`, cabins,
    counts: { free: cabins.filter((x) => x.state === 'free').length, held: cabins.filter((x) => x.state === 'held').length, sold: cabins.filter((x) => x.state === 'sold').length },
  }));
  return { sailingId: s.id, status: s.status, ship: { id: ship.id, name: ship.name }, guests: g, serverTime: now, decks: out, currency: 'AED' };
}

function maybeRateLimit(ctx) {
  try {
    const mw = ctx.security?.rateLimit?.({ name: 'search', windowMs: 60_000, max: 600 });
    return typeof mw === 'function' ? [mw] : [];
  } catch { return []; }
}

export function routes(router, ctx) {
  const limit = maybeRateLimit(ctx);

  router.get('/search', ...limit, async (req, res) => {
    const q = parseQuery(req.query);
    const r = await runSearch(ctx, q);
    res.json({ ...r, results: sortResults(r.results, norm(req.query.sort) || 'price', norm(req.query.order) || 'asc'), query: q, count: r.results.length });
  });

  router.get('/calendar', ...limit, async (req, res) => {
    const q = parseQuery(req.query, { allowMonth: false });
    const r = await runSearch(ctx, q);
    const months = new Map(); const dates = new Map(); const counts = new Map();
    for (const x of r.results) {
      if (x.fromPriceMinor == null) continue;
      const date = new Date(x.departAt).toISOString().slice(0, 10);
      const month = date.slice(0, 7);
      const entry = { fromPriceMinor: x.fromPriceMinor, sailingId: x.sailingId, departAt: x.departAt, nights: x.nights, ship: x.ship.name, line: x.line.code };
      counts.set(month, (counts.get(month) || 0) + 1);
      if (!months.has(month) || months.get(month).fromPriceMinor > x.fromPriceMinor) months.set(month, { month, ...entry });
      if (!dates.has(date) || dates.get(date).fromPriceMinor > x.fromPriceMinor) dates.set(date, { date, ...entry });
    }
    const monthList = [...months.values()].sort((a, b) => a.month.localeCompare(b.month));
    const cheapest = monthList.length ? Math.min(...monthList.map((m) => m.fromPriceMinor)) : null;
    res.json({
      query: q, currency: 'AED', partial: r.partial, suppliersFailed: r.suppliersFailed,
      months: monthList.map((m) => ({ ...m, sailings: counts.get(m.month), cheapest: m.fromPriceMinor === cheapest })),
      dates: [...dates.values()].sort((a, b) => a.date.localeCompare(b.date)),
    });
  });

  router.get('/options', (_req, res) => {
    res.json({
      destinations: Object.values(DESTINATIONS).map((d) => ({ code: d.code, name: d.name, ar: d.ar })),
      departurePorts: DEPARTURE_PORTS.map((c) => ({ code: c, name: repo.portName(c) })),
      lines: LINES.map((l) => ({ code: l.code, name: l.name, supplier: l.supplier })),
      categories: CATEGORIES.map((c) => ({ code: c, label: CATEGORY_LABEL[c] })),
      lengths: [{ label: '3–5 nights', minNights: 3, maxNights: 5 }, { label: '6–9 nights', minNights: 6, maxNights: 9 }, { label: '10–14 nights', minNights: 10, maxNights: 14 }],
      sorts: ['price', 'date', 'length'],
    });
  });

  const guestsOf = (req) => intParam(req.query.guests, 'guests', 1, 8) ?? 2;
  router.get('/sailings/:id', (req, res) => { res.json(sailingDetails(ctx, req.params.id, guestsOf(req))); });
  router.get('/sailings/:id/deckplan', (req, res) => { res.json(deckPlan(ctx, req.params.id, intParam(req.query.guests, 'guests', 1, 8))); });
  router.get('/:id', (req, res) => { res.json(sailingDetails(ctx, req.params.id, guestsOf(req))); });
}
