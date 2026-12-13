// OWNED BY AGENT 4 (Hotels) — helpers for QA (Agent 10) and the hotels self-check. Not used by production paths.
import { randomBytes } from 'node:crypto';
import { CITY_BY_CODE, CHAINS, photosFor } from './data.js';
import { addDays, todayUtc, nightsOf } from './util.js';
import { sweepExpired } from './store.js';

/**
 * Create an isolated hotel with ONE room type holding exactly `rooms` rooms per night for `nights` nights from today.
 * @param {any} ctx
 * @param {{rooms?:number, city?:string, nights?:number, stars?:number, lat?:number, lng?:number, name?:string,
 *          baseRateMinor?:number, maxOccupancy?:number, boards?:string[], supplier?:string, freeCancelDays?:number}} [o]
 * @returns {{hotelId:string, roomTypeId:string, city:string, supplier:string, firstNight:string, lastNight:string,
 *            params:(p?:{checkIn?:string, nights?:number, rooms?:number, guests?:number, board?:string, ratePlan?:string})=>object}}
 */
export function createScenarioHotel(ctx, o = {}) {
  const { db } = ctx;
  const rooms = o.rooms ?? 20;
  const nights = o.nights ?? 120;
  const cityCode = (o.city ?? 'DXB').toUpperCase();
  const city = CITY_BY_CODE[cityCode];
  if (!city) throw new Error(`Unknown city ${cityCode}`);
  const stars = o.stars ?? 4;
  const supplier = o.supplier ?? CHAINS.find((c) => stars >= c.stars[0] && stars <= c.stars[1])?.supplier ?? CHAINS[1].supplier;
  const id = `htl-test-${randomBytes(4).toString('hex')}`;
  const roomTypeId = `${id}-standard`;
  const name = o.name ?? `Scenario Hotel ${id.slice(-4).toUpperCase()}`;
  const lat = o.lat ?? city.lat;
  const lng = o.lng ?? city.lng;
  const first = todayUtc(ctx.now());
  ctx.tx(() => {
    db.run(`INSERT INTO htl_hotels (id, supplier, chain, name, city, area, near_landmark, address, lat, lng, stars, guest_rating, review_count, tz_offset_min,
              free_cancel_days, boards_json, amenities_json, photos_json, description, active, created_at)
            VALUES (?, ?, ?, ?, ?, 'Test', NULL, ?, ?, ?, ?, 8.0, 10, ?, ?, ?, '[]', ?, 'QA scenario hotel', 1, ?)`,
      id, supplier, CHAINS.find((c) => c.supplier === supplier)?.label ?? supplier, name, cityCode, `1 Test Street, ${city.name}`, lat, lng, stars,
      city.tzOffsetMin, o.freeCancelDays ?? 2, JSON.stringify(o.boards ?? ['RO', 'BB', 'HB', 'AI']), JSON.stringify(photosFor(name, 'Test', stars, 200)), ctx.now());
    db.run(`INSERT INTO htl_room_types (id, hotel_id, code, name, max_occupancy, bed, size_sqm, base_rate_minor, capacity) VALUES (?, ?, 'standard', 'Standard Room', ?, '1 queen bed', 26, ?, ?)`,
      roomTypeId, id, o.maxOccupancy ?? 2, o.baseRateMinor ?? 50_000, rooms);
    const ins = db.prepare('INSERT INTO htl_inventory (room_type_id, night, capacity, held, sold) VALUES (?, ?, ?, 0, 0)');
    for (let i = 0; i < nights; i++) ins.run(roomTypeId, addDays(first, i), rooms);
  });
  const lastNight = addDays(first, nights - 1);
  return {
    hotelId: id, roomTypeId, city: cityCode, supplier, firstNight: first, lastNight,
    params: (p = {}) => {
      const checkIn = p.checkIn ?? addDays(first, 7);
      return { hotelId: id, roomTypeId, board: p.board ?? 'RO', ratePlan: p.ratePlan ?? 'flex', checkIn, checkOut: addDays(checkIn, p.nights ?? 3),
        rooms: p.rooms ?? 1, guests: p.guests ?? 1 };
    },
  };
}

/**
 * Per-night stock for a room type. `oversold` = max(0, sold + held − capacity, bookedRooms − capacity), where bookedRooms is
 * recomputed independently from confirmed bookings in htl_holds — it must always be 0.
 * @returns {{night:string, capacity:number, sold:number, held:number, activeHeld:number, bookedRooms:number, heldRooms:number, oversold:number}[]}
 */
export function soldCounts(ctx, roomTypeId) {
  const { db } = ctx;
  const nowMs = ctx.now();
  const inv = db.all('SELECT night, capacity, held, sold FROM htl_inventory WHERE room_type_id = ? ORDER BY night', roomTypeId);
  const holds = db.all(`SELECT check_in, check_out, rooms, status, expires_at FROM htl_holds WHERE room_type_id = ? AND status IN ('held','confirmed')`, roomTypeId);
  const booked = new Map();
  const heldR = new Map();
  const active = new Map();
  for (const h of holds) {
    for (const n of nightsOf(h.check_in, h.check_out)) {
      if (h.status === 'confirmed') booked.set(n, (booked.get(n) ?? 0) + h.rooms);
      else {
        heldR.set(n, (heldR.get(n) ?? 0) + h.rooms);
        if (h.expires_at >= nowMs) active.set(n, (active.get(n) ?? 0) + h.rooms);
      }
    }
  }
  return inv.map((r) => {
    const bookedRooms = booked.get(r.night) ?? 0;
    return {
      night: r.night, capacity: r.capacity, sold: r.sold, held: r.held, activeHeld: active.get(r.night) ?? 0,
      bookedRooms, heldRooms: heldR.get(r.night) ?? 0,
      oversold: Math.max(0, r.sold + r.held - r.capacity, bookedRooms - r.capacity),
      consistent: r.sold === bookedRooms && r.held === (heldR.get(r.night) ?? 0),
    };
  });
}

/** Force-release expired holds now (normally done lazily and by the recurring sweep). */
export function sweep(ctx) { return sweepExpired(ctx); }

export const testkit = { createScenarioHotel, soldCounts, sweep };
export default testkit;
