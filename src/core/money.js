// OWNED BY AGENT 1 — money: AED minor units (fils), fixed FX, service fee, 5% VAT on fee.
import { AppError, Codes } from './errors.js';

export const BASE_CURRENCY = 'AED';
export const SUPPORTED = ['AED', 'USD', 'EUR', 'GBP'];

/** Round half away from zero to an integer. */
export function roundHalfUp(x) {
  return x < 0 ? -Math.round(-x) : Math.round(x);
}

/**
 * Split `total` into integer parts proportional to `weights` (largest remainder). Sum is exact.
 * @param {number} total @param {number[]} weights @returns {number[]}
 */
export function allocate(total, weights) {
  const sum = weights.reduce((a, b) => a + b, 0);
  if (weights.length === 0) return [];
  if (sum === 0) { const out = weights.map(() => 0); out[0] = total; return out; }
  const raw = weights.map((w) => (total * w) / sum);
  const floors = raw.map((r) => Math.floor(r));
  let rest = total - floors.reduce((a, b) => a + b, 0);
  const order = raw.map((r, i) => [r - Math.floor(r), i]).sort((a, b) => b[0] - a[0]);
  for (let k = 0; rest > 0; k = (k + 1) % order.length, rest--) floors[order[k][1]]++;
  return floors;
}

/**
 * @param {import('./contracts.js').Config} config
 * @returns {import('./contracts.js').Money}
 */
export function createMoney(config) {
  const fx = config.fx;
  const fees = config.serviceFees;
  const vatRate = config.vatRate;

  function assertCurrency(c) {
    if (!SUPPORTED.includes(c) || !fx[c]) throw new AppError(Codes.VALIDATION, `Unsupported currency ${c}`, 400);
    return c;
  }

  /** AED minor -> currency minor. */
  function convert(aedMinor, currency) {
    assertCurrency(currency);
    if (currency === 'AED') return aedMinor;
    return roundHalfUp(aedMinor / fx[currency]);
  }

  /** currency minor -> AED minor. */
  function toAed(minor, currency) {
    assertCurrency(currency);
    if (currency === 'AED') return minor;
    return roundHalfUp(minor * fx[currency]);
  }

  /** Consultancy percentage for a product (0 when only the flat fee applies). */
  function feePctFor(product) {
    return Number(config.consultancyPct?.[product] ?? 0) || 0;
  }

  /** Consultancy (service) fee for one item (AED minor): pct of the supplier rate, never below the flat minimum. */
  function feeFor(product, priceMinor = 0) {
    const flat = fees[product] ?? fees.default ?? 0;
    const pct = feePctFor(product);
    return Math.max(flat, pct ? roundHalfUp((Number(priceMinor) || 0) * pct / 100) : 0);
  }

  /** VAT on a fee amount (AED minor). */
  function vatOn(feeMinor) {
    return roundHalfUp(feeMinor * vatRate);
  }

  /**
   * Totals for a set of items.
   * @param {{priceMinor:number, feeMinor:number, vatMinor:number, id?:string, title?:string, product?:string}[]} items
   * @param {{currency?:string, discountMinor?:number}} [opts]
   */
  function totals(items, { currency = 'AED', discountMinor = 0 } = {}) {
    assertCurrency(currency);
    const subtotal = items.reduce((a, i) => a + i.priceMinor, 0);
    const feesSum = items.reduce((a, i) => a + i.feeMinor, 0);
    const vat = items.reduce((a, i) => a + i.vatMinor, 0);
    const discount = Math.min(Math.max(0, discountMinor), subtotal);
    const total = subtotal + feesSum + vat - discount;

    // Lines (AED) — exact, then converted with largest-remainder so converted lines sum to converted total.
    const lines = [];
    for (const i of items) {
      lines.push({ kind: 'item', ref: i.id, product: i.product, description: i.title, amountAedMinor: i.priceMinor });
      if (i.feeMinor) lines.push({ kind: 'fee', ref: i.id, description: 'Consultancy fee', amountAedMinor: i.feeMinor });
      if (i.vatMinor) lines.push({ kind: 'vat', ref: i.id, description: `VAT ${Math.round(vatRate * 100)}% on service fee`, amountAedMinor: i.vatMinor });
    }
    if (discount) lines.push({ kind: 'discount', ref: null, description: 'Promotion', amountAedMinor: -discount });
    const totalConverted = convert(total, currency);
    const positive = lines.map((l) => Math.max(0, l.amountAedMinor));
    const posSumAed = positive.reduce((a, b) => a + b, 0);
    const discountConverted = discount ? convert(discount, currency) : 0;
    const alloc = allocate(totalConverted + discountConverted, positive.map((p) => (posSumAed ? p : 0)));
    lines.forEach((l, idx) => { l.amountMinor = l.kind === 'discount' ? -discountConverted : alloc[idx]; });

    const sumKind = (k) => lines.filter((l) => l.kind === k).reduce((a, l) => a + l.amountMinor, 0);
    return {
      currency,
      aed: { subtotalMinor: subtotal, feesMinor: feesSum, vatMinor: vat, discountMinor: discount, totalMinor: total },
      display: { subtotalMinor: sumKind('item'), feesMinor: sumKind('fee'), vatMinor: sumKind('vat'), discountMinor: -sumKind('discount'), totalMinor: totalConverted },
      lines,
    };
  }

  /** "AED 1,234.50" style formatting (server-side receipts/notifications). */
  function format(minor, currency = 'AED') {
    const v = (minor / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    return `${currency} ${v}`;
  }

  return { BASE_CURRENCY, SUPPORTED, rates: { ...fx }, convert, toAed, feeFor, feePctFor, vatOn, totals, format, allocate, assertCurrency };
}
