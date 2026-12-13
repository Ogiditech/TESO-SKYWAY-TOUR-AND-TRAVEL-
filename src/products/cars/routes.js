// OWNED BY AGENT 5 (Cars) — REST routes mounted at /api/cars.
//   GET /api/cars/search     pickUp, dropOff?, pickUpAt|pickUpDate+pickUpTime, dropOffAt|dropOffDate+dropOffTime, driverAge,
//                            group?, company?, transmission?, minSeats?, maxPrice?, sort=price|group|company|rating
//   GET /api/cars/suggest    flightId | (arrivalAirport & arrivalAt), days? | dropOffAt?, driverAge?
//   GET /api/cars/locations  q? → branches grouped by location (autocomplete)
//   GET /api/cars/groups, /api/cars/extras, /api/cars/companies
//   GET /api/cars/:offerId   re-quote one offer (details), with extras=gps,child_seat
import { validation, notFound } from '../../core/errors.js';
import { GROUPS, EXTRAS, FEES, WHAT_TO_BRING } from './data.js';
import { resolveLocation, validateDriverAge, normalizeExtras, resolveRental, offerShape, branchAvailability, allGroups } from './quote.js';
import { supplierFor } from './suppliers.js';
import { parseDateTime, validateTimes, ARRIVAL_BUFFER_MS, DAY_MS } from './util.js';

const SORTS = {
  price: (a, b) => a.totalMinor - b.totalMinor || a.group.rank - b.group.rank,
  group: (a, b) => a.group.rank - b.group.rank || a.totalMinor - b.totalMinor,
  company: (a, b) => a.company.name.localeCompare(b.company.name) || a.totalMinor - b.totalMinor,
  rating: (a, b) => b.company.rating - a.company.rating || a.totalMinor - b.totalMinor,
};

/** Shared by /search and /suggest. */
export async function searchCars(ctx, q) {
  const now = ctx.now();
  const pickUpAt = parseDateTime(q.pickUpAt, q.pickUpDate, q.pickUpTime);
  const dropOffAt = parseDateTime(q.dropOffAt, q.dropOffDate, q.dropOffTime);
  validateTimes(pickUpAt, dropOffAt, now);
  const driverAge = validateDriverAge(q.driverAge);
  if (!q.pickUp) throw validation('pickUp is required (branch id, IATA airport code or city)');
  const pick = resolveLocation(ctx.db, q.pickUp);
  const drop = q.dropOff && String(q.dropOff).trim() !== '' && String(q.dropOff) !== String(q.pickUp) ? resolveLocation(ctx.db, q.dropOff) : null;
  const pickUpBranchIds = pick.branches.map((b) => b.id).sort();
  const dropOffBranchIds = drop ? drop.branches.map((b) => b.id).sort() : null;
  const empty = { results: [], partial: false, suppliersFailed: [], cachedAt: now, cache: 'none', tookMs: 0 };
  if (!pickUpBranchIds.length || (drop && !dropOffBranchIds.length)) return { ...empty, query: { pickUpAt, dropOffAt, driverAge } };

  const companyIds = [...new Set(pick.branches.map((b) => b.companyId))];
  const suppliers = companyIds.map((id) => supplierFor(ctx, id)).filter(Boolean);
  const query = { pickUpBranchIds, dropOffBranchIds, pickUpAt, dropOffAt, driverAge };
  Object.defineProperty(query, 'ctx', { value: ctx, enumerable: false }); // suppliers read our DB through it
  const key = `cars:${pickUpBranchIds.join(',')}|${dropOffBranchIds?.join(',') || '-'}|${pickUpAt}|${dropOffAt}|${driverAge}`;
  const res = await ctx.search.fanOut({ key, suppliers, query, ttlMs: 30_000 });
  return { ...res, query: { pickUp: pick.label, dropOff: drop?.label ?? null, pickUpAt, dropOffAt, driverAge } };
}

function applyFilters(results, q) {
  let r = results;
  const list = (v) => String(v).split(',').map((s) => s.trim()).filter(Boolean);
  if (q.group) { const g = new Set(list(q.group)); r = r.filter((o) => g.has(o.group.code)); }
  if (q.company) { const c = new Set(list(q.company)); r = r.filter((o) => c.has(o.company.id)); }
  if (q.transmission) r = r.filter((o) => o.transmission === q.transmission);
  if (q.minSeats) r = r.filter((o) => o.seats >= Number(q.minSeats));
  if (q.maxPrice) r = r.filter((o) => o.totalMinor <= Number(q.maxPrice));
  if (q.branchKind) r = r.filter((o) => o.branch.kind === q.branchKind);
  const sort = SORTS[q.sort] || SORTS.price;
  return [...r].sort(sort);
}

function facets(results) {
  const count = (f) => { const m = {}; for (const o of results) { const k = f(o); m[k] = (m[k] || 0) + 1; } return m; };
  const prices = results.map((o) => o.totalMinor);
  return {
    groups: count((o) => o.group.code), companies: count((o) => o.company.id),
    priceMinMinor: prices.length ? Math.min(...prices) : null, priceMaxMinor: prices.length ? Math.max(...prices) : null,
  };
}

/** A flight's arrival: via the flights plugin's arrivalOf() when loaded, else a best-effort read of its table. */
function flightArrival(db, flightId, ctx) {
  try {
    const viaPlugin = ctx?.products?.get?.('flights')?.arrivalOf?.(ctx, flightId);
    if (viaPlugin) return { airport: String(viaPlugin.airport).toUpperCase(), at: Number(viaPlugin.at) };
  } catch { /* fall back */ }
  try {
    const t = db.get(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'flt_flights'`);
    if (!t) return null;
    const cols = db.all('PRAGMA table_info(flt_flights)').map((c) => c.name);
    const pick = (cands) => cands.find((c) => cols.includes(c));
    const airportCol = pick(['arrival_airport', 'arr_airport', 'to_airport', 'destination', 'dest', 'dest_iata', 'to_iata', 'arrival_iata', 'to']);
    const atCol = pick(['arrive_at', 'arrival_at', 'arr_at', 'arrives_at', 'arrival_time', 'sta']);
    if (!airportCol || !atCol) return null;
    const row = db.get(`SELECT "${airportCol}" AS airport, "${atCol}" AS at FROM flt_flights WHERE id = ?`, String(flightId));
    if (!row) return null;
    return { airport: String(row.airport).toUpperCase(), at: Number(row.at) };
  } catch { return null; }
}

export function routes(router, ctx) {
  router.get('/search', async (req, res) => {
    const q = req.query;
    const r = await searchCars(ctx, q);
    const results = applyFilters(r.results, q);
    res.json({ results, total: results.length, facets: facets(r.results), partial: r.partial, suppliersFailed: r.suppliersFailed,
      cachedAt: r.cachedAt, cache: r.cache, tookMs: r.tookMs, query: r.query, currency: 'AED' });
  });

  router.get('/suggest', async (req, res) => {
    const q = req.query;
    let airport = q.arrivalAirport ? String(q.arrivalAirport).toUpperCase().slice(0, 3) : null;
    let arrivalAt = q.arrivalAt != null ? parseDateTime(q.arrivalAt) : null;
    if (q.flightId && (!airport || arrivalAt == null)) {
      const f = flightArrival(ctx.db, q.flightId, ctx);
      if (f) { airport ||= f.airport; arrivalAt ??= f.at; }
    }
    if (!airport || arrivalAt == null) throw validation('Give flightId, or arrivalAirport and arrivalAt');
    const pickUpAt = arrivalAt + ARRIVAL_BUFFER_MS;
    const days = Math.min(30, Math.max(1, Number(q.days) || 3));
    const dropOffAt = q.dropOffAt ? parseDateTime(q.dropOffAt) : pickUpAt + days * DAY_MS;
    const r = await searchCars(ctx, { pickUp: airport, pickUpAt, dropOffAt, driverAge: q.driverAge });
    const airportOnly = r.results.filter((o) => o.branch.kind === 'airport' && o.branch.iata === airport);
    const sorted = applyFilters(airportOnly, { sort: 'price', group: q.group });
    const preferred = sorted.find((o) => o.group.code === 'compact') || sorted.find((o) => o.group.code === 'economy') || sorted[0] || null;
    res.json({
      airport, arrivalAt, pickUpAt, dropOffAt, bufferMinutes: ARRIVAL_BUFFER_MS / 60_000,
      suggestion: preferred, alternatives: sorted.filter((o) => o !== preferred).slice(0, 5),
      partial: r.partial, suppliersFailed: r.suppliersFailed, currency: 'AED',
      message: preferred ? `Pick up your car at ${airport} 45 minutes after you land.` : `No car available at ${airport} for these dates.`,
    });
  });

  router.get('/locations', (req, res) => {
    const term = String(req.query.q || '').trim().toLowerCase().slice(0, 40);
    const rows = ctx.db.all('SELECT * FROM car_branches WHERE active = 1 ORDER BY kind, city, name');
    const byLoc = new Map();
    for (const b of rows) {
      const k = b.location_key;
      if (!byLoc.has(k)) byLoc.set(k, { key: k, code: b.iata || k, kind: b.kind, iata: b.iata, city: b.city, country: b.country,
        name: b.name.split(' – ').slice(1).join(' – ') || b.name, branches: [] });
      byLoc.get(k).branches.push({ id: b.id, companyId: b.company_id, name: b.name, address: b.address, openingHours: b.opening_hours });
    }
    let list = [...byLoc.values()];
    if (term) list = list.filter((l) => [l.key, l.iata, l.city, l.name].some((v) => v && String(v).toLowerCase().includes(term)));
    res.json({ locations: list });
  });

  router.get('/groups', (_req, res) => res.json({ groups: allGroups(ctx.db) }));
  router.get('/extras', (_req, res) => res.json({ extras: EXTRAS, fees: FEES, whatToBring: WHAT_TO_BRING, currency: 'AED' }));
  router.get('/companies', (_req, res) => res.json({ companies: ctx.db.all('SELECT id, code, name, rating, phone FROM car_companies WHERE active = 1') }));

  router.get('/:id', (req, res) => {
    const id = req.params.id;
    if (!id.startsWith('car_')) throw notFound('Car offer');
    const extras = req.query.extras ? String(req.query.extras).split(',').filter(Boolean) : [];
    const r = resolveRental(ctx, { offerId: id, extras: normalizeExtras(extras), driverAge: req.query.driverAge });
    const free = branchAvailability(ctx.db, r.branch.id, r.days, ctx.now()).get(r.group.code) || 0;
    const offer = offerShape({ company: r.company, branch: r.branch, drop: r.dropBranch, group: r.group, quote: r.quote, free,
      q: { pickUpAt: r.pickUpAt, dropOffAt: r.dropOffAt, driverAge: r.driverAge } });
    res.json({ offer: { ...offer, available: free > 0, extras: r.quote.extras, extrasMinor: r.quote.extrasMinor },
      extrasAvailable: EXTRAS, whatToBring: WHAT_TO_BRING, groups: GROUPS.map((g) => ({ code: g.code, label: g.label, rank: g.rank })) });
  });
}

