// OWNED BY AGENT 3 (Flights) — shared helpers: pricing, availability, flight shapes, refs.
import { randomInt } from 'node:crypto';
import { AppError, Codes, validation } from '../../core/errors.js';
import { numericRef } from '../../core/ids.js';
import { FARE_FAMILIES, FARE_NAMES, CABIN_FACTOR, CABINS, TAX_SHARE, supplierNameFor } from './data.js';
import { sellableSeats, layoutSeats } from './seats.js';

export const PRODUCT = 'flights';
export const MAX_PASSENGERS = 9;
export const now = (ctx) => (typeof ctx?.now === 'function' ? ctx.now() : Date.now());

// ---------------------------------------------------------------- pricing

/** Per-passenger fare (AED minor, before markup) for one flight. */
export function fareMinor(flight, fare, cabin) {
  const fam = FARE_FAMILIES[fare];
  if (!fam) throw validation(`Unknown fare ${fare}`);
  return Math.round((flight.base_fare_minor * fam.factor * (CABIN_FACTOR[cabin] ?? 1)) / 100) * 100;
}

/**
 * Markup through the ops pricing hook (ARCHITECTURE §5.4). Accepts both bound (`markupMinor(args)`) and
 * unbound (`markupMinor(ctx, args)`) signatures; any error or non-integer → 0 (never blocks a sale).
 */
export function markup(ctx, baseMinor, meta) {
  const fn = ctx?.pricing?.markupMinor;
  if (typeof fn !== 'function') return 0;
  try {
    const args = { product: PRODUCT, baseMinor, meta };
    const v = fn.length >= 2 ? fn.call(ctx.pricing, ctx, args) : fn.call(ctx.pricing, args);
    if (v && typeof v.then === 'function') return 0; // async hooks are not supported in the sync price path
    return Number.isInteger(v) ? v : Number.isFinite(v) ? Math.round(v) : 0;
  } catch {
    return 0;
  }
}

/**
 * Price an itinerary (one or more flights) for a fare family / cabin / passenger count.
 * Used by search AND holdItem so the price shown is the price held.
 * @returns {{baseMinor:number, markupMinor:number, totalMinor:number, perPaxMinor:number, taxesMinor:number}}
 */
export function priceItinerary(ctx, flights, fare, cabin, passengers) {
  const perPax = flights.reduce((a, f) => a + fareMinor(f, fare, cabin), 0);
  const baseMinor = perPax * passengers;
  const meta = {
    route: flights.map((f) => `${f.origin}-${f.dest}`).join(','),
    origin: flights[0]?.origin, dest: flights[flights.length - 1]?.dest,
    airlines: [...new Set(flights.map((f) => f.airline))], fare, cabin, passengers,
  };
  const markupMinor = Math.max(0, markup(ctx, baseMinor, meta));
  return {
    baseMinor, markupMinor, totalMinor: baseMinor + markupMinor,
    perPaxMinor: Math.round((baseMinor + markupMinor) / passengers),
    taxesMinor: Math.round(baseMinor * TAX_SHARE),
  };
}

export function seatFeeMinor(fare, seatType) {
  return FARE_FAMILIES[fare].seatFeeMinor[seatType] ?? 0;
}

// ---------------------------------------------------------------- validation

export function parseFare(fare) {
  const f = fare == null ? 'Standard' : String(fare);
  const name = FARE_NAMES.find((n) => n.toLowerCase() === f.toLowerCase());
  if (!name) throw validation('fare must be Basic, Standard or Flex');
  return name;
}

export function parseCabin(cabin) {
  const c = cabin == null || cabin === '' ? 'economy' : String(cabin).toLowerCase();
  if (!CABINS.includes(c)) throw validation('cabin must be economy or business');
  return c;
}

export function parsePassengers(p) {
  if (p == null || p === '') return 1;
  const n = typeof p === 'object' ? (Number(p.adults || 0) + Number(p.children || 0)) : Number(p);
  if (!Number.isInteger(n) || n < 1 || n > MAX_PASSENGERS) throw validation(`passengers must be 1-${MAX_PASSENGERS}`);
  return n;
}

// ---------------------------------------------------------------- flights / availability

export function getFlight(ctx, id) {
  return ctx.db.get('SELECT * FROM flt_flights WHERE id = ?', String(id));
}

/** Active (sold, or held and not expired) seat rows of a flight. */
export function activeSeatRows(ctx, flightId, at = now(ctx)) {
  return ctx.db.all(
    `SELECT seat, cabin, status, hold_ref, expires_at FROM flt_seat_holds
     WHERE flight_id = ? AND (status = 'sold' OR (status = 'held' AND expires_at > ?))`, flightId, at);
}

/** Free seat objects of a flight for a cabin (expired holds count as free). */
export function freeSeats(ctx, flight, cabin, at = now(ctx)) {
  const taken = new Set(activeSeatRows(ctx, flight.id, at).map((r) => r.seat));
  return sellableSeats(flight.aircraft, flight.capacity).list.filter((s) => (!cabin || s.cabin === cabin) && !taken.has(s.seat));
}

/** Seats left per cabin for many flights at once (one query). @returns {Map<flightId, {economy:number,business:number}>} */
export function seatsLeftMany(ctx, flights, at = now(ctx)) {
  const out = new Map();
  if (!flights.length) return out;
  const ids = flights.map((f) => f.id);
  const counts = new Map();
  for (let i = 0; i < ids.length; i += 400) {
    const chunk = ids.slice(i, i + 400);
    const rows = ctx.db.all(
      `SELECT flight_id, cabin, COUNT(*) AS n FROM flt_seat_holds
       WHERE flight_id IN (${chunk.map(() => '?').join(',')}) AND (status = 'sold' OR (status = 'held' AND expires_at > ?))
       GROUP BY flight_id, cabin`, ...chunk, at);
    for (const r of rows) counts.set(`${r.flight_id}|${r.cabin}`, r.n);
  }
  for (const f of flights) {
    const cap = sellableSeats(f.aircraft, f.capacity).byCabin;
    const o = {};
    for (const c of CABINS) o[c] = Math.max(0, (cap[c] || 0) - (counts.get(`${f.id}|${c}`) || 0));
    out.set(f.id, o);
  }
  return out;
}

// ---------------------------------------------------------------- shapes

const airportCache = new WeakMap();
export function airports(ctx) {
  let m = airportCache.get(ctx.db);
  if (!m || m.size === 0) {
    m = new Map(ctx.db.all('SELECT * FROM flt_airports').map((a) => [a.code, a]));
    airportCache.set(ctx.db, m);
  }
  return m;
}
const airlineCache = new WeakMap();
export function airlines(ctx) {
  let m = airlineCache.get(ctx.db);
  if (!m || m.size === 0) {
    m = new Map(ctx.db.all('SELECT * FROM flt_airlines').map((a) => [a.code, a]));
    airlineCache.set(ctx.db, m);
  }
  return m;
}
export function invalidateRefCaches(ctx) { airportCache.delete(ctx.db); airlineCache.delete(ctx.db); }

/** "2027-01-15T09:40" in the airport's local time. */
export function localIso(ms, tzMin) {
  return new Date(ms + tzMin * 60_000).toISOString().slice(0, 16);
}

/** Epoch ms of local midnight of a YYYY-MM-DD date at a fixed UTC offset. */
export function localDayStart(dateStr, tzMin) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(dateStr || ''))) throw validation('date must be YYYY-MM-DD');
  const t = Date.parse(`${dateStr}T00:00:00Z`);
  if (!Number.isFinite(t)) throw validation('date must be YYYY-MM-DD');
  return t - tzMin * 60_000;
}

export function flightView(ctx, f) {
  const ap = airports(ctx);
  const al = airlines(ctx).get(f.airline);
  const o = ap.get(f.origin), d = ap.get(f.dest);
  return {
    flightId: f.id, flightNo: f.flight_no, airline: f.airline, airlineName: al?.name ?? f.airline, supplier: al?.supplier ?? supplierNameFor(f.airline),
    from: f.origin, to: f.dest, fromCity: o?.city, toCity: d?.city, fromName: o?.name, toName: d?.name,
    departAt: f.depart_at, arriveAt: f.arrive_at,
    departLocal: localIso(f.depart_at, o?.tz_offset_min ?? 0), arriveLocal: localIso(f.arrive_at, d?.tz_offset_min ?? 0),
    durationMin: f.duration_min, stops: f.stops, via: f.via || null, aircraft: f.aircraft,
    status: f.status,
  };
}

export function fareInclusions(fare) {
  return { ...FARE_FAMILIES[fare].inclusions };
}

// ---------------------------------------------------------------- refs

const PNR_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ'; // letters only, no I / O
/** 6-letter airline booking reference (PNR). */
export function newPnr() {
  let s = '';
  for (let i = 0; i < 6; i++) s += PNR_ALPHABET[randomInt(PNR_ALPHABET.length)];
  return s;
}

/** Allocate a PNR not used yet (call inside a tx). */
export function allocatePnr(db) {
  for (let i = 0; i < 50; i++) {
    const p = newPnr();
    if (!db.get('SELECT 1 FROM flt_bookings WHERE pnr = ?', p)) return p;
  }
  throw new AppError('CONFLICT', 'Could not allocate a booking reference', 500);
}

/** 13-digit e-ticket number: 3-digit airline prefix + 10 digits, unique (call inside a tx). */
export function allocateTicket(db, prefix) {
  for (let i = 0; i < 50; i++) {
    const n = `${prefix}${numericRef(10)}`;
    if (!db.get('SELECT 1 FROM flt_tickets WHERE number = ?', n)) return n;
  }
  throw new AppError('CONFLICT', 'Could not allocate a ticket number', 500);
}

export function soldOut(message = 'Not enough seats left on this flight', details) {
  return new AppError(Codes.SOLD_OUT, message, 409, details);
}

export { layoutSeats, sellableSeats };
