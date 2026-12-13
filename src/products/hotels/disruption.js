// OWNED BY AGENT 4 (Hotels) — supplier disruptions (hotel closed / overbooked), hard rule 4.
// Event resource: { hotelId, roomTypeId?, from?, to? }  (from/to = 'YYYY-MM-DD' nights, to exclusive; epoch ms accepted).
// kind 'cancel' records a stop-sell for the period (no new sales) and moves every affected guest.
import { newId } from '../../core/ids.js';
import { utcToDate, todayUtc, addDays, nightsOf, distanceKm, boardRank, stayNetPrice, availablePlans, cancellationInfo, fmtDate,
  checkInAt, checkOutAt, dateToUtc, INVENTORY_HORIZON_DAYS } from './util.js';
import { getHotel, getRoomType, getHold, hotelBoards, isClosed, availability, reserveNights, releaseNights, sweepExpired } from './store.js';
import { resolveSupplier, currentRef, voucherOf } from './booking.js';

/** Share of the original net cost the agency/hotel absorbs when walking a guest to a pricier hotel (traveller pays 0). */
export const WALK_ALLOWANCE = Number(process.env.HOTEL_WALK_ALLOWANCE ?? 0.3);
const MAX_RADIUS_KM = 30;

function asNight(v, fallback) {
  if (v == null || v === '') return fallback;
  if (typeof v === 'number' && Number.isFinite(v)) return utcToDate(v);
  const s = String(v).slice(0, 10);
  return Number.isFinite(dateToUtc(s)) ? s : fallback;
}

export function eventWindow(ctx, resource = {}) {
  const from = asNight(resource.from, todayUtc(ctx.now()));
  let to = asNight(resource.to, addDays(from, INVENTORY_HORIZON_DAYS + 1));
  if (to <= from) to = addDays(from, 1);
  return { hotelId: String(resource.hotelId ?? ''), roomTypeId: resource.roomTypeId ? String(resource.roomTypeId) : null, from, to };
}

/** Confirmed trip items hit by the event. Records the stop-sell (idempotent per event). */
export async function listAffected(ctx, event) {
  const { db } = ctx;
  const w = eventWindow(ctx, event.resource);
  if (!w.hotelId) return [];
  if (event.kind === 'cancel') {
    db.run(`INSERT OR IGNORE INTO htl_closures (id, hotel_id, room_type_id, from_night, to_night, reason, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      `clo_${event.id}`, w.hotelId, w.roomTypeId, w.from, w.to, String(event.details?.reason ?? 'supplier_cancel').slice(0, 200), ctx.now());
  }
  const holds = db.all(
    `SELECT origin_ref FROM htl_holds WHERE hotel_id = ? AND status = 'confirmed' AND (? IS NULL OR room_type_id = ?) AND check_in < ? AND check_out > ?`,
    w.hotelId, w.roomTypeId, w.roomTypeId, w.to, w.from);
  if (!holds.length) return [];
  const refs = [...new Set(holds.map((h) => h.origin_ref))];
  const ids = [];
  for (let i = 0; i < refs.length; i += 500) {
    const chunk = refs.slice(i, i + 500);
    ids.push(...db.all(`SELECT id FROM trip_items WHERE product = 'hotels' AND hold_ref IN (${chunk.map(() => '?').join(',')})
                        AND status NOT IN ('cancelled','refunded','cancelling')`, ...chunk).map((r) => r.id));
  }
  return ids;
}

function replacementOf(ctx, nh, oldHotel, extra = {}) {
  const hotel = getHotel(ctx.db, nh.hotel_id);
  const rt = getRoomType(ctx.db, nh.room_type_id);
  const dist = distanceKm(oldHotel.lat, oldHotel.lng, hotel.lat, hotel.lng);
  return {
    supplierRef: nh.supplier_ref,
    title: `${hotel.name} · ${rt.name}`,
    startAt: checkInAt(nh.check_in, hotel.tz_offset_min),
    endAt: checkOutAt(nh.check_out, hotel.tz_offset_min),
    data: {
      hotelHoldRef: nh.hold_ref, hotelId: hotel.id, roomTypeId: rt.id, board: nh.board, ratePlan: nh.rate_plan, checkIn: nh.check_in, checkOut: nh.check_out,
      nights: nh.nights, rooms: nh.rooms, guests: nh.guests, freeCancelUntil: nh.free_cancel_until ?? null,
      movedFrom: { hotelId: oldHotel.id, name: oldHotel.name, stars: oldHotel.stars }, distanceKm: dist, ...extra,
    },
    documents: [voucherOf(nh, hotel, rt)],
    priceDeltaMinor: 0,
  };
}

/** Candidate (hotel, room type, board, plan) options: same city, same-or-better stars, nearest first. */
function candidates(ctx, old, oldHotel, oldRt) {
  const { db } = ctx;
  const nowMs = ctx.now();
  const nights = nightsOf(old.check_in, old.check_out);
  const hotels = db.all(`SELECT * FROM htl_hotels WHERE city = ? AND active = 1 AND stars >= ?`, oldHotel.city, oldHotel.stars)
    .map((h) => ({ h, d: h.id === oldHotel.id ? 0 : distanceKm(oldHotel.lat, oldHotel.lng, h.lat, h.lng) }))
    .filter((x) => x.d <= MAX_RADIUS_KM)
    .sort((a, b) => a.d - b.d || b.h.stars - a.h.stars || (b.h.guest_rating ?? 0) - (a.h.guest_rating ?? 0));
  const out = [];
  for (const { h, d } of hotels) {
    const boards = hotelBoards(h).filter((b) => boardRank(b) >= boardRank(old.board)).sort((a, b) => boardRank(a) - boardRank(b));
    if (!boards.length) continue;
    const board = boards[0];
    const plans = availablePlans(old.check_in, h, nowMs);
    // never a worse cancellation policy: flex stays flex (if still sellable), nonref may get flex for free.
    const plan = old.rate_plan === 'flex' ? (plans.includes('flex') ? 'flex' : null) : 'nonref';
    if (!plan) continue;
    const rts = db.all('SELECT * FROM htl_room_types WHERE hotel_id = ? AND max_occupancy >= ? ORDER BY base_rate_minor', h.id, oldRt.max_occupancy)
      .filter((rt) => rt.id !== old.room_type_id && rt.max_occupancy * old.rooms >= old.guests);
    if (!rts.length) continue;
    const avail = availability(db, rts.map((r) => r.id), old.check_in, old.check_out, nowMs);
    for (const rt of rts) {
      if ((avail.get(rt.id) ?? 0) < old.rooms) continue;
      const { netMinor } = stayNetPrice({ baseRateMinor: rt.base_rate_minor, cityCode: h.city, stars: h.stars, nights, rooms: old.rooms, guests: old.guests, board, ratePlan: plan });
      if (netMinor > Math.round(old.net_minor * (1 + WALK_ALLOWANCE))) continue;
      out.push({ hotel: h, rt, board, plan, netMinor, distanceKm: d });
      break; // cheapest qualifying room of this hotel
    }
  }
  return out;
}

/** Move one booking. Returns an outcome object. */
async function rebookOne(ctx, event, item) {
  const { db } = ctx;
  const ref = currentRef(item);
  const old = getHold(db, ref);
  if (!old) return { itemId: item.id, outcome: 'needs_human', message: 'Hotel booking record not found' };
  const oldHotel = getHotel(db, old.hotel_id);
  if (old.status === 'moved' && old.moved_event === event.id) { // retry after a crash: same answer
    const nh = getHold(db, old.moved_to);
    return { itemId: item.id, outcome: 'rebooked', replacement: replacementOf(ctx, nh, oldHotel), message: moveMessage(ctx, oldHotel, nh) };
  }
  if (old.status !== 'confirmed') return { itemId: item.id, outcome: 'needs_human', message: `Hotel booking is ${old.status}` };
  const oldRt = getRoomType(db, old.room_type_id);

  for (const c of candidates(ctx, old, oldHotel, oldRt)) {
    if (isClosed(db, c.hotel.id, c.rt.id, old.check_in, old.check_out)) continue;
    const supplier = resolveSupplier(ctx, c.hotel.supplier);
    const newRef = newId('hh');
    let supplierRef;
    try {
      const { supplierHoldRef } = await supplier.hold({ holdRef: newRef, hotelId: c.hotel.id, roomTypeId: c.rt.id, checkIn: old.check_in, checkOut: old.check_out, rooms: old.rooms, guests: old.guests });
      ({ supplierRef } = await supplier.confirm(supplierHoldRef));
      const cancel = cancellationInfo(c.plan, old.check_in, c.hotel);
      ctx.tx(() => {
        const cur = getHold(db, ref);
        if (cur.status !== 'confirmed') throw Object.assign(new Error('booking changed'), { code: 'CONFLICT' });
        if (isClosed(db, c.hotel.id, c.rt.id, old.check_in, old.check_out)) throw Object.assign(new Error('closed'), { code: 'SOLD_OUT' });
        sweepExpired(ctx, { roomTypeId: c.rt.id });
        reserveNights(db, c.rt.id, nightsOf(old.check_in, old.check_out), old.rooms, 'sold');
        db.run(`INSERT INTO htl_holds (hold_ref, origin_ref, basket_id, user_id, supplier, hotel_id, room_type_id, board, rate_plan, check_in, check_out, nights,
                  rooms, guests, price_minor, net_minor, free_cancel_until, status, supplier_hold_ref, supplier_ref, reason, created_at, updated_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'confirmed', ?, ?, ?, ?, ?)`,
          newRef, old.origin_ref, old.basket_id, old.user_id, supplier.name, c.hotel.id, c.rt.id, c.board, c.plan, old.check_in, old.check_out, old.nights,
          old.rooms, old.guests, old.price_minor, c.netMinor, cancel.freeCancelUntil, supplierHoldRef, supplierRef, `rebooked:${event.id}`, ctx.now(), ctx.now());
        const u = db.run(`UPDATE htl_holds SET status = 'moved', moved_to = ?, moved_event = ?, reason = ?, updated_at = ? WHERE hold_ref = ? AND status = 'confirmed'`,
          newRef, event.id, `disruption:${event.kind}`, ctx.now(), ref);
        if (u.changes !== 1) throw Object.assign(new Error('booking changed'), { code: 'CONFLICT' });
        releaseNights(db, old.room_type_id, nightsOf(old.check_in, old.check_out), old.rooms, 'sold'); // stop-sell keeps them off sale
      });
    } catch (e) {
      if (supplierRef) supplier.cancel(supplierRef).catch(() => {});
      if (e.code === 'CONFLICT') {
        const now = getHold(db, ref);
        if (now?.status === 'moved' && now.moved_event === event.id) return rebookOne(ctx, event, item);
        return { itemId: item.id, outcome: 'needs_human', message: 'Hotel booking changed while rebooking' };
      }
      ctx.logger?.debug?.('hotels: rebooking candidate failed', { hotelId: c.hotel.id, code: e.code, error: e.message });
      continue; // sold out meanwhile or supplier error → next candidate
    }
    if (old.supplier_ref) resolveSupplier(ctx, old.supplier).cancel(old.supplier_ref).catch(() => {});
    const nh = getHold(db, newRef);
    return { itemId: item.id, outcome: 'rebooked', replacement: replacementOf(ctx, nh, oldHotel), message: moveMessage(ctx, oldHotel, nh) };
  }
  return {
    itemId: item.id, outcome: 'refund_offered',
    message: `${oldHotel.name} cannot host your stay and no hotel of the same standard nearby has rooms for all your nights. Tap for a full refund.`,
  };
}

function moveMessage(ctx, oldHotel, nh) {
  const h = getHotel(ctx.db, nh.hotel_id);
  const rt = getRoomType(ctx.db, nh.room_type_id);
  const same = h.id === oldHotel.id;
  return same
    ? `${oldHotel.name} upgraded you to a ${rt.name} for ${fmtDate(nh.check_in)} – ${fmtDate(nh.check_out)} at no extra cost.`
    : `${oldHotel.name} is unavailable, so we moved you to ${h.name} (${h.stars}★, ${distanceKm(oldHotel.lat, oldHotel.lng, h.lat, h.lng)} km away), ${rt.name}, same dates, no extra cost. New confirmation ${nh.supplier_ref}.`;
}

export async function handleDisruption(ctx, { event, items }) {
  const out = [];
  // Sequential: guests of one trip are placed one after the other so a family's rooms come from the same pool.
  for (const item of items) {
    try {
      out.push(await rebookOne(ctx, event, item));
    } catch (e) {
      ctx.logger?.error?.('hotels: disruption handling failed', { itemId: item.id, code: e.code, error: e.message });
      out.push({ itemId: item.id, outcome: 'needs_human', message: 'Automatic hotel rebooking failed' });
    }
  }
  return out;
}
