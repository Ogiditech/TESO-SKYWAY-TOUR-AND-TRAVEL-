// OWNED BY AGENT 6 (CRUISES) — price, deposit and final-payment rules (AED minor units).
//
//   cabinFare   = supplier net fare for the category × cabin factor (deck/position) + extra-guest supplement
//   markup      = ctx.pricing.markupMinor({ product:'cruises', baseMinor: cabinFare, meta })   (0 without ops)
//   portTaxes   = sailing.port_tax_minor × guests
//   gratuities  = line.gratuity_minor × guests × nights
//   total       = cabinFare + markup + portTaxes + gratuities
//   deposit     = 20 % of total (rounded up to a whole dirham), due now
//   finalDueAt  = departure − 90 days; balance = total − deposit
//   If the sailing departs in less than 90 days → full payment now (deposit = total, balance = 0, finalDueAt = null).

import { EXTRA_GUEST_PER_NIGHT_AED } from './data.js';

export const DAY_MS = 86_400_000;
export const FINAL_PAYMENT_DAYS = 90;
export const DEPOSIT_RATE = 0.2;

const roundAed = (minor) => Math.round(minor / 100) * 100;
const ceilAed = (minor) => Math.ceil(minor / 100) * 100;

/** Call the ops markup hook defensively (absent ops → 0; bad value → 0). */
export function markupFor(ctx, { baseMinor, meta }) {
  const p = ctx?.pricing;
  const fn = p?.markupMinor;
  if (typeof fn !== 'function') return 0;
  const args = { product: 'cruises', baseMinor, meta };
  let v;
  try {
    // ctx.pricing is normally a core wrapper taking (args). If ctx.pricing IS the raw OpsModule.pricing object,
    // its signature is (ctx, args) per ARCHITECTURE §5.4.
    v = p === ctx?.ops?.pricing ? fn.call(p, ctx, args) : fn.call(p, args);
  } catch (e) {
    ctx.logger?.warn?.('cruise markup hook failed', { error: e.message });
    v = 0;
  }
  return Number.isInteger(v) ? v : (Number.isFinite(v) ? Math.round(v) : 0);
}

/** Cabin fare for a cabin (supplier net, AED minor) for `guests` guests. */
export function cabinFareMinor({ fareMinor, priceFactor = 1, guests = 2, nights }) {
  const extra = Math.max(0, guests - 2) * EXTRA_GUEST_PER_NIGHT_AED * 100 * nights;
  return roundAed(fareMinor * priceFactor) + extra;
}

/**
 * Full breakdown for one cabin.
 * @param {any} ctx
 * @param {{sailing:object, line:object, category:string, fareMinor:number, priceFactor?:number, guests:number, now?:number}} o
 */
export function priceCabin(ctx, { sailing, line, category, fareMinor, priceFactor = 1, guests, now = Date.now() }) {
  const nights = sailing.nights;
  const cabinFare = cabinFareMinor({ fareMinor, priceFactor, guests, nights });
  const markup = Math.max(0, markupFor(ctx, { baseMinor: cabinFare, meta: { sailingId: sailing.id, line: line.code, destination: sailing.destination, category, nights, guests } }));
  const portTaxes = sailing.port_tax_minor * guests;
  const gratuities = line.gratuity_minor * guests * nights;
  const total = cabinFare + markup + portTaxes + gratuities;
  return { ...paymentPlan({ totalMinor: total, departAt: sailing.depart_at, now }),
    breakdown: { cabinFareMinor: cabinFare + markup, portTaxesMinor: portTaxes, gratuitiesMinor: gratuities,
      gratuityPerGuestPerNightMinor: line.gratuity_minor, portTaxPerGuestMinor: sailing.port_tax_minor, guests, nights } };
}

/** Deposit / balance / final payment date for a total. */
export function paymentPlan({ totalMinor, departAt, now = Date.now() }) {
  const finalDueAt = departAt - FINAL_PAYMENT_DAYS * DAY_MS;
  if (finalDueAt <= now) {
    return { totalMinor, depositMinor: totalMinor, balanceMinor: 0, finalDueAt: null, fullPaymentNow: true, currency: 'AED' };
  }
  const deposit = Math.min(totalMinor, ceilAed(totalMinor * DEPOSIT_RATE));
  return { totalMinor, depositMinor: deposit, balanceMinor: totalMinor - deposit, finalDueAt, fullPaymentNow: false, currency: 'AED' };
}

/**
 * How much of what was paid is refundable when the traveller cancels.
 * ≥ 90 days before departure: everything paid; 30–89 days: 50 %; < 30 days: nothing.
 * Supplier-caused cancellations, checkout rollbacks and accepted refund offers: everything paid.
 */
export function refundableFor({ paidMinor, departAt, reason, now = Date.now() }) {
  if (reason !== 'traveller_cancel') return paidMinor;
  const days = (departAt - now) / DAY_MS;
  if (days >= FINAL_PAYMENT_DAYS) return paidMinor;
  if (days >= 30) return Math.round(paidMinor / 2);
  return 0;
}
