// OWNED BY AGENT 7 (Payments) — append-only double-entry ledger of every money movement.
//
// Money IN (charge, deposit, final payment, change fee, fare difference):
//   DEBIT  gateway_clearing   total                       (cash receivable from TestPay)
//   CREDIT supplier_payable   item lines                  (owed to airlines/hotels/car/cruise lines)
//   CREDIT fee_revenue        agency service-fee lines
//   CREDIT vat_payable        5% UAE VAT on the fee
//   DEBIT  discounts          promotion lines (contra revenue)
// Money OUT (refund): the mirror image. Every entry balances in both the charge currency and AED.
// pay_ledger has triggers that ABORT any UPDATE or DELETE.
import { newId } from '../core/ids.js';

const ACCOUNT_BY_LINE = { item: 'supplier_payable', fee: 'fee_revenue', vat: 'vat_payable', discount: 'discounts' };

/** Ledger kind for a line within an entry (cruise deposit lines are tagged 'deposit'). */
function rowKind(entryKind, line) {
  if (entryKind === 'charge' && line.kind === 'item' && (line.deposit === true || line.product === 'cruises')) return 'deposit';
  return entryKind;
}

/**
 * Post one balanced journal entry. MUST be called inside ctx.tx().
 * @param {any} db
 * @param {{kind:string, flow:'in'|'out', currency:string, amountMinor:number, amountAedMinor:number,
 *          lines:{kind:string, ref?:string, description?:string, amountMinor:number, amountAedMinor:number, product?:string, deposit?:boolean}[],
 *          chargeId?:string, refundId?:string, checkoutId?:string, tripItemId?:string, userId?:string, at:number}} e
 * @returns {string} entry id
 */
export function postEntry(db, e) {
  const entryId = newId('jrn');
  const inFlow = e.flow === 'in';
  const rows = [];
  rows.push({ kind: e.kind, account: 'gateway_clearing', direction: inFlow ? 'debit' : 'credit', amountMinor: e.amountMinor, amountAedMinor: e.amountAedMinor,
    lineKind: 'total', lineRef: null, description: inFlow ? 'Card payment received' : 'Card refund paid' });
  for (const l of e.lines) {
    const account = ACCOUNT_BY_LINE[l.kind] || 'supplier_payable';
    const negative = l.amountMinor < 0 || l.amountAedMinor < 0;
    // Positive lines credit their account on money in; negative lines (discounts) debit it. Mirror on money out.
    let direction = negative ? 'debit' : 'credit';
    if (!inFlow) direction = direction === 'debit' ? 'credit' : 'debit';
    rows.push({ kind: rowKind(e.kind, l), account, direction, amountMinor: Math.abs(l.amountMinor), amountAedMinor: Math.abs(l.amountAedMinor),
      lineKind: l.kind, lineRef: l.ref ?? null, description: String(l.description ?? '').slice(0, 200) });
  }
  // Balance check (both currencies).
  const bal = (f) => rows.reduce((a, r) => a + (r.direction === 'debit' ? r[f] : -r[f]), 0);
  if (bal('amountMinor') !== 0 || bal('amountAedMinor') !== 0) throw new Error('Unbalanced ledger entry');
  for (const r of rows) {
    db.run(`INSERT INTO pay_ledger (entry_id, kind, account, direction, currency, amount_minor, amount_aed_minor, line_kind, line_ref, description,
              charge_id, refund_id, checkout_id, trip_item_id, user_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    entryId, r.kind, r.account, r.direction, e.currency, r.amountMinor, r.amountAedMinor, r.lineKind, r.lineRef, r.description,
    e.chargeId ?? null, e.refundId ?? null, e.checkoutId ?? null, e.tripItemId ?? null, e.userId ?? null, e.at);
  }
  return entryId;
}

/** Ledger rows with filters (finance view). */
export function queryLedger(db, { from, to, kind, account, currency, userId, checkoutId, chargeId, entryId, limit = 200, offset = 0 } = {}) {
  const where = [];
  const args = [];
  if (from != null) { where.push('created_at >= ?'); args.push(Number(from)); }
  if (to != null) { where.push('created_at < ?'); args.push(Number(to)); }
  if (kind) { where.push('kind = ?'); args.push(String(kind)); }
  if (account) { where.push('account = ?'); args.push(String(account)); }
  if (currency) { where.push('currency = ?'); args.push(String(currency).toUpperCase()); }
  if (userId) { where.push('user_id = ?'); args.push(String(userId)); }
  if (checkoutId) { where.push('checkout_id = ?'); args.push(String(checkoutId)); }
  if (chargeId) { where.push('charge_id = ?'); args.push(String(chargeId)); }
  if (entryId) { where.push('entry_id = ?'); args.push(String(entryId)); }
  const w = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const lim = Math.max(1, Math.min(1000, Number(limit) || 200));
  const off = Math.max(0, Number(offset) || 0);
  const total = db.prepare(`SELECT COUNT(*) AS n FROM pay_ledger ${w}`).get(...args).n;
  const rows = db.prepare(`SELECT * FROM pay_ledger ${w} ORDER BY id DESC LIMIT ? OFFSET ?`).all(...args, lim, off);
  return {
    total, limit: lim, offset: off,
    rows: rows.map((r) => ({ id: r.id, entryId: r.entry_id, kind: r.kind, account: r.account, direction: r.direction, currency: r.currency,
      amountMinor: r.amount_minor, amountAedMinor: r.amount_aed_minor, lineKind: r.line_kind, lineRef: r.line_ref, description: r.description,
      chargeId: r.charge_id, refundId: r.refund_id, checkoutId: r.checkout_id, tripItemId: r.trip_item_id, userId: r.user_id, createdAt: r.created_at })),
  };
}

const DUBAI_OFFSET_MS = 4 * 3600_000; // Asia/Dubai, UTC+4, no DST

/** [start, end) epoch ms of a Dubai calendar day 'YYYY-MM-DD' (default: today in Dubai). */
export function dubaiDayRange(day, now = Date.now()) {
  let d = day;
  if (!d || !/^\d{4}-\d{2}-\d{2}$/.test(d)) d = new Date(now + DUBAI_OFFSET_MS).toISOString().slice(0, 10);
  const start = Date.parse(`${d}T00:00:00Z`) - DUBAI_OFFSET_MS;
  return { day: d, from: start, to: start + 86_400_000 };
}

/** Revenue / refunds / net summary (ops dashboard + finance). */
export function summary(db, { from, to }) {
  const rows = db.all(`SELECT account, direction, kind, currency, SUM(amount_minor) AS m, SUM(amount_aed_minor) AS a, COUNT(DISTINCT entry_id) AS n
                       FROM pay_ledger WHERE created_at >= ? AND created_at < ? GROUP BY account, direction, kind, currency`, from, to);
  const out = {
    aed: { chargedMinor: 0, refundedMinor: 0, netMinor: 0, feeRevenueMinor: 0, vatMinor: 0, supplierPayableMinor: 0, discountsMinor: 0 },
    counts: { charges: 0, refunds: 0 },
    byCurrency: {},
    byKind: {},
  };
  for (const r of rows) {
    const sign = r.direction === 'credit' ? 1 : -1;
    if (r.account === 'gateway_clearing') {
      const c = (out.byCurrency[r.currency] ||= { chargedMinor: 0, refundedMinor: 0, netMinor: 0, chargedAedMinor: 0, refundedAedMinor: 0, netAedMinor: 0, charges: 0, refunds: 0 });
      const k = (out.byKind[r.kind] ||= { inAedMinor: 0, outAedMinor: 0, count: 0 });
      k.count += r.n;
      if (r.direction === 'debit') {
        out.aed.chargedMinor += r.a; out.counts.charges += r.n;
        c.chargedMinor += r.m; c.chargedAedMinor += r.a; c.charges += r.n; k.inAedMinor += r.a;
      } else {
        out.aed.refundedMinor += r.a; out.counts.refunds += r.n;
        c.refundedMinor += r.m; c.refundedAedMinor += r.a; c.refunds += r.n; k.outAedMinor += r.a;
      }
      c.netMinor = c.chargedMinor - c.refundedMinor;
      c.netAedMinor = c.chargedAedMinor - c.refundedAedMinor;
    } else if (r.account === 'fee_revenue') out.aed.feeRevenueMinor += sign * r.a;
    else if (r.account === 'vat_payable') out.aed.vatMinor += sign * r.a;
    else if (r.account === 'supplier_payable') out.aed.supplierPayableMinor += sign * r.a;
    else if (r.account === 'discounts') out.aed.discountsMinor -= sign * r.a;
  }
  out.aed.netMinor = out.aed.chargedMinor - out.aed.refundedMinor;
  // Aliases used by the ops dashboard.
  out.revenueAedMinor = out.aed.chargedMinor;
  out.refundsAedMinor = out.aed.refundedMinor;
  out.netAedMinor = out.aed.netMinor;
  out.marginAedMinor = out.aed.feeRevenueMinor - out.aed.discountsMinor;
  return out;
}
