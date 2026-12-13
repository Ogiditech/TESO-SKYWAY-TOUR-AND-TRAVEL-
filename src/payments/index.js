// OWNED BY AGENT 7 (Payments) — PaymentsProvider 'testpay' (ARCHITECTURE.md §5.2, §9.2, §12, §13, §14 rules 2 & 5).
//
// Exactly-once money movement is enforced in THREE independent layers:
//   1. pay_charges.idempotency_key / pay_refunds.idempotency_key are UNIQUE; the claim (INSERT 'pending') runs in
//      ctx.tx() (BEGIN IMMEDIATE) synchronously before the first await, so concurrent identical calls in this
//      process coalesce onto ONE in-flight promise; other callers see the 'pending' row.
//   2. The simulated TestPay gateway is itself idempotent on the same key (UNIQUE pay_gw_txns.idem_key), so even a
//      resumed / retried / crashed call can never capture twice.
//   3. Refunds reserve their amount on the charge with a conditional UPDATE (refunded + x <= amount), so the sum of
//      refunds can never exceed the charge.
// Same key + different request → 409 IDEMPOTENCY_MISMATCH. A retry after a dropped connection returns the original
// result (the gateway is asked what happened under the key). getCharge(key) reconciles for crash recovery.
//
// Card data: the PAN/CVC only exist inside gateway.tokenize(); we keep token, brand, last4, expiry and holder name.
import { createHash } from 'node:crypto';
import { AppError, Codes } from '../core/errors.js';
import { newId } from '../core/ids.js';
import { allocate, SUPPORTED } from '../core/money.js';
import { migrations } from './schema.js';
import { createGateway } from './gateway.js';
import { postEntry } from './ledger.js';
import { insertReceipt, receiptView } from './receipts.js';
import { mountRoutes } from './routes.js';

const LINE_KINDS = new Set(['item', 'fee', 'vat', 'discount']);
const PURPOSES = new Set(['checkout', 'final_payment', 'change_fee', 'fare_difference']);
const REFUND_PURPOSES = new Set(['refund', 'change_fee', 'fare_difference', 'final_payment']);
const ROUNDING_TOLERANCE_MINOR = 2; // FX rounding slack when a caller asks for "the whole item" in a converted currency
const STALE_PENDING_MS = 30_000;

const isInt = (n) => Number.isInteger(n);
const sha = (o) => createHash('sha256').update(JSON.stringify(o)).digest('hex');

export function createPaymentsProvider() {
  let ctx = null;
  let db = null;
  let tx = null;
  let gateway = null;
  const inflightCharges = new Map(); // key -> Promise
  const inflightRefunds = new Map();

  function need() {
    if (!ctx) throw new AppError(Codes.PAYMENTS_UNAVAILABLE, 'Payments not initialised', 503);
  }
  const now = () => (ctx?.now ? ctx.now() : Date.now());
  const log = () => ctx?.logger;

  // ------------------------------------------------------------------ validation helpers
  function assertKey(k) {
    if (typeof k !== 'string' || !k.trim() || k.length > 200) throw new AppError(Codes.IDEMPOTENCY_KEY_REQUIRED, 'idempotencyKey required (1-200 chars)', 400);
    return k;
  }
  function assertCurrency(c) {
    const cur = String(c || '').toUpperCase();
    if (!SUPPORTED.includes(cur)) throw new AppError(Codes.VALIDATION, 'Unsupported currency', 400, { supported: SUPPORTED });
    return cur;
  }
  function vatOn(feeAed) { return ctx.money?.vatOn ? ctx.money.vatOn(feeAed) : Math.round(feeAed * 0.05); }

  /** Validate lines; they must sum exactly to the totals in both currencies. */
  function normalizeLines(lines, currency, amountMinor, amountAedMinor, defaultDescription = 'Payment') {
    const src = Array.isArray(lines) && lines.length ? lines : [{ kind: 'item', description: defaultDescription, amountMinor, amountAedMinor }];
    if (src.length > 200) throw new AppError(Codes.VALIDATION, 'Too many lines', 400);
    const out = src.map((l, i) => {
      const kind = String(l?.kind || '');
      if (!LINE_KINDS.has(kind)) throw new AppError(Codes.VALIDATION, `Line ${i}: kind must be item|fee|vat|discount`, 400);
      const aed = l.amountAedMinor;
      const minor = l.amountMinor ?? (currency === 'AED' ? aed : undefined);
      if (!isInt(aed) || !isInt(minor)) throw new AppError(Codes.VALIDATION, `Line ${i}: amountMinor and amountAedMinor must be integers`, 400);
      if (kind === 'discount' ? minor > 0 || aed > 0 : minor < 0 || aed < 0) throw new AppError(Codes.VALIDATION, `Line ${i}: sign not allowed for ${kind}`, 400);
      const line = { kind, ref: l.ref ?? null, description: String(l.description ?? '').slice(0, 200), amountMinor: minor, amountAedMinor: aed };
      if (l.product) line.product = String(l.product);
      if (l.deposit === true) line.deposit = true;
      return line;
    });
    const sMinor = out.reduce((a, l) => a + l.amountMinor, 0);
    const sAed = out.reduce((a, l) => a + l.amountAedMinor, 0);
    if (sMinor !== amountMinor || sAed !== amountAedMinor) {
      throw new AppError(Codes.VALIDATION, 'Payment lines do not add up to the total', 400, { linesMinor: sMinor, amountMinor, linesAedMinor: sAed, amountAedMinor });
    }
    // Soft check: VAT line per ref should be 5% of that ref's service fee (core computes it with money.vatOn).
    const byRef = new Map();
    for (const l of out) {
      const r = byRef.get(l.ref) || { fee: 0, vat: 0, hasVat: false };
      if (l.kind === 'fee') r.fee += l.amountAedMinor;
      if (l.kind === 'vat') { r.vat += l.amountAedMinor; r.hasVat = true; }
      byRef.set(l.ref, r);
    }
    for (const [ref, r] of byRef) {
      if ((r.fee > 0 || r.hasVat) && r.vat !== vatOn(r.fee)) log()?.warn('payment lines: VAT does not equal 5% of service fee', { ref, feeAedMinor: r.fee, vatAedMinor: r.vat });
    }
    return out;
  }

  // ------------------------------------------------------------------ views
  function chargeView(r) {
    if (!r) return null;
    const receipt = r.status === 'succeeded' ? db.get(`SELECT id FROM pay_receipts WHERE charge_id = ? AND kind = 'payment'`, r.id) : null;
    return {
      chargeId: r.id, idempotencyKey: r.idempotency_key, status: r.status === 'error' ? 'failed' : r.status,
      retryable: r.status === 'error' || undefined, purpose: r.purpose, userId: r.user_id, checkoutId: r.checkout_id, tripItemId: r.trip_item_id,
      currency: r.currency, amountMinor: r.amount_minor, amountAedMinor: r.amount_aed_minor,
      refundedMinor: r.refunded_minor, refundedAedMinor: r.refunded_aed_minor, refundableMinor: r.status === 'succeeded' ? r.amount_minor - r.refunded_minor : 0,
      failureReason: r.failure_reason || undefined, brand: r.brand, last4: r.last4, receiptId: receipt?.id ?? null,
      createdAt: r.created_at, updatedAt: r.updated_at,
    };
  }
  function refundView(r) {
    if (!r) return null;
    const receipt = r.status === 'succeeded' ? db.get('SELECT id FROM pay_receipts WHERE refund_id = ?', r.id) : null;
    return {
      refundId: r.id, idempotencyKey: r.idempotency_key, chargeId: r.charge_id, status: r.status, purpose: r.purpose,
      currency: r.currency, amountMinor: r.amount_minor, amountAedMinor: r.amount_aed_minor, reason: r.reason,
      failureReason: r.failure_reason || undefined, receiptId: receipt?.id ?? null, createdAt: r.created_at, updatedAt: r.updated_at,
    };
  }
  const chargeByKey = (k) => db.get('SELECT * FROM pay_charges WHERE idempotency_key = ?', k);
  const chargeById = (id) => db.get('SELECT * FROM pay_charges WHERE id = ?', id);
  const refundByKey = (k) => db.get('SELECT * FROM pay_refunds WHERE idempotency_key = ?', k);
  const refundById = (id) => db.get('SELECT * FROM pay_refunds WHERE id = ?', id);
  const gwKey = (kind, key) => `${kind}:${key}`;

  function notifyReceipt(userId, rc, kind, currency, amountMinor, brand, last4) {
    if (!rc?.created || !userId) return;
    try {
      const amt = ctx.money?.format ? ctx.money.format(amountMinor, currency) : `${currency} ${(amountMinor / 100).toFixed(2)}`;
      ctx.events.notify(userId, {
        kind: 'receipt', severity: kind === 'refund' ? 'info' : 'success',
        title: kind === 'refund' ? `Refund receipt ${rc.number}` : `Payment receipt ${rc.number}`,
        body: kind === 'refund' ? `${amt} refunded to ${brand ? brand.toUpperCase() : 'card'} •••• ${last4 ?? ''}` : `${amt} paid with ${brand ? brand.toUpperCase() : 'card'} •••• ${last4 ?? ''}`,
        data: { receiptId: rc.id, number: rc.number, pdfUrl: `/api/payments/receipts/${rc.id}.pdf` },
      });
    } catch (e) { log()?.warn('receipt notification failed', { error: e.message }); }
  }

  // ------------------------------------------------------------------ charge
  function finalizeCharge(id, gw) {
    const r = tx(() => {
      const row = chargeById(id);
      if (row.status !== 'pending') return { row, rc: null };
      if (gw.status === 'succeeded') {
        const tok = gateway.tokenRow(row.token);
        db.run(`UPDATE pay_charges SET status = 'succeeded', gw_txn_id = ?, brand = ?, last4 = ?, failure_reason = NULL, updated_at = ? WHERE id = ? AND status = 'pending'`,
          gw.id, tok?.brand ?? row.brand, tok?.last4 ?? row.last4, now(), id);
        const fresh = chargeById(id);
        const lines = JSON.parse(fresh.lines_json);
        postEntry(db, { kind: fresh.purpose === 'checkout' ? 'charge' : fresh.purpose, flow: 'in', currency: fresh.currency, amountMinor: fresh.amount_minor,
          amountAedMinor: fresh.amount_aed_minor, lines, chargeId: id, checkoutId: fresh.checkout_id, tripItemId: fresh.trip_item_id, userId: fresh.user_id, at: now() });
        const rc = insertReceipt(db, { kind: 'payment', purpose: fresh.purpose, userId: fresh.user_id, chargeId: id, checkoutId: fresh.checkout_id,
          tripItemId: fresh.trip_item_id, currency: fresh.currency, amountMinor: fresh.amount_minor, amountAedMinor: fresh.amount_aed_minor, lines,
          brand: fresh.brand, last4: fresh.last4, at: now() });
        return { row: fresh, rc };
      }
      db.run(`UPDATE pay_charges SET status = 'failed', gw_txn_id = ?, failure_reason = ?, updated_at = ? WHERE id = ? AND status = 'pending'`,
        gw.id, gw.declineCode || 'declined', now(), id);
      return { row: chargeById(id), rc: null };
    });
    if (r.rc?.created) {
      notifyReceipt(r.row.user_id, r.rc, 'payment', r.row.currency, r.row.amount_minor, r.row.brand, r.row.last4);
      ctx.events.publish?.('ops', 'payment', { type: 'charge', chargeId: id, checkoutId: r.row.checkout_id, purpose: r.row.purpose, currency: r.row.currency, amountAedMinor: r.row.amount_aed_minor });
    }
    return r.row;
  }

  function markChargeError(id, reason) {
    db.run(`UPDATE pay_charges SET status = 'error', failure_reason = ?, updated_at = ? WHERE id = ? AND status = 'pending'`, reason, now(), id);
    return chargeById(id);
  }

  /** Talk to the gateway for a claimed 'pending' charge. Throws only on an ambiguous (dropped) connection. */
  async function executeCharge(row) {
    const tok = gateway.tokenRow(row.token);
    if (!tok || (tok.user_id && row.user_id && tok.user_id !== row.user_id)) {
      // Unknown / foreign token: definitive failure, no money can move.
      db.run(`UPDATE pay_charges SET status = 'failed', failure_reason = 'invalid_token', updated_at = ? WHERE id = ? AND status = 'pending'`, now(), row.id);
      return chargeById(row.id);
    }
    let gw;
    try {
      gw = await gateway.capture({ idemKey: gwKey('cap', row.idempotency_key), token: row.token, currency: row.currency, amountMinor: row.amount_minor, checkoutId: row.checkout_id });
    } catch (e) {
      if (e?.noMoneyMoved) {
        log()?.warn('testpay unavailable; charge not made', { chargeId: row.id, checkoutId: row.checkout_id });
        return markChargeError(row.id, Codes.PAYMENTS_UNAVAILABLE);
      }
      log()?.warn('testpay connection dropped during charge (state ambiguous, will reconcile)', { chargeId: row.id, code: e?.code });
      throw e?.ambiguous ? e : new AppError('PAYMENT_NETWORK_ERROR', 'Connection to payment provider lost', 504);
    }
    return finalizeCharge(row.id, gw);
  }

  /**
   * charge({ idempotencyKey, userId, checkoutId, currency, amountMinor, amountAedMinor, lines, paymentToken,
   *          purpose?, tripItemId?, description? })
   *   → { chargeId, status:'succeeded'|'failed', currency, amountMinor, amountAedMinor, failureReason?, receiptId, brand, last4, ... }
   */
  async function charge(args = {}) {
    need();
    const key = assertKey(args.idempotencyKey);
    const currency = assertCurrency(args.currency);
    const { amountMinor, paymentToken } = args;
    const amountAedMinor = args.amountAedMinor ?? (currency === 'AED' ? amountMinor : ctx.money.toAed(amountMinor, currency));
    if (!isInt(amountMinor) || amountMinor <= 0 || !isInt(amountAedMinor) || amountAedMinor < 0) throw new AppError(Codes.VALIDATION, 'amountMinor must be a positive integer', 400);
    const purpose = args.purpose || 'checkout';
    if (!PURPOSES.has(purpose)) throw new AppError(Codes.VALIDATION, 'Unknown charge purpose', 400);
    const lines = normalizeLines(args.lines, currency, amountMinor, amountAedMinor, args.description || 'Payment');
    const userId = args.userId == null ? null : String(args.userId);
    const checkoutId = args.checkoutId ?? null;
    const tripItemId = args.tripItemId ?? null;
    const token = paymentToken == null ? null : String(paymentToken);
    const hash = sha({ userId, checkoutId, tripItemId, purpose, currency, amountMinor, amountAedMinor, lines, token });

    // Synchronous claim (no await before this point → concurrent callers serialise here).
    const claim = tx(() => {
      const ex = chargeByKey(key);
      if (!ex) {
        const id = newId('chg');
        const t = now();
        db.run(`INSERT INTO pay_charges (id, idempotency_key, request_hash, purpose, status, user_id, checkout_id, trip_item_id, currency, amount_minor,
                  amount_aed_minor, token, lines_json, attempts, created_at, updated_at) VALUES (?, ?, ?, ?, 'pending', ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`,
        id, key, hash, purpose, userId, checkoutId, tripItemId, currency, amountMinor, amountAedMinor, token, JSON.stringify(lines), t, t);
        return { mode: 'own', row: chargeById(id) };
      }
      if (ex.request_hash !== hash) throw new AppError(Codes.IDEMPOTENCY_MISMATCH, 'Idempotency key reused with a different request', 409);
      if (ex.status === 'succeeded' || ex.status === 'failed') return { mode: 'done', row: ex };
      if (ex.status === 'error') {
        // Previous attempt never reached the gateway (provider down): safe to try again under the same key.
        db.run(`UPDATE pay_charges SET status = 'pending', attempts = attempts + 1, updated_at = ? WHERE id = ? AND status = 'error'`, now(), ex.id);
        return { mode: 'own', row: chargeById(ex.id) };
      }
      return { mode: 'pending', row: ex };
    });

    if (claim.mode === 'done') return chargeView(claim.row);
    if (claim.mode === 'pending' && inflightCharges.has(key)) return chargeView(await inflightCharges.get(key));
    // Own it (new / retry after 'error' / resume a pending row left by a crash or dropped connection — the
    // gateway is idempotent on the key, so resuming can never capture twice).
    const p = executeCharge(claim.row);
    inflightCharges.set(key, p);
    try {
      return chargeView(await p);
    } finally {
      if (inflightCharges.get(key) === p) inflightCharges.delete(key);
    }
  }

  /** getCharge(idempotencyKey) → charge view | null. Reconciles 'pending' rows with the gateway. */
  async function getCharge(idempotencyKey) {
    need();
    const row = chargeByKey(String(idempotencyKey));
    if (!row) return null;
    if (row.status !== 'pending') return chargeView(row);
    if (inflightCharges.has(row.idempotency_key)) {
      try { return chargeView(await inflightCharges.get(row.idempotency_key)); } catch { return chargeView(chargeById(row.id)); }
    }
    const gw = gateway.lookup(gwKey('cap', row.idempotency_key));
    if (gw) return chargeView(finalizeCharge(row.id, gw));
    // Nothing reached the gateway and nothing is in flight → no money moved. Mark retryable.
    return chargeView(markChargeError(row.id, 'NOT_PROCESSED'));
  }

  // ------------------------------------------------------------------ refund
  /** Split a single "whole item" refund line over the original item/fee/VAT lines so VAT is reversed explicitly. */
  function expandRefundLines(chg, lines, amountMinor, amountAedMinor) {
    if (lines.length !== 1 || lines[0].kind !== 'item' || !lines[0].ref) return lines;
    const orig = JSON.parse(chg.lines_json || '[]').filter((l) => l.ref === lines[0].ref && l.kind !== 'discount');
    if (orig.length < 2) return lines;
    const mp = allocate(amountMinor, orig.map((l) => l.amountMinor));
    const ap = allocate(amountAedMinor, orig.map((l) => l.amountAedMinor));
    return orig.map((l, i) => ({ kind: l.kind, ref: l.ref, ...(l.product ? { product: l.product } : {}),
      description: l.kind === 'item' ? (lines[0].description || l.description) : l.description, amountMinor: mp[i], amountAedMinor: ap[i] }));
  }

  function finalizeRefund(id, gw) {
    const r = tx(() => {
      const row = refundById(id);
      if (row.status !== 'pending') return { row, rc: null };
      const chg = chargeById(row.charge_id);
      if (gw.status === 'succeeded') {
        db.run(`UPDATE pay_refunds SET status = 'succeeded', gw_txn_id = ?, failure_reason = NULL, updated_at = ? WHERE id = ? AND status = 'pending'`, gw.id, now(), id);
        const lines = JSON.parse(row.lines_json);
        postEntry(db, { kind: row.purpose, flow: 'out', currency: row.currency, amountMinor: row.amount_minor, amountAedMinor: row.amount_aed_minor, lines,
          chargeId: chg.id, refundId: id, checkoutId: chg.checkout_id, tripItemId: chg.trip_item_id, userId: row.user_id, at: now() });
        const rc = insertReceipt(db, { kind: 'refund', purpose: row.purpose, userId: row.user_id, chargeId: chg.id, refundId: id, checkoutId: chg.checkout_id,
          tripItemId: chg.trip_item_id, currency: row.currency, amountMinor: row.amount_minor, amountAedMinor: row.amount_aed_minor, lines,
          brand: chg.brand, last4: chg.last4, description: row.purpose === 'refund' ? `Refund${row.reason ? ` (${String(row.reason).replace(/_/g, ' ')})` : ''}` : `Refund: ${row.purpose.replace(/_/g, ' ')}`, at: now() });
        return { row: refundById(id), rc, chg };
      }
      // Declined by the gateway: release the reservation.
      db.run(`UPDATE pay_refunds SET status = 'failed', gw_txn_id = ?, failure_reason = ?, updated_at = ? WHERE id = ? AND status = 'pending'`, gw.id, gw.declineCode || 'declined', now(), id);
      db.run('UPDATE pay_charges SET refunded_minor = refunded_minor - ?, refunded_aed_minor = refunded_aed_minor - ?, updated_at = ? WHERE id = ?',
        row.amount_minor, row.amount_aed_minor, now(), row.charge_id);
      return { row: refundById(id), rc: null };
    });
    if (r.rc?.created) {
      notifyReceipt(r.row.user_id, r.rc, 'refund', r.row.currency, r.row.amount_minor, r.chg?.brand, r.chg?.last4);
      ctx.events.publish?.('ops', 'payment', { type: 'refund', refundId: id, chargeId: r.row.charge_id, currency: r.row.currency, amountAedMinor: r.row.amount_aed_minor });
    }
    return r.row;
  }

  function scheduleRefundRetry(row, delayMs = 2_000) {
    try {
      ctx.jobs.enqueue('payments.refundRetry', { refundId: row.id }, { delayMs, maxAttempts: 8, dedupeKey: `payrr:${row.id}:${row.attempts}` });
    } catch (e) { log()?.error('could not enqueue refund retry', { refundId: row.id, error: e.message }); }
  }

  /** Gateway call for a reserved 'pending' refund. Never throws for gateway trouble: stays pending + retry job. */
  async function executeRefund(row) {
    const chg = chargeById(row.charge_id);
    let gw;
    try {
      gw = await gateway.refund({ idemKey: gwKey('rfd', row.idempotency_key), captureId: chg.gw_txn_id, currency: row.currency, amountMinor: row.amount_minor });
    } catch (e) {
      db.run(`UPDATE pay_refunds SET failure_reason = ?, attempts = attempts + 1, updated_at = ? WHERE id = ? AND status = 'pending'`,
        e?.noMoneyMoved ? Codes.PAYMENTS_UNAVAILABLE : 'PAYMENT_NETWORK_ERROR', now(), row.id);
      log()?.warn('refund not completed yet; retry scheduled', { refundId: row.id, code: e?.code });
      const fresh = refundById(row.id);
      scheduleRefundRetry(fresh);
      return fresh;
    }
    return finalizeRefund(row.id, gw);
  }

  /**
   * refund({ idempotencyKey, chargeId, amountMinor (charge currency), amountAedMinor, reason, lines, purpose? })
   *   → { refundId, status:'succeeded'|'failed'|'pending', amountMinor, amountAedMinor, receiptId, ... }
   * 'pending' = provider temporarily unavailable: the refund is reserved and completed by a background job.
   */
  async function refund(args = {}) {
    need();
    const key = assertKey(args.idempotencyKey);
    const purpose = args.purpose || 'refund';
    if (!REFUND_PURPOSES.has(purpose)) throw new AppError(Codes.VALIDATION, 'Unknown refund purpose', 400);
    const existing = refundByKey(key);
    const chg = chargeById(String(args.chargeId ?? existing?.charge_id ?? ''));
    if (!chg) throw new AppError(Codes.NOT_FOUND, 'Charge not found', 404);
    if (chg.status !== 'succeeded') throw new AppError(Codes.CONFLICT, 'Charge is not refundable', 409, { status: chg.status });
    const currency = chg.currency;
    const amountMinor = args.amountMinor;
    if (!isInt(amountMinor) || amountMinor <= 0) throw new AppError(Codes.VALIDATION, 'amountMinor must be a positive integer', 400);
    const amountAedMinor = args.amountAedMinor ?? Math.round((amountMinor * chg.amount_aed_minor) / chg.amount_minor);
    if (!isInt(amountAedMinor) || amountAedMinor < 0) throw new AppError(Codes.VALIDATION, 'amountAedMinor must be an integer', 400);
    const reqLines = normalizeLines(args.lines, currency, amountMinor, amountAedMinor, 'Refund');
    const reason = args.reason == null ? null : String(args.reason).slice(0, 200);
    const hash = sha({ chargeId: chg.id, amountMinor, amountAedMinor, reason, purpose, lines: reqLines });

    const claim = tx(() => {
      const ex = refundByKey(key);
      if (ex) {
        if (ex.request_hash !== hash) throw new AppError(Codes.IDEMPOTENCY_MISMATCH, 'Idempotency key reused with a different request', 409);
        return { mode: ex.status === 'pending' ? 'pending' : 'done', row: ex };
      }
      const c = chargeById(chg.id);
      const remaining = c.amount_minor - c.refunded_minor;
      const remainingAed = c.amount_aed_minor - c.refunded_aed_minor;
      let m = amountMinor;
      let a = amountAedMinor;
      let lines = reqLines;
      if (m > remaining) {
        if (remaining > 0 && m - remaining <= ROUNDING_TOLERANCE_MINOR) {
          m = remaining;
          const mp = allocate(m, lines.map((l) => Math.max(0, l.amountMinor)));
          lines = lines.map((l, i) => ({ ...l, amountMinor: mp[i] }));
        } else {
          throw new AppError('REFUND_EXCEEDS_CHARGE', 'Refund exceeds the remaining refundable amount', 409, { remainingMinor: remaining, currency });
        }
      }
      // Keep the AED books exact: a refund that closes the charge takes exactly the remaining AED.
      if (m === remaining || a > remainingAed) {
        a = Math.max(0, remainingAed);
        const ap = allocate(a, lines.map((l) => Math.max(0, l.amountAedMinor)));
        lines = lines.map((l, i) => ({ ...l, amountAedMinor: ap[i] }));
      }
      lines = expandRefundLines(c, lines, m, a);
      const u = db.run(`UPDATE pay_charges SET refunded_minor = refunded_minor + ?, refunded_aed_minor = refunded_aed_minor + ?, updated_at = ?
                        WHERE id = ? AND status = 'succeeded' AND refunded_minor + ? <= amount_minor`, m, a, now(), c.id, m);
      if (u.changes !== 1) throw new AppError('REFUND_EXCEEDS_CHARGE', 'Refund exceeds the remaining refundable amount', 409, { currency });
      const id = newId('rfd');
      const t = now();
      db.run(`INSERT INTO pay_refunds (id, idempotency_key, request_hash, charge_id, status, purpose, user_id, currency, amount_minor, amount_aed_minor,
                reason, lines_json, attempts, created_at, updated_at) VALUES (?, ?, ?, ?, 'pending', ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)`,
      id, key, hash, c.id, purpose, c.user_id, currency, m, a, reason, JSON.stringify(lines), t, t);
      return { mode: 'own', row: refundById(id) };
    });

    if (claim.mode === 'done') return refundView(claim.row);
    if (claim.mode === 'pending' && inflightRefunds.has(key)) return refundView(await inflightRefunds.get(key));
    const p = executeRefund(claim.row);
    inflightRefunds.set(key, p);
    try {
      return refundView(await p);
    } finally {
      if (inflightRefunds.get(key) === p) inflightRefunds.delete(key);
    }
  }

  async function getRefund(idempotencyKey) {
    need();
    return refundView(refundByKey(String(idempotencyKey)));
  }

  /** Complete a pending refund (job / sweep). */
  async function resumeRefund(refundId) {
    const row = refundById(refundId);
    if (!row || row.status !== 'pending') return refundView(row);
    if (inflightRefunds.has(row.idempotency_key)) return refundView(await inflightRefunds.get(row.idempotency_key));
    const p = (async () => {
      const chg = chargeById(row.charge_id);
      const gw = await gateway.refund({ idemKey: gwKey('rfd', row.idempotency_key), captureId: chg.gw_txn_id, currency: row.currency, amountMinor: row.amount_minor });
      return finalizeRefund(row.id, gw);
    })();
    inflightRefunds.set(row.idempotency_key, p);
    try {
      return refundView(await p);
    } finally {
      inflightRefunds.delete(row.idempotency_key);
    }
  }

  // ------------------------------------------------------------------ cruise final payments
  /**
   * scheduleFinalPayment({ idempotencyKey, tripItemId, userId, amountAedMinor, dueAt, paymentToken, currency? }) → { scheduleId, status, dueAt, jobId }
   */
  async function scheduleFinalPayment(args = {}) {
    need();
    const key = assertKey(args.idempotencyKey);
    const { tripItemId, amountAedMinor, dueAt, paymentToken } = args;
    if (!tripItemId) throw new AppError(Codes.VALIDATION, 'tripItemId required', 400);
    if (!isInt(amountAedMinor) || amountAedMinor <= 0) throw new AppError(Codes.VALIDATION, 'amountAedMinor must be a positive integer', 400);
    if (!Number.isFinite(dueAt)) throw new AppError(Codes.VALIDATION, 'dueAt (epoch ms) required', 400);
    const userId = String(args.userId ?? '');
    if (!userId) throw new AppError(Codes.VALIDATION, 'userId required', 400);
    let currency = args.currency;
    if (!currency) {
      try { currency = db.get('SELECT t.currency AS c FROM trip_items i JOIN trips t ON t.id = i.trip_id WHERE i.id = ?', tripItemId)?.c; } catch { /* no core tables */ }
    }
    currency = assertCurrency(currency || 'AED');
    const res = tx(() => {
      const ex = db.get('SELECT * FROM pay_schedules WHERE idempotency_key = ?', key);
      if (ex) {
        if (ex.trip_item_id !== String(tripItemId) || ex.amount_aed_minor !== amountAedMinor || ex.user_id !== userId) {
          throw new AppError(Codes.IDEMPOTENCY_MISMATCH, 'Idempotency key reused with a different request', 409);
        }
        return { row: ex, created: false };
      }
      const id = newId('sch');
      const t = now();
      db.run(`INSERT INTO pay_schedules (id, idempotency_key, trip_item_id, user_id, currency, amount_aed_minor, due_at, payment_token, status, created_at, updated_at)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'scheduled', ?, ?)`, id, key, String(tripItemId), userId, currency, amountAedMinor, Math.round(dueAt), paymentToken ?? null, t, t);
      return { row: db.get('SELECT * FROM pay_schedules WHERE id = ?', id), created: true };
    });
    let jobId = res.row.job_id;
    if (!jobId && res.row.status === 'scheduled') {
      jobId = ctx.jobs.enqueue('payments.finalPayment', { scheduleId: res.row.id }, { runAt: res.row.due_at, maxAttempts: finalPaymentAttempts(), dedupeKey: `payfp:${res.row.id}` });
      db.run('UPDATE pay_schedules SET job_id = ?, updated_at = ? WHERE id = ?', jobId, now(), res.row.id);
    }
    return { scheduleId: res.row.id, status: res.row.status, dueAt: res.row.due_at, jobId, currency, amountAedMinor: res.row.amount_aed_minor };
  }

  function finalPaymentAttempts() { const n = Number(process.env.PAY_FINAL_PAYMENT_ATTEMPTS); return Number.isInteger(n) && n > 0 ? n : 4; }

  function scheduleView(s) {
    return s ? { scheduleId: s.id, tripItemId: s.trip_item_id, userId: s.user_id, currency: s.currency, amountAedMinor: s.amount_aed_minor, dueAt: s.due_at,
      status: s.status, chargeId: s.charge_id, attempts: s.attempts, lastError: s.last_error, createdAt: s.created_at } : null;
  }

  /** Cancel a scheduled final payment (e.g. cruise cancelled). */
  async function cancelFinalPayment({ scheduleId, tripItemId } = {}) {
    need();
    const r = scheduleId
      ? db.run(`UPDATE pay_schedules SET status = 'cancelled', updated_at = ? WHERE id = ? AND status = 'scheduled'`, now(), scheduleId)
      : db.run(`UPDATE pay_schedules SET status = 'cancelled', updated_at = ? WHERE trip_item_id = ? AND status = 'scheduled'`, now(), String(tripItemId));
    return { cancelled: r.changes };
  }

  /**
   * Move a still-scheduled final payment (cruise rebooked onto another sailing → new due date / balance).
   * rescheduleFinalPayment({ tripItemId, dueAt, amountAedMinor? }) → { rescheduled, scheduleId?, dueAt?, jobId? }
   */
  async function rescheduleFinalPayment({ tripItemId, dueAt, amountAedMinor } = {}) {
    need();
    if (!tripItemId) throw new AppError(Codes.VALIDATION, 'tripItemId required', 400);
    if (!Number.isFinite(dueAt)) throw new AppError(Codes.VALIDATION, 'dueAt (epoch ms) required', 400);
    if (amountAedMinor != null && (!isInt(amountAedMinor) || amountAedMinor <= 0)) throw new AppError(Codes.VALIDATION, 'amountAedMinor must be a positive integer', 400);
    const s = db.get(`SELECT * FROM pay_schedules WHERE trip_item_id = ? AND status = 'scheduled' ORDER BY created_at DESC LIMIT 1`, String(tripItemId));
    if (!s) return { rescheduled: 0 };
    const due = Math.round(dueAt);
    const amount = amountAedMinor ?? s.amount_aed_minor;
    // A new job id per (schedule, due date): the old job finds a different due_at/job_id and exits without charging.
    const jobId = ctx.jobs.enqueue('payments.finalPayment', { scheduleId: s.id }, { runAt: due, maxAttempts: finalPaymentAttempts(), dedupeKey: `payfp:${s.id}:${due}` });
    const u = db.run(`UPDATE pay_schedules SET due_at = ?, amount_aed_minor = ?, job_id = ?, updated_at = ? WHERE id = ? AND status = 'scheduled'`,
      due, amount, jobId, now(), s.id);
    return { rescheduled: u.changes, scheduleId: s.id, dueAt: due, amountAedMinor: amount, jobId };
  }

  /**
   * Every succeeded charge that paid for a trip item, with what is still refundable — the original checkout charge
   * first, then the item's own charges (final payment, change fee, fare difference). Used by the core to spread an
   * item refund over the charges that actually took the money.
   * refundSources({ chargeId, tripItemId }) → [{ chargeId, currency, purpose, remainingMinor, remainingAedMinor }]
   */
  function refundSources({ chargeId, tripItemId } = {}) {
    const rows = db.all(`SELECT * FROM pay_charges WHERE status = 'succeeded' AND (id = ? OR trip_item_id = ?)
                         ORDER BY CASE WHEN id = ? THEN 0 ELSE 1 END, created_at`, String(chargeId ?? ''), String(tripItemId ?? ''), String(chargeId ?? ''));
    return rows.map((c) => ({ chargeId: c.id, currency: c.currency, purpose: c.purpose,
      remainingMinor: c.amount_minor - c.refunded_minor, remainingAedMinor: c.amount_aed_minor - c.refunded_aed_minor }))
      .filter((s) => s.remainingMinor > 0 && s.remainingAedMinor > 0);
  }

  /** True once a payment movement with this key was recorded on the trip item (makes recordPayment exactly-once). */
  function alreadyRecorded(tripItemId, key) {
    try {
      const row = db.get('SELECT history_json FROM trip_items WHERE id = ?', String(tripItemId));
      return !!row?.history_json && row.history_json.includes(`"payKey":"${key}"`);
    } catch { return false; }
  }
  function recordOnTrip(tripItemId, deltaAedMinor, key, note) {
    if (!ctx.trips?.recordPayment || alreadyRecorded(tripItemId, key)) return;
    try { ctx.trips.recordPayment(tripItemId, deltaAedMinor, { ...note, payKey: key }); } catch (e) { log()?.warn('recordPayment failed', { error: e.message }); }
  }

  /** Charge one due schedule. attempt = job attempt number (each attempt uses its own key, prior keys reconciled first). */
  async function processFinalPayment(scheduleId, attempt = 1) {
    need();
    const s = db.get('SELECT * FROM pay_schedules WHERE id = ?', scheduleId);
    if (!s || s.status !== 'scheduled') return scheduleView(s);
    db.run('UPDATE pay_schedules SET attempts = ?, updated_at = ? WHERE id = ?', attempt, now(), s.id);
    // A previous attempt may have captured money but crashed before we recorded it: never charge twice.
    for (let a = 1; a < attempt; a++) {
      const prev = await getCharge(`fp:${s.id}:${a}`);
      if (prev?.status === 'succeeded') return markFinalPaid(s, prev);
    }
    const amountMinor = ctx.money.convert(s.amount_aed_minor, s.currency);
    const res = await charge({
      idempotencyKey: `fp:${s.id}:${attempt}`, userId: s.user_id, currency: s.currency, amountMinor, amountAedMinor: s.amount_aed_minor,
      paymentToken: s.payment_token, purpose: 'final_payment', tripItemId: s.trip_item_id,
      lines: [{ kind: 'item', ref: s.trip_item_id, product: 'cruises', description: 'Cruise final payment (balance)', amountMinor, amountAedMinor: s.amount_aed_minor }],
    });
    if (res.status === 'succeeded') return markFinalPaid(s, res);
    db.run('UPDATE pay_schedules SET last_error = ?, updated_at = ? WHERE id = ?', res.failureReason || 'declined', now(), s.id);
    throw new AppError(Codes.PAYMENT_FAILED, `Final payment failed: ${res.failureReason || 'declined'}`, 402);
  }

  function markFinalPaid(s, ch) {
    const u = db.run(`UPDATE pay_schedules SET status = 'paid', charge_id = ?, last_error = NULL, updated_at = ? WHERE id = ? AND status = 'scheduled'`, ch.chargeId, now(), s.id);
    if (u.changes === 1) {
      try { ctx.trips?.updateItem?.(s.trip_item_id, {}, { event: 'final_payment_paid', chargeId: ch.chargeId, amountAedMinor: s.amount_aed_minor }); } catch (e) { log()?.warn('trip history update failed', { error: e.message }); }
      recordOnTrip(s.trip_item_id, s.amount_aed_minor, `fp:${s.id}`, { event: 'final_payment', chargeId: ch.chargeId });
      try {
        ctx.events.notify(s.user_id, { kind: 'payment.final_payment', severity: 'success', title: 'Cruise final payment received',
          body: `${ctx.money.format(ch.amountMinor, ch.currency)} charged to your card. Your cruise is fully paid.`,
          data: { scheduleId: s.id, tripItemId: s.trip_item_id, chargeId: ch.chargeId, receiptId: ch.receiptId } });
      } catch (e) { log()?.warn('notify failed', { error: e.message }); }
    }
    return scheduleView(db.get('SELECT * FROM pay_schedules WHERE id = ?', s.id));
  }

  async function finalPaymentDead(_ctx, payload, _job, err) {
    const s = db.get('SELECT * FROM pay_schedules WHERE id = ?', payload.scheduleId);
    if (!s || s.status !== 'scheduled') return;
    db.run(`UPDATE pay_schedules SET status = 'failed', last_error = ?, updated_at = ? WHERE id = ? AND status = 'scheduled'`, String(err?.code || 'failed'), now(), s.id);
    try {
      ctx.events.notify(s.user_id, { kind: 'payment.final_payment_failed', severity: 'danger', title: 'Cruise final payment failed',
        body: `We could not charge ${ctx.money.format(ctx.money.convert(s.amount_aed_minor, s.currency), s.currency)}. Please update your card or contact us to keep your cabin.`,
        data: { scheduleId: s.id, tripItemId: s.trip_item_id } });
    } catch { /* ignore */ }
    try {
      const t = db.get('SELECT trip_id FROM trip_items WHERE id = ?', s.trip_item_id);
      ctx.trips?.openHelp?.({ tripId: t?.trip_id ?? null, tripItemId: s.trip_item_id, userId: s.user_id, reason: 'Cruise final payment failed after retries', source: 'system' });
    } catch { /* ignore */ }
    ctx.events.publish?.('ops', 'payment', { type: 'final_payment_failed', scheduleId: s.id });
  }

  // ------------------------------------------------------------------ change fees / fare differences
  /**
   * adjust({ idempotencyKey, itemId, tripRef?, kind:'change_fee'|'fare_difference', amountAedMinor (>0 charge, <0 refund), actor? })
   * actor = req.user (omit for trusted system calls). Refunds require a staff role.
   */
  async function adjust({ idempotencyKey, itemId, tripRef, kind, amountAedMinor, actor, description } = {}) {
    need();
    assertKey(idempotencyKey);
    if (kind !== 'change_fee' && kind !== 'fare_difference') throw new AppError(Codes.VALIDATION, "kind must be 'change_fee' or 'fare_difference'", 400);
    if (!isInt(amountAedMinor) || amountAedMinor === 0) throw new AppError(Codes.VALIDATION, 'amountAedMinor must be a non-zero integer', 400);
    const item = db.get(`SELECT i.id, i.title, i.charge_id, i.product, t.user_id, t.currency, t.ref FROM trip_items i JOIN trips t ON t.id = i.trip_id
                         WHERE i.id = ? ${tripRef ? 'AND t.ref = ?' : ''}`, ...(tripRef ? [String(itemId), String(tripRef)] : [String(itemId)]));
    if (!item) throw new AppError(Codes.NOT_FOUND, 'Trip item not found', 404);
    if (actor) {
      const staff = ['consultant', 'ops', 'finance', 'admin'].includes(actor.role);
      if (!staff && String(actor.id) !== item.user_id) throw new AppError(Codes.FORBIDDEN, 'Not allowed', 403);
      if (amountAedMinor < 0 && !staff) throw new AppError(Codes.FORBIDDEN, 'Only staff can issue adjustment refunds', 403);
    }
    const original = item.charge_id ? chargeById(item.charge_id) : null;
    const key = `adj:${item.id}:${idempotencyKey}`;
    const label = description || (kind === 'change_fee' ? `Change fee - ${item.title}` : `Fare difference - ${item.title}`);
    let result;
    if (amountAedMinor > 0) {
      if (!original?.token) throw new AppError(Codes.CONFLICT, 'No card on file for this booking', 409);
      const currency = item.currency;
      let aedLines;
      if (kind === 'change_fee') {
        // Agency change fee: a service fee line + 5% UAE VAT on it.
        aedLines = [{ kind: 'fee', ref: item.id, description: label, amountAedMinor }, { kind: 'vat', ref: item.id, description: 'VAT 5% on change fee', amountAedMinor: vatOn(amountAedMinor) }];
      } else {
        aedLines = [{ kind: 'item', ref: item.id, product: item.product, description: label, amountAedMinor }];
      }
      const totalAed = aedLines.reduce((a, l) => a + l.amountAedMinor, 0);
      const totalMinor = ctx.money.convert(totalAed, currency);
      const parts = allocate(totalMinor, aedLines.map((l) => l.amountAedMinor));
      const lines = aedLines.map((l, i) => ({ ...l, amountMinor: parts[i] }));
      const ch = await charge({ idempotencyKey: key, userId: item.user_id, currency, amountMinor: totalMinor, amountAedMinor: totalAed, lines,
        paymentToken: original.token, purpose: kind, tripItemId: item.id });
      result = { direction: 'charge', ...ch };
    } else {
      if (!original) throw new AppError(Codes.CONFLICT, 'No payment on file for this booking', 409);
      const aed = -amountAedMinor;
      const minor = ctx.money.convert(aed, original.currency);
      const rf = await refund({ idempotencyKey: key, chargeId: original.id, amountMinor: minor, amountAedMinor: aed, reason: kind, purpose: kind,
        lines: [{ kind: 'item', ref: `${item.id}:${kind}`, description: label, amountMinor: minor, amountAedMinor: aed }] });
      result = { direction: 'refund', ...rf };
    }
    if (result.status === 'succeeded' || result.status === 'pending') {
      // Keep trip_items.paid_aed_minor (the refund cap) right: + charges, − refunds. Exactly once per key.
      recordOnTrip(item.id, amountAedMinor > 0 ? (result.amountAedMinor ?? amountAedMinor) : amountAedMinor, key, { event: 'payment_adjustment', kind });
      try {
        ctx.trips?.updateItem?.(item.id, {}, { event: 'payment_adjustment', kind, amountAedMinor, chargeId: result.chargeId ?? null, refundId: result.refundId ?? null, key });
      } catch (e) { log()?.warn('trip history update failed', { error: e.message }); }
    }
    return { kind, tripRef: item.ref, itemId: item.id, ...result };
  }

  // ------------------------------------------------------------------ receipts / queries
  function receiptById(id) { return receiptView(db, db.get('SELECT * FROM pay_receipts WHERE id = ?', id)); }
  function receiptsFor(userId, { limit = 100 } = {}) {
    return db.all('SELECT * FROM pay_receipts WHERE user_id = ? ORDER BY created_at DESC LIMIT ?', String(userId), Math.min(500, Number(limit) || 100)).map((r) => receiptView(db, r));
  }

  // ------------------------------------------------------------------ recovery sweep
  async function reconcile() {
    if (!ctx) return { charges: 0, refunds: 0 };
    const cutoff = now() - STALE_PENDING_MS;
    let charges = 0;
    let refunds = 0;
    for (const r of db.all(`SELECT idempotency_key FROM pay_charges WHERE status = 'pending' AND updated_at < ? LIMIT 200`, cutoff)) {
      if (inflightCharges.has(r.idempotency_key)) continue;
      try { await getCharge(r.idempotency_key); charges++; } catch (e) { log()?.warn('charge reconcile failed', { error: e.message }); }
    }
    if (!gateway.control.isDown()) {
      for (const r of db.all(`SELECT id FROM pay_refunds WHERE status = 'pending' AND updated_at < ? LIMIT 200`, cutoff)) {
        try { await resumeRefund(r.id); refunds++; } catch (e) { log()?.warn('refund reconcile failed', { error: e.message }); }
      }
    }
    return { charges, refunds };
  }

  // ------------------------------------------------------------------ testkit
  const testkit = {
    setDown(v = true) { return gateway ? gateway.control.setDown(v) : { up: !v }; },
    isDown() { return gateway ? gateway.control.isDown() : false; },
    setLatency(minMs, maxMs) { gateway?.control.setLatency(minMs, maxMs); },
    failNext(n = 1) { gateway?.control.failNext(n); },
    dropNextResponse(n = 1) { gateway?.control.dropNextResponse(n); },
    /** Number of successful card captures (actual money movements) for a checkout — authoritative, from the gateway's records. */
    chargesForCheckout(checkoutId) {
      if (!db) return 0;
      return db.get(`SELECT COUNT(*) AS n FROM pay_gw_txns WHERE checkout_id = ? AND type = 'capture' AND status = 'succeeded'`, String(checkoutId)).n;
    },
    /** Money moved through the gateway since the last reset(): { count, byCurrency, refunds, refundedByCurrency, declines }. */
    totalCharged() {
      const c = gateway?.control.counters();
      if (!c) return { count: 0, byCurrency: {}, refunds: 0, refundedByCurrency: {}, declines: 0 };
      return { count: c.captures, byCurrency: { ...c.capturedByCurrency }, refunds: c.refunds, refundedByCurrency: { ...c.refundedByCurrency }, declines: c.declines,
        byCheckout: Object.fromEntries(c.byCheckout) };
    },
    /** All-time totals from the DB (gateway records). */
    dbTotals() {
      if (!db) return {};
      const rows = db.all(`SELECT type, currency, COUNT(*) AS n, SUM(amount_minor) AS s FROM pay_gw_txns WHERE status = 'succeeded' GROUP BY type, currency`);
      return rows.reduce((o, r) => { (o[r.type] ||= {})[r.currency] = { count: r.n, amountMinor: r.s }; return o; }, {});
    },
    /** Reset in-memory counters and fault injection (DB records are kept: they are the audit trail). */
    reset() { gateway?.control.resetCounters(); gateway?.control.resetFaults(); },
    resetCounters() { gateway?.control.resetCounters(); },
    reconcile,
    processFinalPayment,
    TEST_CARDS: { success: '4242424242424242', declined: '4000000000000002', insufficientFunds: '4000000000009995' },
  };

  // ------------------------------------------------------------------ provider object
  const provider = {
    name: 'testpay',
    migrations,
    init(c) {
      ctx = c;
      db = c.db;
      tx = c.tx;
      gateway = createGateway({ db, tx, now, logger: c.logger });
      try {
        c.jobs.register('payments.finalPayment', async (_ctx, payload, job) => {
          // After rescheduleFinalPayment the schedule points at a newer job: the stale one exits without charging.
          const cur = db.get('SELECT job_id FROM pay_schedules WHERE id = ?', payload.scheduleId);
          if (cur?.job_id && job?.id && cur.job_id !== job.id) return;
          await processFinalPayment(payload.scheduleId, job?.attempts || 1);
        }, { onDead: finalPaymentDead });
        c.jobs.register('payments.refundRetry', async (_ctx, payload) => {
          const r = await resumeRefund(payload.refundId);
          if (r?.status === 'pending') throw new AppError(Codes.PAYMENTS_UNAVAILABLE, 'Refund still pending', 503);
        }, { onDead: async (_c, payload) => {
          const r = refundById(payload.refundId);
          log()?.error('refund retries exhausted; left pending for the reconcile sweep', { refundId: payload.refundId });
          c.events.publish?.('ops', 'payment', { type: 'refund_stuck', refundId: payload.refundId, chargeId: r?.charge_id });
        } });
      } catch (e) { c.logger?.warn('payments job handlers already registered', { error: e.message }); }
      try { c.jobs.every?.('payments.reconcile', 30_000, () => reconcile()); } catch { /* optional */ }
    },
    routes(router, c) { mountRoutes(router, c || ctx, provider); },
    async tokenize({ cardNumber, expMonth, expYear, cvc, holder, userId } = {}) {
      need();
      const r = await gateway.tokenize({ cardNumber, expMonth, expYear, cvc, holder, userId });
      return { token: r.token, brand: r.brand, last4: r.last4, expMonth: r.expMonth, expYear: r.expYear };
    },
    charge,
    getCharge,
    refund,
    getRefund,
    scheduleFinalPayment,
    rescheduleFinalPayment,
    refundSources,
    cancelFinalPayment,
    processFinalPayment,
adjust,
    health() { return gateway ? gateway.health() : { up: false, name: 'testpay', reason: 'not initialised' }; },
    // queries used by routes
    _q: {
      chargeById: (id) => chargeView(chargeById(id)),
      refundsOf: (chargeId) => db.all('SELECT * FROM pay_refunds WHERE charge_id = ? ORDER BY created_at', chargeId).map(refundView),
      receiptById, receiptsFor,
      schedulesFor: (userId) => db.all('SELECT * FROM pay_schedules WHERE user_id = ? ORDER BY due_at', String(userId)).map(scheduleView),
      allSchedules: () => db.all('SELECT * FROM pay_schedules ORDER BY due_at DESC LIMIT 500').map(scheduleView),
      db: () => db,
    },
    reconcile,
    testkit,
  };
  return provider;
}

const provider = createPaymentsProvider();
export const testkit = provider.testkit;
export default provider;
