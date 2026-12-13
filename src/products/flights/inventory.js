// OWNED BY AGENT 3 (Flights) — seat holds, confirmation (PNR + e-tickets), release and cancellation.
//
// Hard rule 1 (never sell a seat twice / never oversell):
//   * every seat change runs inside ctx.tx() (BEGIN IMMEDIATE, single writer);
//   * stale holds on the flight are expired inside the same transaction before availability is read;
//   * one flt_seat_holds row per seat, partial UNIQUE (flight_id, seat) WHERE status IN ('held','sold');
//   * sellable seats are the flight's first `capacity` seats, and cabin capacity is re-checked in the tx;
//   * confirm turns held → sold with a conditional UPDATE whose change count must equal the seats held.
import { AppError, Codes, SupplierError, validation, notFound } from '../../core/errors.js';
import { newId } from '../../core/ids.js';
import { FARE_FAMILIES, TAX_SHARE, supplierNameFor } from './data.js';
import {
  now, parseFare, parseCabin, parsePassengers, priceItinerary, seatFeeMinor, getFlight, flightView, fareInclusions,
  sellableSeats, soldOut, allocatePnr, allocateTicket, airlines, PRODUCT,
} from './common.js';
import { pickSeats } from './seats.js';
import { supplierForAirline } from './suppliers.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ------------------------------------------------------------------ params

/**
 * Normalise holdItem params into segments [{flightId, seats:[]|null}].
 * Accepted shapes:
 *   { flightId: 'FA001-20270115', seats?: ['12A','12B'] }
 *   { flightIds: ['FA001-…','FA002-…'], seats?: {'FA001-…':['12A','12B']} | ['12A','12B'] (first segment) | [['12A'],['30C']] }
 *   { segments: [{ flightId, seats?: [...] }, ...] }
 * plus fare: 'Basic'|'Standard'|'Flex' (default Standard), passengers: 1-9 (default 1), cabin: economy|business.
 */
export function parseHoldParams(params = {}) {
  let segs;
  if (Array.isArray(params.segments) && params.segments.length) {
    segs = params.segments.map((s) => ({ flightId: String(s.flightId || ''), seats: s.seats ?? null }));
  } else {
    let ids = params.flightIds ?? (params.flightId ? [params.flightId] : null) ?? (params.itineraryId ? String(params.itineraryId).split('+') : null);
    if (typeof ids === 'string') ids = ids.split(/[+,]/);
    if (!Array.isArray(ids) || ids.length === 0) throw validation('flightIds (or flightId / segments) is required');
    const seats = params.seats;
    segs = ids.map((id, i) => {
      let s = null;
      if (Array.isArray(seats)) {
        if (seats.length && Array.isArray(seats[0])) s = seats[i] ?? null;
        else if (i === 0) s = seats;
      } else if (seats && typeof seats === 'object') s = seats[id] ?? null;
      return { flightId: String(id), seats: s };
    });
  }
  if (segs.length > 8) throw validation('Too many segments');
  if (new Set(segs.map((s) => s.flightId)).size !== segs.length) throw validation('Each flight may appear once');
  const passengers = parsePassengers(params.passengers ?? params.pax);
  for (const s of segs) {
    if (!s.flightId) throw validation('flightId is required');
    if (s.seats != null) {
      if (!Array.isArray(s.seats)) throw validation('seats must be a list like ["12A","12B"]');
      s.seats = s.seats.map((x) => String(x).toUpperCase().trim());
      if (s.seats.length === 0) s.seats = null;
      else if (s.seats.length !== passengers) throw validation(`Choose exactly ${passengers} seat(s) per flight, or none for automatic seating`);
      else if (new Set(s.seats).size !== s.seats.length) throw validation('Duplicate seat in request');
    }
  }
  return { segments: segs, fare: parseFare(params.fare ?? params.fareFamily), cabin: parseCabin(params.cabin), passengers };
}

// ------------------------------------------------------------------ local seat operations (sync, inside tx)

/** Expire stale holds on a flight (inside tx) so they never block seats. */
function expireStale(db, flightId, at) {
  db.run(`UPDATE flt_seat_holds SET status = 'expired', updated_at = ? WHERE flight_id = ? AND status = 'held' AND expires_at <= ?`, at, flightId, at);
}

/**
 * Reserve seats for `n` passengers on a flight (inside tx). Returns [{seat, type, cabin}].
 * @param {object} o { flight, cabin, n, seats|null, holdRef, status:'held'|'sold', expiresAt, at, allowUpgrade }
 */
export function reserveSeats(db, { flight, cabin, n, seats, holdRef, status, expiresAt, at }) {
  expireStale(db, flight.id, at);
  const { list, map, byCabin } = sellableSeats(flight.aircraft, flight.capacity);
  const taken = new Set(db.all(`SELECT seat FROM flt_seat_holds WHERE flight_id = ? AND status IN ('held','sold')`, flight.id).map((r) => r.seat));
  let cabinTaken = 0;
  for (const s of taken) if (map.get(s)?.cabin === cabin) cabinTaken++;
  if ((byCabin[cabin] || 0) - cabinTaken < n) throw soldOut('Not enough seats left on this flight', { flightId: flight.id, cabin });
  let chosen;
  if (seats) {
    chosen = seats.map((code) => {
      const s = map.get(code);
      if (!s) throw validation(`Seat ${code} does not exist on this flight`);
      if (s.cabin !== cabin) throw validation(`Seat ${code} is not in ${cabin}`);
      if (taken.has(code)) throw soldOut(`Seat ${code} is no longer available`, { flightId: flight.id, seat: code });
      return s;
    });
  } else {
    chosen = pickSeats(list.filter((s) => s.cabin === cabin && !taken.has(s.seat)), n);
    if (!chosen) throw soldOut('Not enough seats left on this flight', { flightId: flight.id, cabin });
  }
  chosen.forEach((s, idx) => {
    try {
      db.run(`INSERT INTO flt_seat_holds (id, hold_ref, flight_id, seat, cabin, pax_idx, status, expires_at, created_at, updated_at)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, newId('fsh'), holdRef, flight.id, s.seat, cabin, idx, status, expiresAt ?? null, at, at);
    } catch (e) {
      if (/UNIQUE/i.test(String(e.message))) throw soldOut(`Seat ${s.seat} is no longer available`, { flightId: flight.id, seat: s.seat });
      throw e;
    }
  });
  return chosen.map((s) => ({ seat: s.seat, type: s.type, cabin: s.cabin, row: s.row, col: s.col }));
}

function releaseLocal(ctx, holdRef, toStatus = 'released') {
  const at = now(ctx);
  return ctx.tx((db) => {
    db.run(`UPDATE flt_seat_holds SET status = ?, updated_at = ? WHERE hold_ref = ? AND status = 'held'`, toStatus, at, holdRef);
    return db.run(`UPDATE flt_holds SET status = ?, updated_at = ? WHERE hold_ref = ? AND status = 'held'`, toStatus, at, holdRef).changes;
  });
}

async function withRetry(fn, retries = 1) {
  for (let i = 0; ; i++) {
    try { return await fn(); } catch (e) {
      if (e?.transient && i < retries) { await sleep(50 * (i + 1)); continue; }
      throw e;
    }
  }
}

function titleFor(ctx, flights) {
  const first = flights[0], last = flights[flights.length - 1];
  const isReturn = flights.length >= 2 && last.dest === first.origin;
  const dest = isReturn ? flights[Math.floor(flights.length / 2) - 1]?.dest ?? first.dest : last.dest;
  const al = airlines(ctx).get(first.airline)?.name ?? first.airline;
  return `${al} ${first.origin} → ${dest}${isReturn ? ' (return)' : flights.length > 1 ? ` (${flights.length} flights)` : ''} · ${first.flight_no}`;
}

// ------------------------------------------------------------------ holdItem

/**
 * ProductPlugin.holdItem — see parseHoldParams for params.
 * @returns {Promise<{holdRef, supplier, priceMinor, title, summary, startAt, endAt, meta}>}
 */
export async function holdItem(ctx, { basketId = null, userId = null, params, expiresAt }) {
  const p = parseHoldParams(params);
  const at = now(ctx);
  const exp = expiresAt ?? at + (ctx.config?.holdMinutes ?? 15) * 60_000;
  const flights = p.segments.map((s) => {
    const f = getFlight(ctx, s.flightId);
    if (!f) throw notFound('Flight');
    if (f.status !== 'scheduled') throw new AppError('FLIGHT_UNAVAILABLE', 'This flight is no longer bookable', 409, { flightId: f.id });
    if (f.depart_at <= at + 30 * 60_000) throw new AppError('FLIGHT_UNAVAILABLE', 'This flight departs too soon to book', 409, { flightId: f.id });
    if (!sellableSeats(f.aircraft, f.capacity).byCabin[p.cabin]) throw validation(`No ${p.cabin} cabin on flight ${f.flight_no}`);
    return f;
  });
  const holdRef = newId('flh');
  const price = priceItinerary(ctx, flights, p.fare, p.cabin, p.passengers);

  // 1) local inventory first, atomically (all segments or nothing)
  const reserved = ctx.tx((db) => {
    const out = [];
    p.segments.forEach((s, i) => {
      const f = db.get('SELECT * FROM flt_flights WHERE id = ?', flights[i].id);
      if (f.status !== 'scheduled') throw new AppError('FLIGHT_UNAVAILABLE', 'This flight is no longer bookable', 409, { flightId: f.id });
      out.push(reserveSeats(db, { flight: f, cabin: p.cabin, n: p.passengers, seats: s.seats, holdRef, status: 'held', expiresAt: exp, at }));
    });
    const seatFees = p.segments.reduce((a, s, i) => a + (s.seats ? out[i].reduce((b, x) => b + seatFeeMinor(p.fare, x.type), 0) : 0), 0);
    const total = price.totalMinor + seatFees;
    const segmentsJson = p.segments.map((s, i) => ({ flightId: flights[i].id, seats: out[i].map((x) => x.seat), chosen: !!s.seats }));
    db.run(`INSERT INTO flt_holds (hold_ref, basket_id, user_id, status, fare, cabin, passengers, segments_json, suppliers_json, price_minor, price_json, expires_at, created_at, updated_at)
            VALUES (?, ?, ?, 'held', ?, ?, ?, ?, '{}', ?, ?, ?, ?, ?)`,
      holdRef, basketId, userId == null ? null : String(userId), p.fare, p.cabin, p.passengers, JSON.stringify(segmentsJson), total,
      JSON.stringify({ ...price, seatFeesMinor: seatFees }), exp, at, at);
    return { seats: out, seatFees, total };
  });

  // 2) airline(s) hold; on failure give the seats back
  const supplierRefs = {};
  try {
    const byAirline = groupByAirline(flights);
    for (const [code, fl] of byAirline) {
      const sup = supplierForAirline(ctx, code);
      const r = await withRetry(() => sup.hold({ holdRef, flightIds: fl.map((f) => f.id), passengers: p.passengers, fare: p.fare, cabin: p.cabin }));
      supplierRefs[sup.name] = r?.supplierHoldRef ?? null;
    }
  } catch (e) {
    releaseLocal(ctx, holdRef, 'released');
    for (const name of Object.keys(supplierRefs)) ctx.suppliers?.get?.(name)?.cancel(holdRef).catch(() => {});
    if (e instanceof AppError) throw e;
    throw new SupplierError('airline', 'hold', 'Airline did not confirm the seat hold');
  }
  ctx.db.run('UPDATE flt_holds SET suppliers_json = ? WHERE hold_ref = ?', JSON.stringify(supplierRefs), holdRef);
  invalidateSearch(ctx);

  const segViews = flights.map((f, i) => ({ ...flightView(ctx, f), seats: reserved.seats[i].map((x) => x.seat), seatTypes: reserved.seats[i].map((x) => x.type) }));
  return {
    holdRef,
    supplier: supplierNameFor(flights[0].airline),
    priceMinor: reserved.total,
    title: titleFor(ctx, flights),
    summary: {
      segments: segViews, fare: p.fare, cabin: p.cabin, passengers: p.passengers, inclusions: fareInclusions(p.fare),
      price: { fareMinor: price.baseMinor, markupMinor: price.markupMinor, seatFeesMinor: reserved.seatFees, totalMinor: reserved.total, taxesIncludedMinor: price.taxesMinor },
    },
    startAt: flights[0].depart_at,
    endAt: flights[flights.length - 1].arrive_at,
    meta: { flightIds: flights.map((f) => f.id), fare: p.fare, cabin: p.cabin, passengers: p.passengers, from: flights[0].origin, to: flights[flights.length - 1].dest, airline: flights[0].airline },
  };
}

function groupByAirline(flights) {
  const m = new Map();
  for (const f of flights) { if (!m.has(f.airline)) m.set(f.airline, []); m.get(f.airline).push(f); }
  return m;
}

/** Cached search results carry seat counts; drop them when inventory moves a lot (cheap, prefix delete). */
let lastInvalidate = 0;
export function invalidateSearch(ctx, force = false) {
  const t = Date.now();
  if (!force && t - lastInvalidate < 2_000) return; // at most every 2 s under load (search stays cached)
  lastInvalidate = t;
  ctx.cache?.delPrefix?.('search:flights:');
  ctx.cache?.delPrefix?.('flights:calendar:');
}

// ------------------------------------------------------------------ extend / release

export async function extendHold(ctx, { item, expiresAt }) {
  const at = now(ctx);
  ctx.tx((db) => {
    const h = db.get('SELECT * FROM flt_holds WHERE hold_ref = ?', item.holdRef);
    if (!h || h.status !== 'held' || h.expires_at <= at) throw new AppError(Codes.HOLD_EXPIRED, 'Seat hold has expired', 409);
    const expected = h.passengers * JSON.parse(h.segments_json).length;
    const u = db.run(`UPDATE flt_seat_holds SET expires_at = ?, updated_at = ? WHERE hold_ref = ? AND status = 'held' AND expires_at > ?`, expiresAt, at, item.holdRef, at);
    if (u.changes !== expected) throw new AppError(Codes.HOLD_EXPIRED, 'Seat hold has expired', 409);
    db.run('UPDATE flt_holds SET expires_at = ?, updated_at = ? WHERE hold_ref = ?', expiresAt, at, item.holdRef);
  });
}

/** Idempotent; never throws for an unknown / already released hold. */
export async function releaseHold(ctx, { item, reason }) {
  if (!item?.holdRef) return;
  const changed = releaseLocal(ctx, item.holdRef, reason === 'hold_expired' ? 'expired' : 'released');
  if (changed) {
    const h = ctx.db.get('SELECT suppliers_json FROM flt_holds WHERE hold_ref = ?', item.holdRef);
    for (const name of Object.keys(JSON.parse(h?.suppliers_json || '{}'))) {
      ctx.suppliers?.get?.(name)?.cancel(item.holdRef).catch(() => {}); // best effort, outside any tx
    }
  }
}

/** Sweep: mark expired holds (availability already ignores them; this keeps tables tidy). */
export function expireHolds(ctx) {
  const at = now(ctx);
  return ctx.tx((db) => {
    db.run(`UPDATE flt_seat_holds SET status = 'expired', updated_at = ? WHERE status = 'held' AND expires_at <= ?`, at, at);
    return db.run(`UPDATE flt_holds SET status = 'expired', updated_at = ? WHERE status = 'held' AND expires_at <= ?`, at, at).changes;
  });
}

// ------------------------------------------------------------------ confirm

export function bookingByHoldRef(ctx, holdRef) {
  return ctx.db.get('SELECT * FROM flt_bookings WHERE hold_ref = ?', holdRef);
}

/** Build e-ticket documents for a booking row. */
export function ticketDocuments(ctx, booking) {
  const segs = JSON.parse(booking.segments_json);
  const pax = JSON.parse(booking.pax_json);
  const tickets = ctx.db.all(`SELECT number, pax_idx FROM flt_tickets WHERE booking_id = ? AND status = 'open' ORDER BY pax_idx`, booking.id);
  const flights = segs.map((s) => ({ seg: s, f: getFlight(ctx, s.flightId) }));
  const o = flights[0].f.origin, last = flights[flights.length - 1].f.dest;
  const route = flights.length >= 2 && last === o ? `${o} ⇄ ${flights[Math.floor(flights.length / 2) - 1].f.dest}` : `${o} → ${last}`;
  const inc = FARE_FAMILIES[booking.fare].inclusions;
  return tickets.map((t) => {
    const p = pax[t.pax_idx] || { firstName: 'Passenger', lastName: String(t.pax_idx + 1) };
    const name = `${p.lastName ?? ''}/${p.firstName ?? ''}`.toUpperCase();
    return {
      type: 'e-ticket',
      number: t.number,
      title: `E-ticket ${route} · ${name}`,
      data: {
        pnr: booking.pnr, ticketNumber: t.number, passenger: { name, type: p.type || 'adult', idx: t.pax_idx },
        fare: booking.fare, cabin: booking.cabin,
        baggage: { cabinKg: inc.cabinBagKg, checkedBags: inc.checkedBags, checkedKg: inc.checkedBagKg },
        changes: inc.changes, refund: inc.refund,
        segments: flights.map(({ seg, f }) => ({ ...flightView(ctx, f), seat: seg.seats[t.pax_idx] ?? null })),
        issuedAt: booking.updated_at,
      },
    };
  });
}

function bookingResult(ctx, booking) {
  const segs = JSON.parse(booking.segments_json);
  return {
    supplierRef: booking.pnr,
    documents: ticketDocuments(ctx, booking),
    data: {
      pnr: booking.pnr, airline: booking.airline, fare: booking.fare, cabin: booking.cabin, passengers: booking.passengers,
      flightIds: segs.map((s) => s.flightId), seats: Object.fromEntries(segs.map((s) => [s.flightId, s.seats])),
      airlineRefs: JSON.parse(booking.supplier_refs_json),
    },
  };
}

function paxFromTravellers(travellers, n) {
  const out = [];
  for (let i = 0; i < n; i++) {
    const t = Array.isArray(travellers) ? travellers[i] : null;
    out.push({ idx: i, firstName: t?.firstName ? String(t.firstName).slice(0, 60) : 'Passenger', lastName: t?.lastName ? String(t.lastName).slice(0, 60) : String(i + 1), type: t?.type || 'adult' });
  }
  return out;
}

/** ProductPlugin.confirmItem — idempotent per item.holdRef. */
export async function confirmItem(ctx, { item, travellers = [], checkoutId = null }) {
  const existing = bookingByHoldRef(ctx, item.holdRef);
  if (existing) return bookingResult(ctx, existing);
  const h = ctx.db.get('SELECT * FROM flt_holds WHERE hold_ref = ?', item.holdRef);
  if (!h) throw notFound('Flight hold');
  if (h.status !== 'held' && h.status !== 'confirmed') throw new AppError(Codes.HOLD_EXPIRED, 'Seat hold is no longer active', 409);
  const segs = JSON.parse(h.segments_json);
  const flights = segs.map((s) => getFlight(ctx, s.flightId));
  const closed = flights.find((f) => !f || f.status !== 'scheduled');
  if (closed) throw new AppError('FLIGHT_UNAVAILABLE', 'This flight was cancelled or changed by the airline', 409, { flightId: closed?.id });

  // airline confirmation first (idempotent per holdRef); transient errors propagate so the core retries
  const refs = {};
  for (const [code] of groupByAirline(flights)) {
    const sup = supplierForAirline(ctx, code);
    const r = await sup.confirm(item.holdRef);
    refs[sup.name] = r.supplierRef;
  }

  const at = now(ctx);
  let booking;
  try {
    booking = ctx.tx((db) => {
      const again = db.get('SELECT * FROM flt_bookings WHERE hold_ref = ?', item.holdRef);
      if (again) return again;
      const expected = h.passengers * segs.length;
      const u = db.run(`UPDATE flt_seat_holds SET status = 'sold', expires_at = NULL, updated_at = ? WHERE hold_ref = ? AND status = 'held'`, at, item.holdRef);
      if (u.changes !== expected) throw new AppError(Codes.HOLD_EXPIRED, 'Seat hold is no longer active', 409);
      const hu = db.run(`UPDATE flt_holds SET status = 'confirmed', updated_at = ? WHERE hold_ref = ? AND status = 'held'`, at, item.holdRef);
      if (hu.changes !== 1) throw new AppError(Codes.HOLD_EXPIRED, 'Seat hold is no longer active', 409);
      const id = newId('flb');
      const pnr = allocatePnr(db);
      const al = airlines(ctx).get(flights[0].airline);
      db.run(`INSERT INTO flt_bookings (id, hold_ref, pnr, status, airline, supplier, supplier_refs_json, fare, cabin, passengers, segments_json, pax_json, price_minor, checkout_id, history_json, created_at, updated_at)
              VALUES (?, ?, ?, 'confirmed', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        id, item.holdRef, pnr, al.code, al.supplier, JSON.stringify(refs), h.fare, h.cabin, h.passengers,
        JSON.stringify(segs.map((s) => ({ flightId: s.flightId, seats: s.seats }))), JSON.stringify(paxFromTravellers(travellers, h.passengers)),
        h.price_minor, checkoutId, JSON.stringify([{ at, event: 'issued', pnr }]), at, at);
      for (let i = 0; i < h.passengers; i++) {
        db.run('INSERT INTO flt_tickets (number, booking_id, pnr, pax_idx, status, created_at) VALUES (?, ?, ?, ?, ?, ?)',
          allocateTicket(db, al.ticket_prefix), id, pnr, i, 'open', at);
      }
      return db.get('SELECT * FROM flt_bookings WHERE id = ?', id);
    });
  } catch (e) {
    if (e.code === Codes.HOLD_EXPIRED) for (const name of Object.keys(refs)) ctx.suppliers?.get?.(name)?.cancel(item.holdRef).catch(() => {});
    throw e;
  }
  return bookingResult(ctx, booking);
}

// ------------------------------------------------------------------ cancel

/** Refundable amount (AED minor) for a traveller cancellation under the fare rules. */
export function refundableFor({ fare, passengers, priceMinor, departAt, at }) {
  const fam = FARE_FAMILIES[fare];
  if (departAt != null && departAt <= at) return 0; // no-show / flown
  if (fam.inclusions.refund === 'full') return priceMinor;
  if (fam.inclusions.refund === 'fee') return Math.max(0, priceMinor - fam.refundFeeMinor * passengers);
  return Math.round(priceMinor * TAX_SHARE); // Basic: government taxes only
}

/**
 * ProductPlugin.cancelItem — supplier cancel of a confirmed booking (traveller cancel, checkout rollback,
 * accepted refund offer). Releases the seats. Idempotent.
 * @returns {Promise<{refundableMinor:number}>}
 */
export async function cancelItem(ctx, { item, reason = 'traveller_cancel' }) {
  const booking = bookingByHoldRef(ctx, item.holdRef);
  const priceMinor = item.priceMinor ?? booking?.price_minor ?? 0;
  if (!booking) {
    // never confirmed locally: just give the seats back
    await releaseHold(ctx, { item, reason: 'cancelled' });
    return { refundableMinor: reason === 'traveller_cancel' ? 0 : priceMinor };
  }
  const at = now(ctx);
  const segs = JSON.parse(booking.segments_json);
  const firstFlight = getFlight(ctx, segs[0].flightId);
  const refundableMinor = reason === 'traveller_cancel'
    ? refundableFor({ fare: booking.fare, passengers: booking.passengers, priceMinor, departAt: firstFlight?.depart_at, at })
    : priceMinor;
  const changed = ctx.tx((db) => {
    const u = db.run(`UPDATE flt_bookings SET status = 'cancelled', history_json = json_insert(history_json, '$[#]', json(?)), updated_at = ? WHERE id = ? AND status = 'confirmed'`,
      JSON.stringify({ at, event: 'cancelled', reason, refundableMinor }), at, booking.id);
    if (u.changes === 1) {
      db.run(`UPDATE flt_seat_holds SET status = 'cancelled', updated_at = ? WHERE hold_ref = ? AND status IN ('sold','held')`, at, item.holdRef);
      db.run(`UPDATE flt_tickets SET status = 'void' WHERE booking_id = ? AND status = 'open'`, booking.id);
      db.run(`UPDATE flt_holds SET status = 'cancelled', updated_at = ? WHERE hold_ref = ?`, at, item.holdRef);
    }
    return u.changes === 1;
  });
  if (changed) {
    for (const [name, ref] of Object.entries(JSON.parse(booking.supplier_refs_json || '{}'))) {
      const sup = ctx.suppliers?.get?.(name);
      if (sup) await withRetry(() => sup.cancel(ref), 2).catch((e) => ctx.logger?.warn?.('airline cancel failed (seats already released)', { supplier: name, code: e.code }));
    }
    invalidateSearch(ctx);
  }
  return { refundableMinor };
}

export { PRODUCT };
