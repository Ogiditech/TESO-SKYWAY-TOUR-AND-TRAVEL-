// OWNED BY AGENT 4 (Hotels) — inventory primitives. Every write here MUST run inside ctx.tx() (BEGIN IMMEDIATE).
//
// Stock model (hard rule 1): htl_inventory(room_type_id, night, capacity, held, sold).
//   * reserve:  UPDATE ... SET held = held + :rooms WHERE room_type_id=? AND night=? AND sold + held + :rooms <= capacity
//               for EVERY night of the stay; one failing night aborts the whole transaction (no partial stays).
//   * confirm:  held → sold per night with a conditional UPDATE (held >= :rooms).
//   * expired holds: released by sweepExpired() before any reservation on the same room type (same tx), by a
//     recurring sweep, and excluded from availability reads — so stock is never stranded.
//   * the table CHECK (held + sold <= capacity) makes an oversell impossible even if a query were wrong.
import { AppError, Codes } from '../../core/errors.js';
import { nightsOf, safeJson, boardRank, stayNetPrice, availablePlans } from './util.js';

export const getHotel = (db, id) => db.get('SELECT * FROM htl_hotels WHERE id = ?', id);
export const getRoomType = (db, id) => db.get('SELECT * FROM htl_room_types WHERE id = ?', id);
export const getHold = (db, ref) => db.get('SELECT * FROM htl_holds WHERE hold_ref = ?', ref);
export const roomTypesOf = (db, hotelId) => db.all('SELECT * FROM htl_room_types WHERE hotel_id = ? ORDER BY base_rate_minor', hotelId);
export const hotelBoards = (h) => safeJson(h.boards_json, ['RO']);

/** Is the hotel (or one room type) under a stop-sell for any night of [checkIn, checkOut)? */
export function isClosed(db, hotelId, roomTypeId, checkIn, checkOut) {
  return !!db.get(
    `SELECT 1 FROM htl_closures WHERE hotel_id = ? AND (room_type_id IS NULL OR room_type_id = ?) AND from_night < ? AND to_night > ? LIMIT 1`,
    hotelId, roomTypeId ?? '', checkOut, checkIn);
}

/**
 * Rooms still sellable for every night of the stay, per room type (min over nights of capacity − sold − active held).
 * Expired-but-not-yet-swept holds are added back, so a slow sweep never hides stock. Missing nights → 0.
 * @returns {Map<string, number>}
 */
export function availability(db, roomTypeIds, checkIn, checkOut, nowMs) {
  const out = new Map(roomTypeIds.map((id) => [id, 0]));
  if (!roomTypeIds.length) return out;
  const want = nightsOf(checkIn, checkOut).length;
  const rows = db.all(
    `SELECT i.room_type_id AS rt, COUNT(*) AS n,
            MIN(i.capacity - i.sold - i.held + COALESCE((
              SELECT SUM(h.rooms) FROM htl_holds h
               WHERE h.room_type_id = i.room_type_id AND h.status = 'held' AND h.expires_at < ?
                 AND h.check_in <= i.night AND h.check_out > i.night), 0)) AS free
       FROM htl_inventory i
      WHERE i.room_type_id IN (${roomTypeIds.map(() => '?').join(',')}) AND i.night >= ? AND i.night < ?
      GROUP BY i.room_type_id`,
    nowMs, ...roomTypeIds, checkIn, checkOut);
  for (const r of rows) out.set(r.rt, r.n === want ? Math.max(0, r.free) : 0);
  // stop-sells
  const closures = db.all(
    `SELECT hotel_id, room_type_id FROM htl_closures WHERE from_night < ? AND to_night > ?`, checkOut, checkIn);
  if (closures.length) {
    const rts = db.all(`SELECT id, hotel_id FROM htl_room_types WHERE id IN (${roomTypeIds.map(() => '?').join(',')})`, ...roomTypeIds);
    for (const rt of rts) {
      if (closures.some((c) => c.hotel_id === rt.hotel_id && (!c.room_type_id || c.room_type_id === rt.id))) out.set(rt.id, 0);
    }
  }
  return out;
}

/**
 * Reserve `rooms` on every night (column 'held' for basket holds, 'sold' for direct rebooking). Inside tx only.
 * Throws SOLD_OUT naming the first full night; the surrounding tx rolls back every night already taken.
 */
export function reserveNights(db, roomTypeId, nights, rooms, column = 'held') {
  const col = column === 'sold' ? 'sold' : 'held';
  const stmt = db.stmt(`UPDATE htl_inventory SET ${col} = ${col} + ? WHERE room_type_id = ? AND night = ? AND sold + held + ? <= capacity`);
  for (const night of nights) {
    if (stmt.run(rooms, roomTypeId, night, rooms).changes !== 1) {
      throw new AppError(Codes.SOLD_OUT, 'No rooms left for the selected dates', 409, { night });
    }
  }
}

/** Give back `rooms` on every night from column. Inside tx only. A mismatch is an integrity bug → throw (rollback). */
export function releaseNights(db, roomTypeId, nights, rooms, column = 'held') {
  const col = column === 'sold' ? 'sold' : 'held';
  const stmt = db.stmt(`UPDATE htl_inventory SET ${col} = ${col} - ? WHERE room_type_id = ? AND night = ? AND ${col} >= ?`);
  for (const night of nights) {
    if (stmt.run(rooms, roomTypeId, night, rooms).changes !== 1) {
      throw new Error(`hotels inventory mismatch releasing ${col} for ${roomTypeId} ${night}`);
    }
  }
}

/** held → sold for every night. Inside tx only. */
export function sellHeldNights(db, roomTypeId, nights, rooms) {
  const stmt = db.stmt('UPDATE htl_inventory SET held = held - ?, sold = sold + ? WHERE room_type_id = ? AND night = ? AND held >= ?');
  for (const night of nights) {
    if (stmt.run(rooms, rooms, roomTypeId, night, rooms).changes !== 1) {
      throw new Error(`hotels inventory mismatch confirming ${roomTypeId} ${night}`);
    }
  }
}

/**
 * Transition one hold from 'held' to `toStatus` and give its room-nights back (exactly once). Inside tx only.
 * @returns {boolean} true if this call released it
 */
export function releaseHoldRow(db, h, toStatus, reason, nowMs) {
  const u = db.run(`UPDATE htl_holds SET status = ?, reason = COALESCE(reason, ?), updated_at = ? WHERE hold_ref = ? AND status = 'held'`,
    toStatus, reason ?? null, nowMs, h.hold_ref);
  if (u.changes !== 1) return false;
  releaseNights(db, h.room_type_id, nightsOf(h.check_in, h.check_out), h.rooms, 'held');
  return true;
}

/**
 * Release expired holds (optionally for one room type) → status 'expired'. Safe inside or outside a tx.
 * @returns {number} holds released
 */
export function sweepExpired(ctx, { roomTypeId = null, limit = 500 } = {}) {
  const { db } = ctx;
  const nowMs = ctx.now();
  return ctx.tx(() => {
    const due = roomTypeId
      ? db.all(`SELECT * FROM htl_holds WHERE room_type_id = ? AND status = 'held' AND expires_at < ? LIMIT ?`, roomTypeId, nowMs, limit)
      : db.all(`SELECT * FROM htl_holds WHERE status = 'held' AND expires_at < ? LIMIT ?`, nowMs, limit);
    let n = 0;
    for (const h of due) if (releaseHoldRow(db, h, 'expired', 'hold_expired', nowMs)) n++;
    return n;
  });
}

/**
 * Net-price options for a set of hotels and a stay (used by the mock suppliers and by the room picker).
 * @returns {{hotelId:string, rooms:{rt:object, remaining:number, fits:boolean, options:{board:string, ratePlan:string, netMinor:number}[]}[]}[]}
 */
export function priceHotels(db, hotels, stay, nowMs) {
  if (!hotels.length) return [];
  const ids = hotels.map((h) => h.id);
  const rts = db.all(`SELECT * FROM htl_room_types WHERE hotel_id IN (${ids.map(() => '?').join(',')}) ORDER BY base_rate_minor`, ...ids);
  const avail = availability(db, rts.map((r) => r.id), stay.checkIn, stay.checkOut, nowMs);
  return hotels.map((h) => {
    const boards = hotelBoards(h).sort((a, b) => boardRank(a) - boardRank(b));
    const plans = availablePlans(stay.checkIn, h, nowMs);
    const rooms = rts.filter((r) => r.hotel_id === h.id).map((rt) => {
      const remaining = avail.get(rt.id) ?? 0;
      const fits = rt.max_occupancy * stay.rooms >= stay.guests;
      const options = [];
      for (const board of boards) {
        for (const ratePlan of plans) {
          const { netMinor } = stayNetPrice({ baseRateMinor: rt.base_rate_minor, cityCode: h.city, stars: h.stars, nights: stay.nights,
            rooms: stay.rooms, guests: stay.guests, board, ratePlan });
          options.push({ board, ratePlan, netMinor });
        }
      }
      return { rt, remaining, fits, options };
    });
    return { hotelId: h.id, rooms };
  });
}
