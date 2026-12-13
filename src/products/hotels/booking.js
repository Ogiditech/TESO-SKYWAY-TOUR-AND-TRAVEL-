// OWNED BY AGENT 4 (Hotels) — booking contract (§5.1): holdItem, extendHold, releaseHold, confirmItem, cancelItem,
// shiftDates. Local stock is always taken FIRST inside ctx.tx() (BEGIN IMMEDIATE); supplier calls happen outside
// transactions and every supplier failure rolls the local change back.
import { AppError, Codes, notFound, validation } from '../../core/errors.js';
import { newId } from '../../core/ids.js';
import { RATE_PLANS } from './data.js';
import {
  parseStay, stayNetPrice, sellPrice, availablePlans, cancellationInfo, boardLabel, checkInAt, checkOutAt, nightsOf, addDays,
  dateToUtc, todayUtc, fmtDate, safeJson, DAY_MS,
} from './util.js';
import {
  getHotel, getRoomType, getHold, hotelBoards, isClosed, reserveNights, releaseNights, sellHeldNights, releaseHoldRow, sweepExpired,
} from './store.js';
import { supplierByName } from './suppliers.js';

export function resolveSupplier(ctx, name) {
  const s = ctx.suppliers?.get?.(name) || supplierByName(name);
  if (!s) throw new AppError(Codes.SUPPLIER_ERROR, 'Hotel supplier unavailable', 503, { supplier: name });
  return s;
}

/** The htl_holds row a basket item or trip item currently points at (follows rebookings). */
export function currentRef(item) {
  return item?.data?.hotelHoldRef || item?.meta?.hotelHoldRef || item?.holdRef;
}

/** Validate + normalise basket params. */
export function normalizeParams(params = {}) {
  const p = {
    hotelId: String(params.hotelId ?? ''), roomTypeId: String(params.roomTypeId ?? ''),
    board: String(params.board ?? 'RO').toUpperCase(), ratePlan: String(params.ratePlan ?? 'flex').toLowerCase(),
    checkIn: params.checkIn, checkOut: params.checkOut, rooms: Number(params.rooms ?? 1), guests: Number(params.guests ?? 2),
  };
  if (!p.hotelId) throw validation('hotelId is required');
  if (!p.roomTypeId) throw validation('roomTypeId is required');
  if (!RATE_PLANS[p.ratePlan]) throw validation('ratePlan must be flex or nonref');
  return p;
}

/** Summary shown in the basket / itinerary. */
function summaryOf(h, hotel, rt) {
  const cancel = cancellationInfo(h.rate_plan, h.check_in, hotel);
  const photo = safeJson(hotel.photos_json, [])[0] || null;
  return {
    hotelId: hotel.id, hotelName: hotel.name, chain: hotel.chain, city: hotel.city, address: hotel.address, stars: hotel.stars,
    guestRating: hotel.guest_rating, lat: hotel.lat, lng: hotel.lng, photo,
    roomTypeId: rt.id, roomType: rt.name, maxOccupancy: rt.max_occupancy, board: h.board, boardLabel: boardLabel(h.board),
    ratePlan: h.rate_plan, freeCancellation: cancel.freeCancellation, freeCancelUntil: h.free_cancel_until ?? null, cancellation: cancel.text,
    checkIn: h.check_in, checkOut: h.check_out, nights: h.nights, rooms: h.rooms, guests: h.guests,
  };
}

/** Hotel voucher document (§5.1 documents). */
export function voucherOf(h, hotel, rt, { leadGuest } = {}) {
  const cancel = cancellationInfo(h.rate_plan, h.check_in, hotel);
  return {
    type: 'hotel-voucher',
    number: h.supplier_ref,
    title: `Hotel voucher — ${hotel.name}`,
    data: {
      confirmationNumber: h.supplier_ref, supplier: hotel.chain,
      hotel: { id: hotel.id, name: hotel.name, stars: hotel.stars, address: hotel.address, city: hotel.city, lat: hotel.lat, lng: hotel.lng },
      address: hotel.address,
      room: { id: rt.id, name: rt.name, bed: rt.bed, maxOccupancy: rt.max_occupancy, count: h.rooms },
      board: { code: h.board, label: boardLabel(h.board) },
      nights: h.nights, guests: h.guests, rooms: h.rooms, ...(leadGuest ? { leadGuest } : {}),
      checkIn: { date: h.check_in, from: '15:00', display: `${fmtDate(h.check_in)} from 15:00` },
      checkOut: { date: h.check_out, until: '12:00', display: `${fmtDate(h.check_out)} until 12:00` },
      cancellation: { ratePlan: h.rate_plan, freeCancellation: cancel.freeCancellation, freeCancelUntil: h.free_cancel_until ?? null, rule: cancel.text },
      pricePaidMinor: h.price_minor, currency: 'AED',
      notes: ['Present this voucher and a photo ID at check-in.', 'City taxes, if any, are payable at the hotel.'],
    },
  };
}

function confirmationOf(ctx, h, travellers) {
  const hotel = getHotel(ctx.db, h.hotel_id);
  const rt = getRoomType(ctx.db, h.room_type_id);
  const t0 = Array.isArray(travellers) ? travellers[0] : null;
  const leadGuest = t0 && (t0.firstName || t0.lastName) ? `${t0.firstName ?? ''} ${t0.lastName ?? ''}`.trim() : undefined;
  return {
    supplierRef: h.supplier_ref,
    documents: [voucherOf(h, hotel, rt, { leadGuest })],
    data: {
      hotelHoldRef: h.hold_ref, hotelId: h.hotel_id, roomTypeId: h.room_type_id, board: h.board, ratePlan: h.rate_plan,
      checkIn: h.check_in, checkOut: h.check_out, nights: h.nights, rooms: h.rooms, guests: h.guests, freeCancelUntil: h.free_cancel_until ?? null,
    },
  };
}

// ------------------------------------------------------------------------------------------------- holdItem
/**
 * params: { hotelId, roomTypeId, board:'RO'|'BB'|'HB'|'AI', ratePlan:'flex'|'nonref', checkIn, checkOut, rooms, guests }
 */
export async function holdItem(ctx, { basketId, userId, params, expiresAt }) {
  const { db } = ctx;
  const p = normalizeParams(params);
  const nowMs = ctx.now();
  const stay = parseStay(p, nowMs);
  const hotel = getHotel(db, p.hotelId);
  if (!hotel || !hotel.active) throw notFound('Hotel');
  const rt = getRoomType(db, p.roomTypeId);
  if (!rt || rt.hotel_id !== hotel.id) throw notFound('Room type');
  if (!hotelBoards(hotel).includes(p.board)) throw validation(`${boardLabel(p.board)} is not offered by this hotel`);
  if (!availablePlans(stay.checkIn, hotel, nowMs).includes(p.ratePlan)) throw validation('Free cancellation is no longer available for these dates');
  if (rt.max_occupancy * stay.rooms < stay.guests) throw validation(`${rt.name} sleeps ${rt.max_occupancy}; choose more rooms or a larger room`);
  const supplier = resolveSupplier(ctx, hotel.supplier);

  const { netMinor } = stayNetPrice({ baseRateMinor: rt.base_rate_minor, cityCode: hotel.city, stars: hotel.stars, nights: stay.nights,
    rooms: stay.rooms, guests: stay.guests, board: p.board, ratePlan: p.ratePlan });
  const priceMinor = sellPrice(ctx, netMinor, { hotelId: hotel.id, city: hotel.city, stars: hotel.stars, supplier: supplier.name, nights: stay.nights.length });
  const cancel = cancellationInfo(p.ratePlan, stay.checkIn, hotel);
  const holdRef = newId('hh');
  const exp = Number.isFinite(expiresAt) ? expiresAt : nowMs + (ctx.config?.holdMinutes ?? 15) * 60_000;

  // 1) local stock, all nights or nothing
  ctx.tx(() => {
    sweepExpired(ctx, { roomTypeId: rt.id }); // stale holds never block a new one
    if (isClosed(db, hotel.id, rt.id, stay.checkIn, stay.checkOut)) throw new AppError(Codes.SOLD_OUT, 'This hotel is not available for the selected dates', 409);
    reserveNights(db, rt.id, stay.nights, stay.rooms, 'held');
    db.run(`INSERT INTO htl_holds (hold_ref, origin_ref, basket_id, user_id, supplier, hotel_id, room_type_id, board, rate_plan, check_in, check_out,
              nights, rooms, guests, price_minor, net_minor, free_cancel_until, status, expires_at, created_at, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'held', ?, ?, ?)`,
      holdRef, holdRef, basketId ?? null, userId != null ? String(userId) : null, supplier.name, hotel.id, rt.id, p.board, p.ratePlan,
      stay.checkIn, stay.checkOut, stay.nights.length, stay.rooms, stay.guests, priceMinor, netMinor, cancel.freeCancelUntil, exp, nowMs, nowMs);
  });

  // 2) supplier hold; on failure give the room-nights back
  try {
    const r = await supplier.hold({ holdRef, hotelId: hotel.id, roomTypeId: rt.id, checkIn: stay.checkIn, checkOut: stay.checkOut, rooms: stay.rooms, guests: stay.guests });
    db.run('UPDATE htl_holds SET supplier_hold_ref = ?, updated_at = ? WHERE hold_ref = ?', r?.supplierHoldRef ?? null, ctx.now(), holdRef);
  } catch (e) {
    ctx.tx(() => { const h = getHold(db, holdRef); if (h) releaseHoldRow(db, h, 'released', 'supplier_hold_failed', ctx.now()); });
    throw e;
  }

  const h = getHold(db, holdRef);
  return {
    holdRef,
    supplier: supplier.name,
    priceMinor,
    title: `${hotel.name} · ${rt.name}`,
    summary: summaryOf(h, hotel, rt),
    startAt: checkInAt(stay.checkIn, hotel.tz_offset_min),
    endAt: checkOutAt(stay.checkOut, hotel.tz_offset_min),
    meta: { hotelHoldRef: holdRef, hotelId: hotel.id, roomTypeId: rt.id, city: hotel.city, stars: hotel.stars, nights: stay.nights.length },
  };
}

// ------------------------------------------------------------------------------------------------- extend / release
export async function extendHold(ctx, { item, expiresAt }) {
  const { db } = ctx;
  const ref = currentRef(item);
  ctx.tx(() => {
    const h = getHold(db, ref);
    if (!h) throw new AppError(Codes.HOLD_EXPIRED, 'Hotel hold not found', 409);
    if (h.status === 'confirmed') return;
    if (h.status !== 'held') throw new AppError(Codes.HOLD_EXPIRED, 'Hotel hold has expired', 409);
    // Stock is still counted in `held` (only the sweep removes it), so extending an unswept hold is safe.
    db.run(`UPDATE htl_holds SET expires_at = MAX(COALESCE(expires_at, 0), ?), updated_at = ? WHERE hold_ref = ? AND status = 'held'`, expiresAt, ctx.now(), ref);
  });
}

export async function releaseHold(ctx, { item, reason }) {
  const { db } = ctx;
  const ref = currentRef(item);
  if (!ref) return;
  let h;
  const released = ctx.tx(() => {
    h = getHold(db, ref);
    if (!h || h.status !== 'held') return false;
    return releaseHoldRow(db, h, reason === 'hold_expired' ? 'expired' : 'released', reason ?? 'released', ctx.now());
  });
  if (!h) return;
  if (h.status === 'confirmed') {
    ctx.logger?.warn?.('hotels: releaseHold on a confirmed booking ignored (use cancelItem)', { holdRef: ref });
    return;
  }
  if (released && h.supplier_hold_ref) {
    resolveSupplier(ctx, h.supplier).cancel(h.supplier_hold_ref).catch((e) =>
      ctx.logger?.debug?.('hotels: supplier hold cancel failed (ignored)', { holdRef: ref, error: e.message }));
  }
}

// ------------------------------------------------------------------------------------------------- confirm
export async function confirmItem(ctx, { item, travellers }) {
  const { db } = ctx;
  const ref = currentRef(item);
  let h = getHold(db, ref);
  if (!h) throw new AppError(Codes.HOLD_EXPIRED, 'Hotel hold not found', 409);
  if (h.status === 'confirmed') return confirmationOf(ctx, h, travellers); // idempotent replay
  if (h.status !== 'held') throw new AppError(Codes.HOLD_EXPIRED, 'Hotel hold has expired', 409);
  if (isClosed(db, h.hotel_id, h.room_type_id, h.check_in, h.check_out)) {
    throw new AppError(Codes.SOLD_OUT, 'The hotel can no longer accept this booking', 409);
  }
  const supplier = resolveSupplier(ctx, h.supplier);
  let sHold = h.supplier_hold_ref;
  if (!sHold) {
    sHold = (await supplier.hold({ holdRef: ref, hotelId: h.hotel_id, roomTypeId: h.room_type_id, checkIn: h.check_in, checkOut: h.check_out, rooms: h.rooms, guests: h.guests })).supplierHoldRef;
    db.run('UPDATE htl_holds SET supplier_hold_ref = ? WHERE hold_ref = ? AND supplier_hold_ref IS NULL', sHold, ref);
  }
  const { supplierRef } = await supplier.confirm(sHold);
  try {
    ctx.tx(() => {
      const cur = getHold(db, ref);
      if (cur.status === 'confirmed') return;
      if (cur.status !== 'held') throw new AppError(Codes.HOLD_EXPIRED, 'Hotel hold has expired', 409);
      const u = db.run(`UPDATE htl_holds SET status = 'confirmed', supplier_ref = ?, expires_at = NULL, updated_at = ? WHERE hold_ref = ? AND status = 'held'`,
        supplierRef, ctx.now(), ref);
      if (u.changes !== 1) throw new AppError(Codes.CONFLICT, 'Hotel hold changed during confirmation', 409);
      sellHeldNights(db, cur.room_type_id, nightsOf(cur.check_in, cur.check_out), cur.rooms);
    });
  } catch (e) {
    supplier.cancel(supplierRef).catch(() => {});
    throw e;
  }
  h = getHold(db, ref);
  return confirmationOf(ctx, h, travellers);
}

// ------------------------------------------------------------------------------------------------- cancel
/**
 * Cancel a booking (traveller cancel, refund accepted, checkout rollback). Traveller cancellations refund the stay
 * price only on a flexible rate before the deadline; all other reasons are refundable in full.
 */
export async function cancelItem(ctx, { item, reason }) {
  const { db } = ctx;
  const ref = currentRef(item);
  const h = getHold(db, ref);
  if (!h) return { refundableMinor: 0 };
  if (h.status === 'held') { await releaseHold(ctx, { item, reason }); return { refundableMinor: 0 }; }
  if (h.status === 'cancelled') return { refundableMinor: h.refundable_minor ?? 0 };
  if (h.status !== 'confirmed') return { refundableMinor: 0 };

  const nowMs = ctx.now();
  const byTraveller = reason === 'traveller_cancel';
  const refundableMinor = byTraveller
    ? (h.rate_plan === 'flex' && h.free_cancel_until != null && nowMs <= h.free_cancel_until ? h.price_minor : 0)
    : (Number.isInteger(item?.paidAedMinor) && item.paidAedMinor > 0 ? item.paidAedMinor : h.price_minor);

  if (h.supplier_ref) await resolveSupplier(ctx, h.supplier).cancel(h.supplier_ref); // throws → nothing changed locally
  ctx.tx(() => {
    const u = db.run(`UPDATE htl_holds SET status = 'cancelled', refundable_minor = ?, reason = ?, updated_at = ? WHERE hold_ref = ? AND status = 'confirmed'`,
      refundableMinor, String(reason ?? 'cancelled').slice(0, 100), nowMs, ref);
    if (u.changes === 1) releaseNights(db, h.room_type_id, nightsOf(h.check_in, h.check_out), h.rooms, 'sold');
  });
  const after = getHold(db, ref);
  return { refundableMinor: after.refundable_minor ?? refundableMinor };
}

// ------------------------------------------------------------------------------------------------- shiftDates
/**
 * A linked flight moved: move the stay by whole days (round(deltaMs / 1 day)). Amends the booking in place
 * (same confirmation number, same price) — old nights released and new nights taken in ONE transaction, so it is
 * all-or-nothing; if any new night is full it throws SOLD_OUT and the core routes the trip to the help queue.
 */
export async function shiftDates(ctx, { item, deltaMs, startDeltaMs, endDeltaMs, reason }) {
  const { db } = ctx;
  const ref = currentRef(item);
  const h = getHold(db, ref);
  if (!h || h.status !== 'confirmed') throw new AppError(Codes.CONFLICT, 'Hotel booking is not active', 409);
  // Check-in follows the flight's start (outbound arrival), check-out its end (return leg). One-way flights: equal deltas.
  const inDays = Math.round(Number(startDeltaMs ?? deltaMs ?? 0) / DAY_MS);
  let outDays = Math.round(Number(endDeltaMs ?? startDeltaMs ?? deltaMs ?? 0) / DAY_MS);
  const hotel = getHotel(db, h.hotel_id);
  const rt = getRoomType(db, h.room_type_id);
  if (inDays === 0 && outDays === 0) {
    return { startAt: item.startAt ?? checkInAt(h.check_in, hotel.tz_offset_min), endAt: item.endAt ?? checkOutAt(h.check_out, hotel.tz_offset_min),
      data: {}, message: 'Your hotel dates still match your new flight — no change needed.' };
  }
  const newIn = addDays(h.check_in, inDays);
  if (dateToUtc(addDays(h.check_out, outDays)) <= dateToUtc(newIn)) outDays = inDays; // never fewer than the original nights
  const newOut = addDays(h.check_out, outDays);
  if (dateToUtc(newIn) < dateToUtc(todayUtc(ctx.now())) - DAY_MS) throw validation('New check-in date is in the past');
  const freeCancelUntil = h.rate_plan === 'flex' ? cancellationInfo('flex', newIn, hotel).freeCancelUntil : null;

  ctx.tx(() => {
    const cur = getHold(db, ref);
    if (cur.status !== 'confirmed') throw new AppError(Codes.CONFLICT, 'Hotel booking changed', 409);
    if (isClosed(db, hotel.id, rt.id, newIn, newOut)) throw new AppError(Codes.SOLD_OUT, 'Hotel not available on the new dates', 409);
    sweepExpired(ctx, { roomTypeId: rt.id });
    releaseNights(db, rt.id, nightsOf(cur.check_in, cur.check_out), cur.rooms, 'sold');
    reserveNights(db, rt.id, nightsOf(newIn, newOut), cur.rooms, 'sold'); // SOLD_OUT → whole tx rolls back, old nights kept
    db.run(`UPDATE htl_holds SET check_in = ?, check_out = ?, free_cancel_until = ?, reason = ?, updated_at = ? WHERE hold_ref = ? AND status = 'confirmed'`,
      newIn, newOut, freeCancelUntil, `shifted:${String(reason ?? '').slice(0, 80)}`, ctx.now(), ref);
  });
  const nh = getHold(db, ref);
  const conf = confirmationOf(ctx, nh);
  return {
    startAt: checkInAt(newIn, hotel.tz_offset_min),
    endAt: checkOutAt(newOut, hotel.tz_offset_min),
    data: conf.data,
    documents: conf.documents,
    message: `Your stay at ${hotel.name} now runs ${fmtDate(newIn)} – ${fmtDate(newOut)} to match your new flight, at no extra cost.`,
  };
}
