// OWNED BY AGENT 3 (Flights) — helpers for QA (Agent 10). Not used by production paths.
import { newId } from '../../core/ids.js';
import { validation } from '../../core/errors.js';
import { AIRCRAFT } from './data.js';
import { now, getFlight, sellableSeats, layoutSeats, airports } from './common.js';
import { ensureReferenceData } from './seed.js';
import { holdItem, confirmItem } from './inventory.js';

/**
 * Create a flight with exactly `seats` sellable economy seats (on an A320 by default; a wide-body is used
 * automatically when more than 180 seats are requested).
 * @param {any} ctx
 * @param {{seats?:number, from?:string, to?:string, departAt?:number, airline?:string, aircraft?:string, durationMin?:number, fareMinor?:number}} [o]
 * @returns {string} flightId
 */
export function createScenarioFlight(ctx, { seats = 50, from = 'DXB', to = 'LHR', departAt, airline = 'FA', aircraft, durationMin = 420, fareMinor = 150_000 } = {}) {
  ensureReferenceData(ctx);
  const ap = airports(ctx);
  if (!ap.has(from) || !ap.has(to)) throw validation('Unknown airport for scenario flight');
  const type = aircraft || (seats <= layoutSeats('A320').length ? 'A320' : 'A359');
  if (!AIRCRAFT[type]) throw validation('Unknown aircraft');
  // sellable seats are the first N of the layout; for wide-bodies skip business so all N are economy
  const layout = layoutSeats(type);
  const businessCount = layout.filter((s) => s.cabin === 'business').length;
  const economyCount = layout.length - businessCount;
  if (seats < 1 || seats > economyCount) throw validation(`seats must be 1-${economyCount} for ${type}`);
  const t = now(ctx);
  const dep = departAt ?? t + 7 * 86_400_000;
  const n = Math.floor(Math.random() * 9000) + 1000;
  const id = `${airline}${n}-QA-${newId('x').slice(2)}`;
  const capacity = businessCount ? null : seats;
  ctx.db.run(`INSERT INTO flt_flights (id, flight_no, airline, origin, dest, depart_at, arrive_at, duration_min, stops, via, aircraft, capacity, base_fare_minor, status, scenario, created_at, updated_at)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, NULL, ?, ?, ?, 'scheduled', 1, ?, ?)`,
    id, `${airline}${n}`, airline, from, to, dep, dep + durationMin * 60_000, durationMin, type, capacity ?? seats, fareMinor, t, t);
  if (businessCount) {
    // wide-body: block business entirely so exactly `seats` economy seats are sellable
    ctx.db.run(`UPDATE flt_flights SET capacity = ? WHERE id = ?`, businessCount + seats, id);
    const busy = layout.filter((s) => s.cabin === 'business');
    ctx.tx((db) => {
      for (const s of busy) {
        db.run(`INSERT INTO flt_seat_holds (id, hold_ref, flight_id, seat, cabin, pax_idx, status, expires_at, created_at, updated_at)
                VALUES (?, 'qa-blocked', ?, ?, 'business', 0, 'sold', NULL, ?, ?)`, newId('fsh'), id, s.seat, t, t);
      }
    });
  }
  return id;
}

/**
 * Inventory proof for a flight (hard rule 1).
 * @returns {{flightId:string, capacity:number, sold:number, held:number, free:number, duplicates:number, oversold:boolean}}
 *   duplicates = seats with more than one active (held/sold) row — must always be 0.
 */
export function soldCounts(ctx, flightId) {
  const f = getFlight(ctx, flightId);
  if (!f) throw validation('Unknown flight');
  const at = now(ctx);
  const blocked = ctx.db.get(`SELECT COUNT(*) AS n FROM flt_seat_holds WHERE flight_id = ? AND hold_ref = 'qa-blocked' AND status = 'sold'`, flightId).n;
  const capacity = sellableSeats(f.aircraft, f.capacity).list.length - blocked;
  const sold = ctx.db.get(`SELECT COUNT(*) AS n FROM flt_seat_holds WHERE flight_id = ? AND status = 'sold' AND hold_ref <> 'qa-blocked'`, flightId).n;
  const held = ctx.db.get(`SELECT COUNT(*) AS n FROM flt_seat_holds WHERE flight_id = ? AND status = 'held' AND expires_at > ?`, flightId, at).n;
  const duplicates = ctx.db.get(`SELECT COUNT(*) AS n FROM (SELECT seat FROM flt_seat_holds WHERE flight_id = ? AND status IN ('held','sold') GROUP BY seat HAVING COUNT(*) > 1)`, flightId).n;
  const soldTwice = ctx.db.get(`SELECT COUNT(*) AS n FROM (SELECT seat FROM flt_seat_holds WHERE flight_id = ? AND status = 'sold' GROUP BY seat HAVING COUNT(*) > 1)`, flightId).n;
  return { flightId, status: f.status, capacity, sold, held, free: Math.max(0, capacity - sold - held), duplicates: duplicates + soldTwice, oversold: sold + held > capacity };
}

/**
 * Fill a flight with confirmed bookings through the real holdItem/confirmItem path, and (by default) put each
 * booking in its own trip (core ctx.trips) so disruption tests have trip items to rebook.
 * @param {any} ctx
 * @param {string} flightId
 * @param {number} bookingsCount
 * @param {{passengers?:number|number[], fare?:string, userId?:string|((i:number)=>string), createTrips?:boolean}} [o]
 *   passengers: party size, or a pattern cycled per booking (e.g. [4,2,1,3] → families)
 * @returns {Promise<{holdRef:string, supplierRef:string, passengers:number, tripId:string|null, tripItemId:string|null, userId:string}[]>}
 */
export async function fillFlight(ctx, flightId, bookingsCount, { passengers = 1, fare = 'Standard', userId = 'qa-traveller', createTrips = true } = {}) {
  const out = [];
  const pattern = Array.isArray(passengers) ? passengers : [passengers];
  for (let i = 0; i < bookingsCount; i++) {
    const n = pattern[i % pattern.length];
    const uid = typeof userId === 'function' ? String(userId(i)) : String(userId);
    const hold = await holdItem(ctx, { basketId: null, userId: uid, params: { flightIds: [flightId], fare, passengers: n }, expiresAt: now(ctx) + 15 * 60_000 });
    const travellers = Array.from({ length: n }, (_, k) => ({ firstName: `Pax${k + 1}`, lastName: `Family${i + 1}`, type: 'adult' }));
    const conf = await confirmItem(ctx, { item: { holdRef: hold.holdRef, priceMinor: hold.priceMinor }, travellers, checkoutId: null });
    let tripId = null, tripItemId = null;
    if (createTrips && ctx.trips?.ensureTrip) {
      tripId = ctx.trips.ensureTrip({ userId: uid });
      tripItemId = ctx.trips.addItemFromBasket(tripId, {
        id: newId('bit'), product: 'flights', supplier: hold.supplier, supplierRef: conf.supplierRef, holdRef: hold.holdRef, title: hold.title,
        startAt: hold.startAt, endAt: hold.endAt, priceMinor: hold.priceMinor, feeMinor: 0, vatMinor: 0, params: { flightIds: [flightId], fare, passengers: n },
        meta: hold.meta, summary: hold.summary,
      }, { chargeId: null, paidAedMinor: hold.priceMinor, documents: conf.documents, data: conf.data });
    }
    out.push({ holdRef: hold.holdRef, supplierRef: conf.supplierRef, passengers: n, tripId, tripItemId, userId: uid });
  }
  return out;
}

/** Seats of one booking by flight (for "family stays together" assertions). */
export function bookingSeats(ctx, holdRef) {
  const b = ctx.db.get('SELECT * FROM flt_bookings WHERE hold_ref = ?', holdRef);
  if (!b) return null;
  return { pnr: b.pnr, status: b.status, segments: JSON.parse(b.segments_json) };
}

export const testkit = { createScenarioFlight, soldCounts, fillFlight, bookingSeats };
