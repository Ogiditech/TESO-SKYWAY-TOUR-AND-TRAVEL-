// OWNED BY AGENT 5 (Cars) — locations, availability and pricing (AED minor units).
import { validation, notFound, AppError, Codes } from '../../core/errors.js';
import { EXTRA_BY_CODE, FEES, LOCATIONS } from './data.js';
import { rentalDays, billableDays, validateTimes, encodeOfferId, decodeOfferId, parseTime, json } from './util.js';

// ---------------------------------------------------------------- reference lookups
export function getCompany(db, id) {
  const c = db.get('SELECT * FROM car_companies WHERE id = ?', id);
  return c ? { id: c.id, code: c.code, name: c.name, supplier: c.supplier, rating: c.rating, priceFactor: c.price_factor, phone: c.phone, active: !!c.active } : null;
}
export function getBranch(db, id) {
  const b = db.get('SELECT * FROM car_branches WHERE id = ?', id);
  return b ? branchFromRow(b) : null;
}
export function branchFromRow(b) {
  return { id: b.id, companyId: b.company_id, locationKey: b.location_key, kind: b.kind, iata: b.iata, city: b.city, country: b.country,
    name: b.name, address: b.address, openingHours: b.opening_hours, active: !!b.active };
}
export function getGroup(db, code) {
  const g = db.get('SELECT * FROM car_groups WHERE code = ?', code);
  return g ? groupFromRow(g) : null;
}
export function groupFromRow(g) {
  return { code: g.code, rank: g.rank, label: g.label, seats: g.seats, bags: g.bags, doors: g.doors, transmission: g.transmission,
    baseDayMinor: g.base_day_minor, models: json(g.models_json, []) };
}
export function allGroups(db) { return db.all('SELECT * FROM car_groups ORDER BY rank').map(groupFromRow); }

/**
 * Resolve a pick-up / drop-off value to branches: a branch id, an IATA code, a location key or a city name.
 * @returns {{label:string, branches:object[]}}
 */
export function resolveLocation(db, value) {
  if (value == null || String(value).trim() === '') return null;
  const v = String(value).trim().slice(0, 80);
  let rows;
  if (v.startsWith('cb_')) rows = db.all('SELECT * FROM car_branches WHERE id = ? AND active = 1', v);
  else if (/^[A-Za-z]{3}$/.test(v)) rows = db.all('SELECT * FROM car_branches WHERE iata = ? AND active = 1', v.toUpperCase());
  if (!rows?.length) rows = db.all('SELECT * FROM car_branches WHERE location_key = ? AND active = 1', v.toUpperCase());
  if (!rows?.length) {
    const loc = LOCATIONS.find((l) => l.name.toLowerCase() === v.toLowerCase());
    if (loc) rows = db.all('SELECT * FROM car_branches WHERE location_key = ? AND active = 1', loc.key);
  }
  if (!rows?.length) rows = db.all('SELECT * FROM car_branches WHERE lower(city) = lower(?) AND active = 1', v);
  if (!rows?.length) return { label: v, branches: [] };
  return { label: v, branches: rows.map(branchFromRow) };
}

/** Pick the company's drop-off branch for a pick-up branch and a drop-off spec (null = return to same branch). */
export function dropOffBranchFor(pick, dropOffBranches) {
  if (!dropOffBranches) return pick;
  const own = dropOffBranches.filter((b) => b.companyId === pick.companyId);
  if (!own.length) return null;
  return own.find((b) => b.id === pick.id) || own.find((b) => b.locationKey === pick.locationKey) || own[0];
}

/** One-way fee (null = combination not offered, e.g. cross-border). */
export function oneWayFee(pick, drop) {
  if (pick.id === drop.id) return 0;
  if (pick.companyId !== drop.companyId) return null;
  if (pick.city === drop.city) return FEES.oneWaySameCityMinor;
  if (pick.country === drop.country) return FEES.oneWaySameCountryMinor;
  return null;
}

export function validateDriverAge(age) {
  const a = age == null || age === '' ? 30 : Number(age);
  if (!Number.isInteger(a)) throw validation('driverAge must be a whole number');
  if (a < FEES.minDriverAge) throw new AppError(Codes.VALIDATION, `Drivers must be at least ${FEES.minDriverAge} years old`, 400, { minDriverAge: FEES.minDriverAge });
  if (a > FEES.maxDriverAge) throw validation(`Drivers must be at most ${FEES.maxDriverAge} years old`);
  return a;
}

/** Normalize extras: ['gps', {code:'child_seat', qty:2}] → [{code, qty}] (validated, merged). */
export function normalizeExtras(extras) {
  if (extras == null) return [];
  if (!Array.isArray(extras)) throw validation('extras must be an array');
  const byCode = new Map();
  for (const e of extras) {
    const code = typeof e === 'string' ? e : e?.code;
    const qty = typeof e === 'string' ? 1 : Number(e?.qty ?? 1);
    const def = EXTRA_BY_CODE.get(code);
    if (!def) throw validation(`Unknown extra ${String(code).slice(0, 30)}`);
    if (!Number.isInteger(qty) || qty < 1) throw validation(`Invalid quantity for ${code}`);
    byCode.set(code, (byCode.get(code) || 0) + qty);
  }
  return [...byCode].map(([code, qty]) => {
    const def = EXTRA_BY_CODE.get(code);
    if (qty > def.maxQty) throw validation(`At most ${def.maxQty} × ${def.label}`);
    return { code, qty };
  });
}

// ---------------------------------------------------------------- availability
function closed(db, branchId, group, days) {
  const rows = db.all(`SELECT day FROM car_closures WHERE branch_id = ? AND (group_code = ? OR group_code = '*')`, branchId, group);
  if (!rows.length) return false;
  const set = new Set(days);
  return rows.some((r) => r.day === '*' || set.has(r.day));
}

/** Expired-but-not-yet-swept holds per "branch|group|day" — availability ignores them (ARCHITECTURE §5.1). */
function expiredAdjust(db, branchIds, now) {
  const map = new Map();
  if (!branchIds.length) return map;
  const rows = db.all(`SELECT branch_id, group_code, days_json FROM car_holds WHERE status = 'held' AND expires_at < ?
                        AND branch_id IN (${branchIds.map(() => '?').join(',')})`, now, ...branchIds);
  for (const r of rows) for (const d of json(r.days_json, [])) {
    const k = `${r.branch_id}|${r.group_code}|${d}`;
    map.set(k, (map.get(k) || 0) + 1);
  }
  return map;
}

/**
 * Cars free for EVERY day of the rental, per group, at one branch. Read-only (authoritative check is the hold).
 * @returns {Map<string, number>} group → min free cars across days
 */
export function branchAvailability(db, branchId, days, now, adjust = expiredAdjust(db, [branchId], now)) {
  const fleet = db.all('SELECT group_code, cars FROM car_fleet WHERE branch_id = ?', branchId);
  const rows = db.all('SELECT group_code, day, capacity, held, sold FROM car_inventory WHERE branch_id = ? AND day >= ? AND day <= ?',
    branchId, days[0], days[days.length - 1]);
  const byKey = new Map(rows.map((r) => [`${r.group_code}|${r.day}`, r]));
  const out = new Map();
  for (const f of fleet) {
    if (closed(db, branchId, f.group_code, days)) { out.set(f.group_code, 0); continue; }
    let min = Infinity;
    for (const d of days) {
      const r = byKey.get(`${f.group_code}|${d}`);
      const free = r ? r.capacity - r.sold - r.held + (adjust.get(`${branchId}|${f.group_code}|${d}`) || 0) : f.cars;
      if (free < min) min = free;
    }
    out.set(f.group_code, Math.max(0, min === Infinity ? 0 : min));
  }
  return out;
}

// ---------------------------------------------------------------- pricing
const roundAed = (minor) => Math.round(minor / 100) * 100;

/**
 * Price a rental. Pure apart from ctx.pricing (ops markup).
 * @returns quote object stored with the hold and shown in results
 */
export function priceQuote(ctx, { company, branch, dropBranch, group, pickUpAt, dropOffAt, driverAge, extras = [] }) {
  const days = billableDays(pickUpAt, dropOffAt);
  const perDayMinor = roundAed(group.baseDayMinor * company.priceFactor);
  const rentalMinor = perDayMinor * days;
  const extrasLines = extras.map(({ code, qty }) => {
    const def = EXTRA_BY_CODE.get(code);
    return { code, label: def.label, qty, perDayMinor: def.perDayMinor, totalMinor: def.perDayMinor * qty * days };
  });
  const extrasMinor = extrasLines.reduce((a, e) => a + e.totalMinor, 0);
  const youngDriverMinor = driverAge <= FEES.youngDriverMaxAge ? FEES.youngDriverPerDayMinor * days : 0;
  const oneWayMinor = oneWayFee(branch, dropBranch);
  if (oneWayMinor == null) throw validation('This company does not offer a one-way rental between these locations');
  const baseMinor = rentalMinor + extrasMinor + youngDriverMinor + oneWayMinor;
  let markupMinor = 0;
  try {
    markupMinor = Math.max(0, Math.round(Number(ctx.pricing?.markupMinor?.({ product: 'cars', baseMinor,
      meta: { companyId: company.id, branchId: branch.id, group: group.code, location: branch.iata || branch.city, days } })) || 0));
  } catch { markupMinor = 0; }
  const totalMinor = baseMinor + markupMinor;
  return {
    currency: 'AED', days, perDayMinor, rentalMinor, extras: extrasLines, extrasMinor,
    fees: { oneWayMinor, youngDriverMinor }, baseMinor, markupMinor, totalMinor,
    totalPerDayMinor: Math.round(totalMinor / days),
  };
}

/**
 * Validate + resolve hold/offer params into a full rental spec and price.
 * params: { offerId } or { companyId?, branchId, dropOffBranchId?, group, pickUpAt, dropOffAt, driverAge, extras }
 */
export function resolveRental(ctx, params, { linkedItem = null } = {}) {
  let p = { ...(params || {}) };
  if (p.offerId) {
    // The offer fixes company, branches, group and times; the traveller may still choose extras (and correct the age).
    const d = decodeOfferId(p.offerId);
    p = { ...d, extras: p.extras, driverAge: p.driverAge ?? d.driverAge, rentalDays: undefined };
  }
  const { db } = ctx;
  const branch = getBranch(db, p.branchId || p.pickUpBranchId);
  if (!branch || !branch.active) throw notFound('Pick-up branch');
  if (p.companyId && p.companyId !== branch.companyId) throw validation('branchId does not belong to companyId');
  const company = getCompany(db, branch.companyId);
  if (!company?.active) throw notFound('Rental company');
  const dropBranch = p.dropOffBranchId ? getBranch(db, p.dropOffBranchId) : branch;
  if (!dropBranch || !dropBranch.active) throw notFound('Drop-off branch');
  const group = getGroup(db, p.group || p.groupCode);
  if (!group) throw validation('Unknown car group');
  let pickUpAt = toMs(p.pickUpAt);
  let dropOffAt = toMs(p.dropOffAt);
  // Car linked to a flight in the basket: pick-up defaults to arrival + 45 min.
  if (pickUpAt == null && linkedItem?.endAt) pickUpAt = linkedItem.endAt + 45 * 60_000;
  if (dropOffAt == null && pickUpAt != null && p.rentalDays) dropOffAt = pickUpAt + Number(p.rentalDays) * 86_400_000;
  validateTimes(pickUpAt, dropOffAt, ctx.now());
  const driverAge = validateDriverAge(p.driverAge);
  const extras = normalizeExtras(p.extras);
  const quote = priceQuote(ctx, { company, branch, dropBranch, group, pickUpAt, dropOffAt, driverAge, extras });
  return { company, branch, dropBranch, group, pickUpAt, dropOffAt, driverAge, extras, quote, days: rentalDays(pickUpAt, dropOffAt) };
}

function toMs(v) {
  if (v == null || v === '') return null;
  const t = parseTime(v);
  if (t == null) throw validation('Invalid date-time');
  return t;
}

// ---------------------------------------------------------------- offers (used by supplier _search)
/**
 * Offers of one company for a search query.
 * q = { pickUpBranchIds:string[], dropOffBranchIds:string[]|null, pickUpAt, dropOffAt, driverAge }
 */
export function offersForCompany(ctx, companyId, q) {
  const { db } = ctx;
  const company = getCompany(db, companyId);
  if (!company?.active) return [];
  const branches = q.pickUpBranchIds.map((id) => getBranch(db, id)).filter((b) => b && b.active && b.companyId === companyId);
  if (!branches.length) return [];
  const dropAll = q.dropOffBranchIds ? q.dropOffBranchIds.map((id) => getBranch(db, id)).filter((b) => b?.active) : null;
  const groups = allGroups(db);
  const days = rentalDays(q.pickUpAt, q.dropOffAt);
  const now = ctx.now();
  const adjust = expiredAdjust(db, branches.map((b) => b.id), now);
  const out = [];
  for (const branch of branches) {
    const drop = dropOffBranchFor(branch, dropAll);
    if (!drop || oneWayFee(branch, drop) == null) continue;
    const avail = branchAvailability(db, branch.id, days, now, adjust);
    for (const group of groups) {
      const free = avail.get(group.code) || 0;
      if (free <= 0) continue;
      const quote = priceQuote(ctx, { company, branch, dropBranch: drop, group, pickUpAt: q.pickUpAt, dropOffAt: q.dropOffAt, driverAge: q.driverAge });
      out.push(offerShape({ company, branch, drop, group, quote, free, q }));
    }
  }
  return out;
}

export function offerShape({ company, branch, drop, group, quote, free, q }) {
  return {
    offerId: encodeOfferId({ companyId: company.id, branchId: branch.id, dropOffBranchId: drop.id, group: group.code, pickUpAt: q.pickUpAt, dropOffAt: q.dropOffAt, driverAge: q.driverAge }),
    supplier: company.supplier,
    company: { id: company.id, name: company.name, rating: company.rating },
    branch: { id: branch.id, name: branch.name, address: branch.address, kind: branch.kind, iata: branch.iata, city: branch.city, openingHours: branch.openingHours },
    dropOffBranch: { id: drop.id, name: drop.name, address: drop.address, kind: drop.kind, iata: drop.iata, city: drop.city },
    oneWay: drop.id !== branch.id,
    group: { code: group.code, label: group.label, rank: group.rank },
    model: group.models[0], orSimilar: true, modelText: `${group.models[0]} or similar`,
    seats: group.seats, bags: group.bags, doors: group.doors, transmission: group.transmission, airConditioning: true,
    pickUpAt: q.pickUpAt, dropOffAt: q.dropOffAt, driverAge: q.driverAge,
    days: quote.days, perDayMinor: quote.perDayMinor, totalPerDayMinor: quote.totalPerDayMinor,
    rentalMinor: quote.rentalMinor, fees: quote.fees, markupMinor: quote.markupMinor,
    totalMinor: quote.totalMinor, priceMinor: quote.totalMinor, currency: 'AED',
    carsLeft: free <= 3 ? free : null, freeCancellation: true, mileage: 'Unlimited',
  };
}
