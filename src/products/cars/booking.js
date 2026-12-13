// OWNED BY AGENT 5 (Cars) — booking contract: holdItem / extendHold / releaseHold / confirmItem / cancelItem / shiftDates.
import { AppError, Codes, notFound } from '../../core/errors.js';
import { newId } from '../../core/ids.js';
import { WHAT_TO_BRING, EXTRA_BY_CODE } from './data.js';
import { resolveRental, getCompany, getBranch, getGroup } from './quote.js';
import { supplierFor } from './suppliers.js';
import { createHold, endHold, sellHold, moveHold, holdRow } from './inventory.js';
import { rentalDays } from './util.js';

const holdExpired = () => new AppError(Codes.HOLD_EXPIRED, 'Your car hold has expired. Please search again.', 409);

export function titleFor(company, group) {
  return `${company.name} · ${group.label} (${group.models[0]} or similar)`;
}

/** Everything the itinerary / voucher shows about a booking (no PII). */
export function describe(ctx, h) {
  const { db } = ctx;
  const company = getCompany(db, h.companyId);
  const branch = getBranch(db, h.branchId);
  const drop = getBranch(db, h.dropOffBranchId);
  const group = getGroup(db, h.group);
  const extras = (h.extras || []).map(({ code, qty }) => ({ code, qty, label: EXTRA_BY_CODE.get(code)?.label || code }));
  return {
    company: { id: company.id, name: company.name, phone: company.phone, rating: company.rating },
    pickUp: { branchId: branch.id, name: branch.name, address: branch.address, kind: branch.kind, iata: branch.iata, city: branch.city, openingHours: branch.openingHours, at: h.pickUpAt },
    dropOff: { branchId: drop.id, name: drop.name, address: drop.address, kind: drop.kind, iata: drop.iata, city: drop.city, openingHours: drop.openingHours, at: h.dropOffAt },
    group: { code: group.code, label: group.label, rank: group.rank },
    model: `${group.models[0]} or similar`,
    seats: group.seats, bags: group.bags, doors: group.doors, transmission: group.transmission,
    extras, driverAge: h.driverAge, days: h.quote?.days, fees: h.quote?.fees, perDayMinor: h.quote?.perDayMinor, priceMinor: h.priceMinor,
    oneWay: h.branchId !== h.dropOffBranchId, mileage: 'Unlimited',
    title: titleFor(company, group),
  };
}

export function voucherFor(ctx, h) {
  const d = describe(ctx, h);
  return {
    type: 'car-voucher',
    number: h.supplierRef,
    title: `Car rental voucher – ${d.company.name}, ${d.pickUp.name}`,
    data: {
      company: d.company.name, companyPhone: d.company.phone, confirmation: h.supplierRef,
      branch: { name: d.pickUp.name, address: d.pickUp.address, openingHours: d.pickUp.openingHours },
      branchAddress: d.pickUp.address,
      dropOffBranch: { name: d.dropOff.name, address: d.dropOff.address, openingHours: d.dropOff.openingHours },
      pickUpAt: h.pickUpAt, dropOffAt: h.dropOffAt,
      group: d.group.label, groupCode: d.group.code, model: d.model,
      seats: d.seats, bags: d.bags, transmission: d.transmission,
      extras: d.extras.map((e) => (e.qty > 1 ? `${e.label} × ${e.qty}` : e.label)),
      driverAge: d.driverAge, days: d.days, fees: d.fees, mileage: d.mileage,
      whatToBring: [...WHAT_TO_BRING],
      notes: ['The main driver must present the licence and the card used to pay at pick-up.', 'Return the car with the same fuel level.'],
    },
  };
}

function resultFor(ctx, h) {
  const d = describe(ctx, h);
  return { supplierRef: h.supplierRef, documents: [voucherFor(ctx, h)], data: { car: d, holdRef: h.id } };
}

// ---------------------------------------------------------------- holdItem
/**
 * params: { offerId } | { companyId?, branchId, dropOffBranchId?, group, pickUpAt, dropOffAt, driverAge, extras? }
 * extras: ['gps', 'full_insurance', { code: 'child_seat', qty: 2 }, 'extra_driver']
 * A car linked to a flight (linkedItem) may omit pickUpAt: it defaults to the flight's arrival + 45 min.
 */
export async function holdItem(ctx, { basketId, userId, params, expiresAt, linkedItem }) {
  const r = resolveRental(ctx, params, { linkedItem });
  const supplier = supplierFor(ctx, r.company.id);
  if (!supplier) throw notFound('Rental company supplier');
  const now = ctx.now();
  const holdRef = newId('chl');
  const exp = expiresAt ?? now + (ctx.config?.holdMinutes ?? 15) * 60_000;
  ctx.tx((db) => createHold(db, now, {
    id: holdRef, basketId, userId, companyId: r.company.id, branchId: r.branch.id, dropOffBranchId: r.dropBranch.id, group: r.group.code,
    pickUpAt: r.pickUpAt, dropOffAt: r.dropOffAt, days: r.days, driverAge: r.driverAge, extras: r.extras,
    priceMinor: r.quote.totalMinor, quote: r.quote, supplier: supplier.name, expiresAt: exp,
  }));
  try {
    const { supplierHoldRef } = await supplier.hold({ holdRef, companyId: r.company.id, branchId: r.branch.id, group: r.group.code, pickUpAt: r.pickUpAt, dropOffAt: r.dropOffAt });
    ctx.db.run('UPDATE car_holds SET supplier_hold_ref = ? WHERE id = ?', supplierHoldRef ?? null, holdRef);
  } catch (e) {
    ctx.tx((db) => endHold(db, holdRef, 'held', 'released', ctx.now())); // give the cars back
    throw e;
  }
  const h = holdRow(ctx.db, holdRef);
  const d = describe(ctx, h);
  return {
    holdRef, supplier: supplier.name, priceMinor: r.quote.totalMinor, title: d.title,
    summary: { company: d.company.name, pickUp: d.pickUp, dropOff: d.dropOff, group: d.group, model: d.model, seats: d.seats, bags: d.bags,
      transmission: d.transmission, days: r.quote.days, perDayMinor: r.quote.perDayMinor, fees: r.quote.fees, extras: r.quote.extras,
      markupMinor: r.quote.markupMinor, driverAge: r.driverAge, whatToBring: [...WHAT_TO_BRING] },
    startAt: r.pickUpAt, endAt: r.dropOffAt,
    meta: { companyId: r.company.id, branchId: r.branch.id, dropOffBranchId: r.dropBranch.id, group: r.group.code, iata: r.branch.iata, city: r.branch.city },
  };
}

export async function extendHold(ctx, { item, expiresAt }) {
  const now = ctx.now();
  const r = ctx.db.run(`UPDATE car_holds SET expires_at = MAX(expires_at, ?), updated_at = ? WHERE id = ? AND status = 'held' AND expires_at >= ?`,
    expiresAt, now, item.holdRef, now);
  if (r.changes === 1) return;
  const h = holdRow(ctx.db, item.holdRef);
  if (h?.status === 'sold') return; // already confirmed: nothing to extend
  throw holdExpired();
}

/** Idempotent; never throws for an already released / expired / sold hold. */
export async function releaseHold(ctx, { item, reason }) {
  const id = item?.holdRef;
  if (!id) return;
  const changed = ctx.tx((db) => endHold(db, id, 'held', 'released', ctx.now()));
  if (!changed) return;
  const h = holdRow(ctx.db, id);
  ctx.logger?.debug?.('car hold released', { holdRef: id, reason });
  if (h?.supplierHoldRef) {
    supplierFor(ctx, h.companyId)?.cancel(h.supplierHoldRef).catch(() => {}); // best effort; our stock is already back
  }
}

// ---------------------------------------------------------------- confirmItem
export async function confirmItem(ctx, { item }) {
  const h = holdRow(ctx.db, item.holdRef);
  if (!h) throw holdExpired();
  if (h.status === 'sold' && h.supplierRef) return resultFor(ctx, h);
  if (h.status !== 'held') throw holdExpired();
  const supplier = supplierFor(ctx, h.companyId);
  const { supplierRef } = await supplier.confirm(h.id); // idempotent per holdRef
  const won = ctx.tx((db) => sellHold(db, h.id, supplierRef, ctx.now()));
  const after = holdRow(ctx.db, h.id);
  if (!won && !(after.status === 'sold' && after.supplierRef)) {
    supplier.cancel(supplierRef).catch(() => {});
    throw holdExpired();
  }
  return resultFor(ctx, after);
}

// ---------------------------------------------------------------- cancelItem
/** Supplier cancel of a confirmed booking (traveller cancel, refund accepted, checkout rollback). Idempotent. */
export async function cancelItem(ctx, { item, reason }) {
  const h = holdRow(ctx.db, item?.holdRef);
  if (!h) return { refundableMinor: 0 };
  const price = item.priceMinor ?? h.priceMinor;
  if (h.status === 'held') { await releaseHold(ctx, { item, reason }); return { refundableMinor: 0 }; }
  if (h.status === 'sold') {
    if (h.supplierRef) await supplierFor(ctx, h.companyId).cancel(h.supplierRef); // throws → core retries; stock stays sold (safe)
    ctx.tx((db) => endHold(db, h.id, 'sold', 'cancelled', ctx.now()));
  }
  // Free cancellation until pick-up; after pick-up a traveller cancel is not refundable. Supplier-side reasons always refund.
  const lateTravellerCancel = reason === 'traveller_cancel' && ctx.now() >= h.pickUpAt;
  return { refundableMinor: lateTravellerCancel ? 0 : price };
}

// ---------------------------------------------------------------- shiftDates
/** Linked flight moved: re-hold the new days and release the old ones in ONE transaction (same price). */
export async function shiftDates(ctx, { item, deltaMs, startDeltaMs, endDeltaMs, reason }) {
  const h = holdRow(ctx.db, item.holdRef);
  if (!h) throw notFound('Car booking');
  // Pick-up follows the flight's start (arrival), drop-off its end (return leg). One-way flights: equal deltas.
  const startD = Number(startDeltaMs ?? deltaMs ?? 0);
  let endD = Number(endDeltaMs ?? startDeltaMs ?? deltaMs ?? 0);
  if (!startD && !endD) return { startAt: h.pickUpAt, endAt: h.dropOffAt, data: { car: describe(ctx, h), holdRef: h.id }, documents: h.supplierRef ? [voucherFor(ctx, h)] : [], message: 'No change' };
  const pickUpAt = h.pickUpAt + startD;
  if (h.dropOffAt + endD <= pickUpAt) endD = startD; // keep at least the original rental length
  const dropOffAt = h.dropOffAt + endD;
  const moved = ctx.tx((db) => moveHold(db, h.id, ctx.now(), {
    companyId: h.companyId, branchId: h.branchId, dropOffBranchId: h.dropOffBranchId, group: h.group,
    pickUpAt, dropOffAt, days: rentalDays(pickUpAt, dropOffAt), supplier: h.supplier,
  }, { event: 'dates_shifted', deltaMs, reason: reason ?? null }));
  const d = describe(ctx, moved);
  return {
    startAt: pickUpAt, endAt: dropOffAt,
    data: { car: d, holdRef: h.id },
    documents: moved.supplierRef ? [voucherFor(ctx, moved)] : [],
    message: `Your car pick-up at ${d.pickUp.name} was moved to match your new flight. Same car group, no extra cost.`,
  };
}
