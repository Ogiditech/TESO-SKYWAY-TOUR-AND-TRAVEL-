// OWNED BY AGENT 3 (Flights) — airline cancel/change handling (hard rule 4) and linked date shifts.
//
// Speed: the core runs one disruption.trip job per affected trip (concurrency 8). The FIRST job of a
// disruption plans the WHOLE flight in ONE BEGIN IMMEDIATE transaction (every booking on the flight gets a
// new flight + adjacent seats, new PNR and e-tickets) and makes one airline call per target airline;
// every other job just reads its result from flt_rebookings. 180 passengers ≈ one transaction + one
// supplier round-trip, so alerts go out in seconds, not minutes. Everything is idempotent per
// (disruptionId, holdRef), so job retries and restarts never double-book.
//
// Rebooking rule: the NEXT scheduled flight on the same route (same airline first, then other airlines),
// departing within REBOOK_WINDOW_MS of the original departure, with enough free seats for the whole booking
// (family stays together, adjacent seats where possible) in the same cabin, else a free upgrade to a better
// cabin. Same fare family, priceDeltaMinor = 0. No such flight → refund_offered.
import { AppError } from '../../core/errors.js';
import { CABINS, CABIN_RANK } from './data.js';
import { now, getFlight, flightView, allocatePnr, allocateTicket, airlines, sellableSeats } from './common.js';
import { reserveSeats, ticketDocuments, bookingByHoldRef, invalidateSearch } from './inventory.js';
import { supplierForAirline } from './suppliers.js';

export const REBOOK_WINDOW_MS = 48 * 3_600_000;
const MIN_CONNECT_MS = 60 * 60_000;
const MIN_LEAD_MS = 60 * 60_000;
const EVENT_SENTINEL = '__event__';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** db -> Map<disruptionId, Promise> (one in-flight plan per disruption per process) */
const plans = new WeakMap();

function flightIdOf(event) {
  const r = event?.resource || {};
  return r.flightId || r.flight_id || r.id || null;
}

// ------------------------------------------------------------------ event application

/**
 * Apply the airline's event to the flight record once: cancel → status 'cancelled';
 * change with details.departAt / details.delayMinutes → retimed (stays scheduled);
 * change without new times → status 'changed' (not bookable, passengers moved like a cancellation).
 * @returns {{flight:any, retimed:boolean, deltaMs:number}}
 */
export function applyEvent(ctx, event) {
  const flightId = flightIdOf(event);
  const at = now(ctx);
  const res = ctx.tx((db) => {
    const f = db.get('SELECT * FROM flt_flights WHERE id = ?', flightId);
    if (!f) return null;
    const sentinel = db.get('SELECT data_json FROM flt_rebookings WHERE disruption_id = ? AND hold_ref = ?', event.id, EVENT_SENTINEL);
    if (sentinel) return { flight: f, ...JSON.parse(sentinel.data_json) };
    const d = event.details || {};
    let retimed = false, deltaMs = 0;
    if (event.kind === 'change' && (d.departAt != null || d.delayMinutes != null || d.newDepartAt != null)) {
      const newDep = d.departAt ?? d.newDepartAt ?? f.depart_at + Number(d.delayMinutes) * 60_000;
      const ms = typeof newDep === 'string' ? Date.parse(newDep) : Number(newDep);
      if (Number.isFinite(ms)) {
        deltaMs = ms - f.depart_at;
        retimed = true;
        db.run(`UPDATE flt_flights SET depart_at = ?, arrive_at = ?, updated_at = ? WHERE id = ?`, ms, f.arrive_at + deltaMs, at, f.id);
      }
    }
    if (!retimed) db.run(`UPDATE flt_flights SET status = ?, updated_at = ? WHERE id = ?`, event.kind === 'cancel' ? 'cancelled' : 'changed', at, f.id);
    const info = { retimed, deltaMs };
    db.run(`INSERT INTO flt_rebookings (disruption_id, hold_ref, outcome, from_flight_id, to_flight_id, supplier_status, data_json, created_at)
            VALUES (?, ?, 'event', ?, NULL, 'not_needed', ?, ?)`, event.id, EVENT_SENTINEL, f.id, JSON.stringify(info), at);
    return { flight: db.get('SELECT * FROM flt_flights WHERE id = ?', f.id), ...info };
  });
  invalidateSearch(ctx, true);
  return res;
}

// ------------------------------------------------------------------ listAffected

/** Confirmed flight trip items on the event's flight. */
export async function listAffected(ctx, event) {
  const flightId = flightIdOf(event);
  if (!flightId) return [];
  applyEvent(ctx, event);
  const refs = new Set(ctx.db.all(`SELECT DISTINCT hold_ref FROM flt_seat_holds WHERE flight_id = ? AND status = 'sold'`, flightId).map((r) => r.hold_ref));
  for (const r of ctx.db.all(`SELECT hold_ref FROM flt_rebookings WHERE disruption_id = ? AND hold_ref <> ?`, event.id, EVENT_SENTINEL)) refs.add(r.hold_ref);
  if (!refs.size) return [];
  const list = [...refs];
  const ids = [];
  for (let i = 0; i < list.length; i += 400) {
    const chunk = list.slice(i, i + 400);
    for (const r of ctx.db.all(`SELECT id FROM trip_items WHERE product = 'flights' AND hold_ref IN (${chunk.map(() => '?').join(',')})
                                AND status NOT IN ('cancelled','refunded','cancelling')`, ...chunk)) ids.push(r.id);
  }
  return ids;
}

// ------------------------------------------------------------------ planning (one tx for the whole flight)

function candidateFlights(db, orig, at) {
  const rows = db.all(
    `SELECT * FROM flt_flights WHERE origin = ? AND dest = ? AND status = 'scheduled' AND id <> ?
       AND depart_at >= ? AND depart_at > ? AND depart_at <= ? ORDER BY depart_at`,
    orig.origin, orig.dest, orig.id, orig.depart_at, at + MIN_LEAD_MS, orig.depart_at + REBOOK_WINDOW_MS);
  const same = rows.filter((f) => f.airline === orig.airline);
  const others = rows.filter((f) => f.airline !== orig.airline);
  return [...same, ...others];
}

/** Try to seat the whole booking on `cand` (same cabin, else a better cabin). Returns seats or null. */
function trySeat(db, cand, booking, cabin, at) {
  const rankNeeded = CABIN_RANK[cabin] ?? 1;
  const cabins = CABINS.filter((c) => (CABIN_RANK[c] ?? 1) >= rankNeeded).sort((a, b) => CABIN_RANK[a] - CABIN_RANK[b]);
  for (const c of cabins) {
    if (!sellableSeats(cand.aircraft, cand.capacity).byCabin[c]) continue;
    // savepoint: a failed attempt leaves no rows behind
    try {
      const seats = reserveSeatsSavepoint(db, { flight: cand, cabin: c, n: booking.passengers, seats: null, holdRef: booking.hold_ref, status: 'sold', expiresAt: null, at });
      return { seats, cabin: c, upgraded: c !== cabin };
    } catch (e) {
      if (e.code !== 'SOLD_OUT') throw e;
    }
  }
  return null;
}

let spSeq = 0;
function reserveSeatsSavepoint(db, o) {
  const sp = `flt_sp_${++spSeq}`;
  db.exec(`SAVEPOINT ${sp}`);
  try {
    const r = reserveSeats(db, o);
    db.exec(`RELEASE ${sp}`);
    return r;
  } catch (e) {
    db.exec(`ROLLBACK TO ${sp}`);
    db.exec(`RELEASE ${sp}`);
    throw e;
  }
}

/**
 * Move one segment of a booking to another flight (inside tx). Issues a new PNR and new e-tickets.
 * @returns {object} rebooking data
 */
function moveSegment(ctx, db, booking, segIdx, target, seatInfo, at, event) {
  const segs = JSON.parse(booking.segments_json);
  const old = segs[segIdx];
  db.run(`UPDATE flt_seat_holds SET status = 'moved', updated_at = ? WHERE hold_ref = ? AND flight_id = ? AND status = 'sold'`, at, booking.hold_ref, old.flightId);
  segs[segIdx] = { flightId: target.id, seats: seatInfo.seats.map((s) => s.seat), ...(seatInfo.upgraded ? { cabin: seatInfo.cabin, upgraded: true } : {}) };
  const firstFlight = segIdx === 0 ? target : db.get('SELECT * FROM flt_flights WHERE id = ?', segs[0].flightId);
  const al = airlines(ctx).get(firstFlight.airline);
  const pnr = allocatePnr(db);
  const refs = JSON.parse(booking.supplier_refs_json || '{}');
  const tAl = airlines(ctx).get(target.airline);
  refs[tAl.supplier] = refs[tAl.supplier] || `pending:${event?.id ?? 'shift'}`;
  db.run(`UPDATE flt_tickets SET status = 'exchanged' WHERE booking_id = ? AND status = 'open'`, booking.id);
  for (let i = 0; i < booking.passengers; i++) {
    db.run('INSERT INTO flt_tickets (number, booking_id, pnr, pax_idx, status, created_at) VALUES (?, ?, ?, ?, ?, ?)', allocateTicket(db, al.ticket_prefix), booking.id, pnr, i, 'open', at);
  }
  const hist = { at, event: event ? 'rebooked' : 'shifted', disruptionId: event?.id ?? null, oldPnr: booking.pnr, pnr, fromFlightId: old.flightId, toFlightId: target.id };
  db.run(`UPDATE flt_bookings SET pnr = ?, airline = ?, supplier = ?, supplier_refs_json = ?, segments_json = ?,
            history_json = json_insert(history_json, '$[#]', json(?)), updated_at = ? WHERE id = ?`,
    pnr, al.code, al.supplier, JSON.stringify(refs), JSON.stringify(segs), JSON.stringify(hist), at, booking.id);
  return { oldPnr: booking.pnr, pnr, fromFlightId: old.flightId, toFlightId: target.id, seats: segs[segIdx].seats, cabin: seatInfo.cabin, upgraded: seatInfo.upgraded };
}

/** Plan every not-yet-handled booking on the disrupted flight (single transaction). */
function planFlight(ctx, event, info) {
  const at = now(ctx);
  const orig = info.flight;
  return ctx.tx((db) => {
    const bookings = db.all(
      `SELECT b.* FROM flt_bookings b
        WHERE b.status = 'confirmed'
          AND b.hold_ref IN (SELECT DISTINCT hold_ref FROM flt_seat_holds WHERE flight_id = ? AND status = 'sold')
          AND NOT EXISTS (SELECT 1 FROM flt_rebookings r WHERE r.disruption_id = ? AND r.hold_ref = b.hold_ref)
        ORDER BY b.passengers DESC, b.created_at ASC`, orig.id, event.id);
    if (!bookings.length) return 0;
    const insert = (b, outcome, toFlightId, supplierStatus, data) => db.run(
      `INSERT INTO flt_rebookings (disruption_id, hold_ref, outcome, from_flight_id, to_flight_id, supplier_status, data_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`, event.id, b.hold_ref, outcome, orig.id, toFlightId, supplierStatus, JSON.stringify(data), at);

    if (info.retimed) {
      for (const b of bookings) {
        db.run(`UPDATE flt_bookings SET history_json = json_insert(history_json, '$[#]', json(?)), updated_at = ? WHERE id = ?`,
          JSON.stringify({ at, event: 'retimed', disruptionId: event.id, deltaMs: info.deltaMs }), at, b.id);
        insert(b, 'rebooked', orig.id, 'not_needed', { retimed: true, deltaMs: info.deltaMs, pnr: b.pnr, toFlightId: orig.id });
      }
      return bookings.length;
    }

    const candidates = candidateFlights(db, orig, at);
    for (const b of bookings) {
      const segs = JSON.parse(b.segments_json);
      const segIdx = segs.findIndex((s) => s.flightId === orig.id);
      const prev = segIdx > 0 ? db.get('SELECT arrive_at FROM flt_flights WHERE id = ?', segs[segIdx - 1].flightId) : null;
      const next = segIdx < segs.length - 1 ? db.get('SELECT depart_at FROM flt_flights WHERE id = ?', segs[segIdx + 1].flightId) : null;
      const cabin = segs[segIdx].cabin || b.cabin;
      let done = null;
      for (const cand of candidates) {
        if (prev && cand.depart_at < prev.arrive_at + MIN_CONNECT_MS) continue;
        if (next && cand.arrive_at + MIN_CONNECT_MS > next.depart_at) continue;
        if (segs.some((s) => s.flightId === cand.id)) continue;
        const seatInfo = trySeat(db, cand, b, cabin, at);
        if (!seatInfo) continue;
        done = moveSegment(ctx, db, b, segIdx, cand, seatInfo, at, event);
        done.deltaMs = cand.depart_at - orig.depart_at;
        done.sameAirline = cand.airline === orig.airline;
        insert(b, 'rebooked', cand.id, 'pending', done);
        break;
      }
      if (!done) insert(b, 'refund_offered', null, 'not_needed', { reason: 'no_alternative_within_48h', pnr: b.pnr });
    }
    return bookings.length;
  });
}

/** Tell each target airline about the moved passengers (idempotent per disruption+flight). */
async function confirmWithAirlines(ctx, event) {
  const pending = ctx.db.all(`SELECT DISTINCT to_flight_id FROM flt_rebookings WHERE disruption_id = ? AND supplier_status = 'pending'`, event.id);
  await Promise.all(pending.map(async ({ to_flight_id: flightId }) => {
    const f = getFlight(ctx, flightId);
    const sup = supplierForAirline(ctx, f.airline);
    let ref = null;
    for (let i = 0; ; i++) {
      try { ref = (await sup.confirm(`rebook:${event.id}:${flightId}`)).supplierRef; break; } catch (e) {
        if (i < 4 && e?.transient !== false) { await sleep(100 * (i + 1)); continue; }
        throw e;
      }
    }
    ctx.tx((db) => {
      for (const r of db.all(`SELECT hold_ref FROM flt_rebookings WHERE disruption_id = ? AND to_flight_id = ? AND supplier_status = 'pending'`, event.id, flightId)) {
        const b = db.get('SELECT id, supplier_refs_json FROM flt_bookings WHERE hold_ref = ?', r.hold_ref);
        const refs = JSON.parse(b.supplier_refs_json || '{}');
        refs[sup.name] = ref;
        db.run('UPDATE flt_bookings SET supplier_refs_json = ? WHERE id = ?', JSON.stringify(refs), b.id);
      }
      db.run(`UPDATE flt_rebookings SET supplier_status = 'confirmed' WHERE disruption_id = ? AND to_flight_id = ? AND supplier_status = 'pending'`, event.id, flightId);
    });
  }));
}

/** Ensure the disruption is planned and airline-confirmed (coalesced per process, idempotent in the DB). */
export function ensurePlan(ctx, event) {
  let m = plans.get(ctx.db);
  if (!m) { m = new Map(); plans.set(ctx.db, m); }
  let p = m.get(event.id);
  if (!p) {
    p = (async () => {
      const info = applyEvent(ctx, event);
      if (!info) return;
      planFlight(ctx, event, info);
      await confirmWithAirlines(ctx, event);
      invalidateSearch(ctx, true);
    })();
    m.set(event.id, p);
    p.catch(() => m.delete(event.id)); // a failed attempt is retried by the next job attempt
    p.then(() => setTimeout(() => m.delete(event.id), 120_000).unref?.(), () => {});
  }
  return p;
}

// ------------------------------------------------------------------ handleDisruption

function fmtTime(ctx, f) {
  const v = flightView(ctx, f);
  return `${v.flightNo} ${v.from}→${v.to} departing ${v.departLocal.replace('T', ' ')} (local)`;
}

/** ProductPlugin.handleDisruption — items are the affected flight trip items of ONE trip. */
export async function handleDisruption(ctx, { event, items }) {
  await ensurePlan(ctx, event);
  const out = [];
  for (const it of items) {
    let row = ctx.db.get('SELECT * FROM flt_rebookings WHERE disruption_id = ? AND hold_ref = ?', event.id, it.holdRef);
    if (!row) {
      // booked after the plan ran (should not happen: the flight is closed) → plan again for it
      const info = applyEvent(ctx, event);
      if (info) planFlight(ctx, event, info);
      await confirmWithAirlines(ctx, event);
      row = ctx.db.get('SELECT * FROM flt_rebookings WHERE disruption_id = ? AND hold_ref = ?', event.id, it.holdRef);
    }
    if (!row) { out.push({ itemId: it.id, outcome: 'needs_human', message: 'Booking not found on the affected flight' }); continue; }
    const data = JSON.parse(row.data_json);
    if (row.outcome === 'refund_offered') {
      out.push({ itemId: it.id, outcome: 'refund_offered', message: 'Your flight was cancelled by the airline and there is no alternative flight with enough seats for your party within 48 hours. Tap to get a full refund.' });
      continue;
    }
    const booking = bookingByHoldRef(ctx, it.holdRef);
    const segs = JSON.parse(booking.segments_json);
    const flights = segs.map((s) => getFlight(ctx, s.flightId));
    const target = getFlight(ctx, row.to_flight_id);
    const documents = ticketDocuments(ctx, booking);
    const title = it.title && data.retimed ? it.title : titleForFlights(ctx, flights);
    const message = data.retimed
      ? `The airline changed your flight time. New time: ${fmtTime(ctx, target)}. Your booking ${booking.pnr} stays the same.`
      : `Your flight was ${event.kind === 'cancel' ? 'cancelled' : 'changed'} by the airline. You are rebooked on ${fmtTime(ctx, target)}`
        + `${data.upgraded ? ' with a free upgrade' : ''}, seats ${data.seats.join(', ')}. New booking reference ${booking.pnr}. No extra cost.`;
    out.push({
      itemId: it.id,
      outcome: 'rebooked',
      message,
      replacement: {
        supplierRef: booking.pnr,
        title,
        startAt: flights[0].depart_at,
        endAt: flights[flights.length - 1].arrive_at,
        data: {
          pnr: booking.pnr, previousPnr: data.oldPnr ?? null, fare: booking.fare, cabin: booking.cabin, airline: booking.airline,
          flightIds: segs.map((s) => s.flightId), seats: Object.fromEntries(segs.map((s) => [s.flightId, s.seats])),
          rebookedFrom: row.from_flight_id, rebookedTo: row.to_flight_id, upgraded: !!data.upgraded, disruptionId: event.id,
        },
        documents,
        priceDeltaMinor: 0,
      },
    });
  }
  return out;
}

function titleForFlights(ctx, flights) {
  const first = flights[0], last = flights[flights.length - 1];
  const al = airlines(ctx).get(first.airline)?.name ?? first.airline;
  const isReturn = flights.length >= 2 && last.dest === first.origin;
  const dest = isReturn ? flights[Math.floor(flights.length / 2) - 1]?.dest ?? first.dest : last.dest;
  return `${al} ${first.origin} → ${dest}${isReturn ? ' (return)' : flights.length > 1 ? ` (${flights.length} flights)` : ''} · ${first.flight_no}`;
}

// ------------------------------------------------------------------ shiftDates (linked item moved, e.g. cruise)

/**
 * Best-effort: move every segment of the booking by ~deltaMs onto the closest flight on the same route
 * (same airline first, ±12 h of the target time) with seats for the whole party. Same fare, no extra cost.
 */
export async function shiftDates(ctx, { item, deltaMs, reason }) {
  const booking = bookingByHoldRef(ctx, item.holdRef);
  if (!booking || booking.status !== 'confirmed') throw new AppError('NOT_SUPPORTED', 'Flight booking is not active', 409);
  if (!deltaMs) {
    const segs = JSON.parse(booking.segments_json);
    const fl = segs.map((s) => getFlight(ctx, s.flightId));
    return { startAt: fl[0].depart_at, endAt: fl[fl.length - 1].arrive_at, documents: ticketDocuments(ctx, booking), message: 'No change needed.' };
  }
  const at = now(ctx);
  const moved = ctx.tx((db) => {
    let b = db.get('SELECT * FROM flt_bookings WHERE id = ?', booking.id);
    const segs = JSON.parse(b.segments_json);
    let prevArrive = null;
    const result = [];
    for (let i = 0; i < segs.length; i++) {
      const cur = db.get('SELECT * FROM flt_flights WHERE id = ?', segs[i].flightId);
      const targetT = cur.depart_at + deltaMs;
      const cands = db.all(`SELECT * FROM flt_flights WHERE origin = ? AND dest = ? AND status = 'scheduled' AND id <> ?
                              AND depart_at BETWEEN ? AND ? AND depart_at > ?`,
        cur.origin, cur.dest, cur.id, targetT - 12 * 3_600_000, targetT + 12 * 3_600_000, at + MIN_LEAD_MS)
        .sort((x, y) => (x.airline === cur.airline ? 0 : 1) - (y.airline === cur.airline ? 0 : 1) || Math.abs(x.depart_at - targetT) - Math.abs(y.depart_at - targetT));
      let ok = null;
      for (const c of cands) {
        if (prevArrive != null && c.depart_at < prevArrive + MIN_CONNECT_MS) continue;
        const seatInfo = trySeat(db, c, b, segs[i].cabin || b.cabin, at);
        if (!seatInfo) continue;
        ok = moveSegment(ctx, db, b, i, c, seatInfo, at, null);
        b = db.get('SELECT * FROM flt_bookings WHERE id = ?', booking.id);
        prevArrive = c.arrive_at;
        break;
      }
      if (!ok) throw new AppError('NO_ALTERNATIVE', 'No flight with enough seats near the new date', 409);
      result.push(ok);
    }
    return result;
  });
  const b = bookingByHoldRef(ctx, item.holdRef);
  const segs = JSON.parse(b.segments_json);
  const flights = segs.map((s) => getFlight(ctx, s.flightId));
  // airline confirmation, best effort (seats are already ours locally)
  for (const f of new Set(flights.map((x) => x.airline))) {
    supplierForAirline(ctx, f).confirm(`shift:${b.id}:${b.pnr}`).catch((e) => ctx.logger?.warn?.('airline confirm of date shift failed', { code: e.code }));
  }
  invalidateSearch(ctx, true);
  return {
    startAt: flights[0].depart_at,
    endAt: flights[flights.length - 1].arrive_at,
    data: { pnr: b.pnr, previousPnr: moved[0]?.oldPnr ?? null, flightIds: segs.map((s) => s.flightId), seats: Object.fromEntries(segs.map((s) => [s.flightId, s.seats])), shiftReason: reason ?? null },
    documents: ticketDocuments(ctx, b),
    message: `Your flight moved to ${fmtTime(ctx, flights[0])} to match your trip. New booking reference ${b.pnr}.`,
  };
}
