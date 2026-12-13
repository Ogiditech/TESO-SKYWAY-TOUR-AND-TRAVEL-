// OWNED BY AGENT 6 (CRUISES) — booking contract: hold / extend / release / confirm / cancel / traveller validation.
//
// Hard rule 1: a cabin on a sailing is held or sold at most once. holdItem runs inside ctx.tx() (BEGIN IMMEDIATE):
//   1. flip this cabin's expired 'held' rows to 'expired'
//   2. INSERT the new 'held' row — the partial UNIQUE index uq_crz_cabin_active(sailing_id, cabin_id)
//      WHERE status IN ('held','sold') makes a second active row impossible → SOLD_OUT.
// Only then is the supplier called; if it fails the local row is released. confirmItem turns held → sold with a
// conditional UPDATE (changes === 1).
import { AppError, Codes, notFound, validation } from '../../core/errors.js';
import { newId } from '../../core/ids.js';
import * as repo from './repo.js';
import { priceCabin, refundableFor, DAY_MS } from './pricing.js';
import { supplierByLineId } from './suppliers.js';
import { CATEGORY_LABEL } from './data.js';

export const HOLD_MS = 15 * 60_000;
const nowOf = (ctx) => (typeof ctx.now === 'function' ? ctx.now() : Date.now());
const isUnique = (e) => /UNIQUE|constraint/i.test(String(e?.message));

/** Resolve the supplier instance for a line (prefer the registered one in ctx.suppliers). */
export function supplierFor(ctx, lineId) {
  const s = supplierByLineId(lineId);
  if (!s) throw new AppError(Codes.SUPPLIER_ERROR, 'Cruise line unavailable', 502);
  return ctx.suppliers?.get?.(s.name) || s;
}

function titleOf(s, shipName) { return `${shipName} · ${s.nights}-night ${s.route_name}`; }

/**
 * params: { sailingId, cabinId, guests }
 * Returns priceMinor = amount payable NOW (deposit, or the full total when departure is < 90 days away);
 * meta carries totalMinor / depositMinor / balanceMinor / finalDueAt so payments can schedule the final payment.
 */
export async function holdItem(ctx, { basketId = null, userId = null, params = {}, expiresAt } = {}) {
  const { db } = ctx;
  const now = nowOf(ctx);
  const sailingId = params.sailingId != null ? String(params.sailingId) : '';
  const cabinId = params.cabinId != null ? String(params.cabinId) : '';
  const guests = params.guests == null ? 2 : Number(params.guests);
  if (!sailingId) throw validation('sailingId is required');
  if (!cabinId) throw validation('cabinId is required');
  if (!Number.isInteger(guests) || guests < 1 || guests > 8) throw validation('guests must be a whole number between 1 and 8');

  const s = repo.sailing(db, sailingId);
  if (!s) throw notFound('Sailing');
  if (s.status !== 'scheduled') throw new AppError(Codes.SOLD_OUT, 'This sailing is no longer available', 409);
  if (s.depart_at <= now + DAY_MS) throw validation('This sailing departs too soon to book online');
  const c = repo.cabin(db, cabinId);
  if (!c || c.ship_id !== s.ship_id) throw notFound('Cabin');
  if (guests > c.max_guests) throw validation(`Cabin ${c.number} sleeps at most ${c.max_guests} guests`, { maxGuests: c.max_guests, guests });

  const line = repo.line(db, s.line_id);
  const ship = repo.ship(db, s.ship_id);
  const fareMinor = repo.fare(db, s.id, c.category);
  if (fareMinor == null) throw new AppError(Codes.SOLD_OUT, 'This cabin category is not on sale', 409);
  const price = priceCabin(ctx, { sailing: s, line, category: c.category, fareMinor, priceFactor: c.price_factor, guests, now });
  const supplier = supplierFor(ctx, s.line_id);
  const holdRef = newId('crzh');
  const exp = Number.isFinite(expiresAt) ? expiresAt : now + HOLD_MS;

  ctx.tx(() => {
    db.run(`UPDATE crz_cabin_holds SET status = 'expired', updated_at = ? WHERE sailing_id = ? AND cabin_id = ? AND status = 'held' AND expires_at <= ?`,
      now, s.id, c.id, now);
    try {
      db.run(`INSERT INTO crz_cabin_holds (id, hold_ref, sailing_id, cabin_id, basket_id, user_id, guests, status, expires_at, price_json, supplier, created_at, updated_at)
              VALUES (?, ?, ?, ?, ?, ?, ?, 'held', ?, ?, ?, ?, ?)`,
        newId('crzr'), holdRef, s.id, c.id, basketId, userId != null ? String(userId) : null, guests, exp, JSON.stringify(price), supplier.name, now, now);
    } catch (e) {
      if (isUnique(e)) throw new AppError(Codes.SOLD_OUT, `Cabin ${c.number} has just been taken. Please choose another cabin.`, 409, { cabinId: c.id });
      throw e;
    }
  });

  try {
    const r = await supplier.hold({ holdRef, sailingId: s.id, cabinNumber: c.number, guests });
    db.run('UPDATE crz_cabin_holds SET supplier_hold_ref = ?, updated_at = ? WHERE hold_ref = ?', r?.supplierHoldRef ?? null, nowOf(ctx), holdRef);
  } catch (e) {
    ctx.tx(() => db.run(`UPDATE crz_cabin_holds SET status = 'released', updated_at = ? WHERE hold_ref = ? AND status = 'held'`, nowOf(ctx), holdRef));
    throw e;
  }

  const meta = {
    sailingId: s.id, cabinId: c.id, cabinNumber: c.number, deck: c.deck, position: c.position, category: c.category, sizeM2: c.size_m2,
    maxGuests: c.max_guests, guests, line: line.name, lineCode: line.code, ship: ship.name, departAt: s.depart_at, returnAt: s.return_at,
    nights: s.nights, destination: s.destination, departurePort: s.departure_port,
    totalMinor: price.totalMinor, depositMinor: price.depositMinor, balanceMinor: price.balanceMinor, finalDueAt: price.finalDueAt,
    fullPaymentNow: price.fullPaymentNow, payNowMinor: price.depositMinor, paymentPlan: price.fullPaymentNow ? 'full' : 'deposit',
    breakdown: price.breakdown, currency: 'AED',
  };
  return {
    holdRef, supplier: supplier.name, priceMinor: price.depositMinor, title: titleOf(s, ship.name),
    summary: {
      line: line.name, ship: ship.name, route: s.route_name, destination: repo.destName(s.destination), departurePort: repo.portName(s.departure_port),
      nights: s.nights, cabin: c.number, deck: c.deck, category: CATEGORY_LABEL[c.category]?.en ?? c.category, guests,
      totalMinor: price.totalMinor, payNowMinor: price.depositMinor, balanceMinor: price.balanceMinor, finalDueAt: price.finalDueAt,
    },
    startAt: s.depart_at, endAt: s.return_at, meta,
  };
}

export async function extendHold(ctx, { item, expiresAt }) {
  const { db } = ctx;
  const now = nowOf(ctx);
  const u = db.run(`UPDATE crz_cabin_holds SET expires_at = MAX(expires_at, ?), updated_at = ? WHERE hold_ref = ? AND status = 'held' AND expires_at > ?`,
    expiresAt, now, item.holdRef, now);
  if (u.changes === 1) return;
  const h = repo.holdByRef(db, item.holdRef);
  if (h?.status === 'sold') return;
  throw new AppError(Codes.HOLD_EXPIRED, 'The cabin hold has expired', 409);
}

/** Idempotent; never throws for an already released hold. */
export async function releaseHold(ctx, { item, reason = 'released' } = {}) {
  const { db } = ctx;
  const h = item?.holdRef ? repo.holdByRef(db, item.holdRef) : null;
  if (!h) return;
  // A row that reached 'sold' but whose basket item failed to record the confirmation (confirm_failed) is
  // released too, unless it already belongs to a trip.
  const mayReleaseSold = /^(confirm_failed|add_failed)/.test(String(reason)) && !h.trip_item_id
    && !db.get('SELECT id FROM trip_items WHERE hold_ref = ? LIMIT 1', h.hold_ref);
  const u = db.run(`UPDATE crz_cabin_holds SET status = 'released', updated_at = ? WHERE hold_ref = ? AND (status = 'held' OR (status = 'sold' AND ? = 1))`,
    nowOf(ctx), h.hold_ref, mayReleaseSold ? 1 : 0);
  if (u.changes !== 1) return;
  try {
    const s = repo.sailing(db, h.sailing_id);
    await supplierFor(ctx, s.line_id).cancel(h.supplier_ref || h.supplier_hold_ref || h.hold_ref);
  } catch (e) {
    ctx.logger?.warn?.('cruise supplier release failed (local hold already released)', { holdRef: h.hold_ref, code: e.code });
  }
}

/** Pick the travellers sailing in this cabin: explicitly tagged ones, else the first `guests`. */
export function cabinGuests(item, travellers = []) {
  const list = Array.isArray(travellers) ? travellers : [];
  const tagged = list.filter((t) => t && (t.itemId === item.id || (Array.isArray(t.itemIds) && t.itemIds.includes(item.id))));
  const n = item.meta?.guests ?? item.params?.guests ?? 2;
  return (tagged.length ? tagged : list).slice(0, n);
}

/** Documents for a sold cabin. */
export function buildConfirmation(db, { hold, supplierRef, guestNames = [], paidNowMinor = null }) {
  const s = repo.sailing(db, hold.sailing_id);
  const c = repo.cabin(db, hold.cabin_id);
  const line = repo.line(db, s.line_id);
  const ship = repo.ship(db, s.ship_id);
  const price = JSON.parse(hold.price_json || '{}');
  const days = repo.itinerary(s);
  const first = days[0] || {}; const last = days[days.length - 1] || {};
  const data = {
    sailingId: s.id, line: line.name, lineCode: line.code, ship: ship.name, route: s.route_name, destination: repo.destName(s.destination),
    cabin: c.number, cabinId: c.id, deck: c.deck, position: c.position, category: c.category, sizeM2: c.size_m2, maxGuests: c.max_guests,
    guests: hold.guests, guestNames,
    embarkation: { port: repo.portName(s.departure_port), date: first.date, time: first.depart, at: s.depart_at },
    disembarkation: { port: last.port, date: last.date, time: last.arrive, at: s.return_at },
    nights: s.nights, itinerary: days, itineraryVersion: s.version,
    totalMinor: price.totalMinor, depositPaidMinor: paidNowMinor ?? price.depositMinor, balanceMinor: price.balanceMinor,
    finalDueAt: price.finalDueAt, fullPaymentNow: price.fullPaymentNow, breakdown: price.breakdown, currency: 'AED',
  };
  return {
    data,
    documents: [{ type: 'cruise-confirmation', number: supplierRef, title: `Cruise confirmation ${supplierRef} · ${ship.name}`, data }],
  };
}

/** Idempotent per item.holdRef. */
export async function confirmItem(ctx, { item, travellers = [] }) {
  const { db } = ctx;
  let h = repo.holdByRef(db, item.holdRef);
  if (!h) throw new AppError(Codes.HOLD_EXPIRED, 'The cabin hold was not found', 409);
  if (h.status === 'sold' && h.confirm_json) return JSON.parse(h.confirm_json);
  if (h.status !== 'held') throw new AppError(Codes.HOLD_EXPIRED, 'The cabin hold has expired', 409);
  const s = repo.sailing(db, h.sailing_id);
  if (s.status !== 'scheduled') throw new AppError(Codes.SOLD_OUT, 'This sailing has been cancelled by the cruise line', 409);
  const supplier = supplierFor(ctx, s.line_id);
  const { supplierRef } = await supplier.confirm(h.supplier_hold_ref || h.hold_ref);

  const guestNames = cabinGuests(item, travellers).map((t) => [t?.firstName, t?.lastName].filter(Boolean).join(' ')).filter(Boolean);
  const { data, documents } = buildConfirmation(db, { hold: h, supplierRef, guestNames });
  const result = { supplierRef, documents, data: { ...data, confirmationNumber: supplierRef } };
  const changed = ctx.tx(() => db.run(`UPDATE crz_cabin_holds SET status = 'sold', supplier_ref = ?, confirm_json = ?, updated_at = ? WHERE hold_ref = ? AND status = 'held'`,
    supplierRef, JSON.stringify(result), nowOf(ctx), h.hold_ref).changes);
  if (changed === 1) return result;
  h = repo.holdByRef(db, item.holdRef);
  if (h?.status === 'sold' && h.confirm_json) return JSON.parse(h.confirm_json); // concurrent confirm won
  try { await supplier.cancel(supplierRef); } catch { /* best effort */ }
  throw new AppError(Codes.HOLD_EXPIRED, 'The cabin hold expired before confirmation', 409);
}

/** Supplier cancel of a booked (or confirmed-in-basket) cabin. Returns the refundable AED amount. */
export async function cancelItem(ctx, { item, reason = 'cancel' }) {
  const { db } = ctx;
  const now = nowOf(ctx);
  const h = repo.currentHoldFor(db, item);
  const paid = Number.isInteger(item.paidAedMinor) ? item.paidAedMinor : (item.priceMinor || 0) + (item.feeMinor || 0) + (item.vatMinor || 0);
  const s = h ? repo.sailing(db, h.sailing_id) : null;
  if (h && (h.status === 'held' || h.status === 'sold')) {
    await supplierFor(ctx, s.line_id).cancel(h.supplier_ref || h.supplier_hold_ref || h.hold_ref);
    ctx.tx(() => db.run(`UPDATE crz_cabin_holds SET status = 'cancelled', updated_at = ? WHERE id = ? AND status IN ('held','sold')`, now, h.id));
  }
  if (s && s.status === 'cancelled') return { refundableMinor: paid };
  return { refundableMinor: refundableFor({ paidMinor: paid, departAt: s?.depart_at ?? item.startAt ?? now, reason, now }) };
}

// ---- passport rule ------------------------------------------------------------------------------------------
function parseDate(v) {
  if (v == null || v === '') return null;
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(v));
  if (m) return Date.UTC(+m[1], +m[2] - 1, +m[3]);
  const t = Date.parse(String(v));
  return Number.isFinite(t) ? t : null;
}
function addMonthsUtc(ms, months) {
  const d = new Date(ms);
  const y = d.getUTCFullYear(); const mo = d.getUTCMonth() + months; const day = d.getUTCDate();
  const lastDay = new Date(Date.UTC(y, mo + 1, 0)).getUTCDate();
  return Date.UTC(y, mo, Math.min(day, lastDay));
}
const iso = (ms) => new Date(ms).toISOString().slice(0, 10);

/**
 * Every guest needs a passport number and expiry; the passport must be valid ≥ 6 months after the sailing ends.
 * Throws AppError VALIDATION listing each failing guest (by position only — never the passport number).
 */
export function validateTravellers(item, travellers) {
  const guests = item.meta?.guests ?? item.params?.guests ?? 2;
  const endAt = item.meta?.returnAt ?? item.endAt;
  const list = cabinGuests(item, travellers);
  const problems = [];
  if (list.length < guests) {
    problems.push({ guest: null, field: 'travellers', message: `Cruise cabin ${item.meta?.cabinNumber ?? ''} needs details for ${guests} guests (got ${list.length})`.replace('  ', ' ') });
  }
  const endDay = parseDate(iso(endAt));
  const required = addMonthsUtc(endDay, 6);
  list.forEach((t, i) => {
    const n = i + 1;
    const hasNumber = typeof t?.passportNumber === 'string' ? t.passportNumber.trim().length > 0 : t?.passportNumber != null && t?.passportNumber !== '';
    if (!hasNumber) problems.push({ guest: n, field: 'passportNumber', message: `Guest ${n}: passport number is required for this cruise` });
    const exp = parseDate(t?.passportExpiry);
    if (exp == null) problems.push({ guest: n, field: 'passportExpiry', message: `Guest ${n}: passport expiry date is required for this cruise` });
    else if (exp < required) {
      problems.push({ guest: n, field: 'passportExpiry', message: `Guest ${n}: passport must be valid until at least ${iso(required)} (6 months after the cruise ends on ${iso(endDay)})` });
    }
  });
  if (problems.length) {
    throw new AppError(Codes.VALIDATION, problems.map((p) => p.message).join('; '), 400,
      { product: 'cruises', itemId: item.id ?? null, requiredValidUntil: iso(required), problems: problems.map(({ guest, field, message }) => ({ guest, field, message })) });
  }
}
