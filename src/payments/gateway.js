// OWNED BY AGENT 7 (Payments) — "TestPay": a fictional card gateway simulated inside the app (test mode only).
//
// * Own latency (TESTPAY_LATENCY_MIN_MS / TESTPAY_LATENCY_MAX_MS, default 40–200 ms).
// * Kill switch: setDown(true) → every call fails with PAYMENTS_UNAVAILABLE *before* any money moves.
// * Test cards: 4242 4242 4242 4242 succeeds, 4000 0000 0000 0002 declined, 4000 0000 0000 9995 insufficient funds;
//   any other Luhn-valid number of a known brand succeeds. Luhn + expiry + CVC checked at tokenize.
// * Idempotent on idem_key (UNIQUE in pay_gw_txns): the gateway itself never moves money twice for one key.
// * Fault injection for QA: failNext(n) (gateway unreachable for next n calls), dropNextResponse(n) (money moves
//   but the response is "lost" — the caller sees a network error and must recover with lookup()).
//
// The PAN and CVC exist only as local variables inside tokenize(); they are never stored, logged or returned.
import { createHash, randomBytes } from 'node:crypto';
import { AppError, Codes } from '../core/errors.js';
import { newId } from '../core/ids.js';

const TEST_CARDS = new Map([
  ['4242424242424242', 'ok'],
  ['4000000000000002', 'declined'],
  ['4000000000009995', 'insufficient_funds'],
]);

/** Luhn checksum. */
export function luhnValid(digits) {
  if (!/^\d{12,19}$/.test(digits)) return false;
  let sum = 0;
  let dbl = false;
  for (let i = digits.length - 1; i >= 0; i--) {
    let d = digits.charCodeAt(i) - 48;
    if (dbl) { d *= 2; if (d > 9) d -= 9; }
    sum += d;
    dbl = !dbl;
  }
  return sum % 10 === 0;
}

export function brandOf(digits) {
  if (/^4/.test(digits)) return 'visa';
  if (/^(5[1-5]|2(2[2-9]|[3-6]\d|7[01]|720))/.test(digits)) return 'mastercard';
  if (/^3[47]/.test(digits)) return 'amex';
  if (/^(6011|65|64[4-9])/.test(digits)) return 'discover';
  return null;
}

export class GatewayUnavailable extends AppError {
  constructor(message = 'Payment provider unavailable') {
    super(Codes.PAYMENTS_UNAVAILABLE, message, 503);
    this.name = 'GatewayUnavailable';
    this.noMoneyMoved = true;
  }
}

export class GatewayNetworkError extends AppError {
  constructor() {
    super('PAYMENT_NETWORK_ERROR', 'Connection to payment provider lost', 504);
    this.name = 'GatewayNetworkError';
    this.ambiguous = true; // money MAY have moved: caller must look the key up
  }
}

/**
 * @param {{db:any, tx:Function, now:()=>number, logger:any}} deps
 */
export function createGateway({ db, tx, now, logger }) {
  const state = {
    down: false,
    latencyMin: num(process.env.TESTPAY_LATENCY_MIN_MS, 40),
    latencyMax: num(process.env.TESTPAY_LATENCY_MAX_MS, 200),
    failNext: 0,
    dropNext: 0,
  };
  const pepper = randomBytes(16);
  // In-memory counters of actual money movements (testkit). Reset with resetCounters().
  let counters = freshCounters();

  function freshCounters() {
    return { captures: 0, refunds: 0, declines: 0, byCheckout: new Map(), capturedByCurrency: {}, refundedByCurrency: {} };
  }

  async function latency() {
    const { latencyMin: a, latencyMax: b } = state;
    const ms = b <= 0 ? 0 : a + Math.random() * Math.max(0, b - a);
    if (ms > 0) await new Promise((r) => setTimeout(r, ms));
  }

  function checkReachable() {
    if (state.down) throw new GatewayUnavailable();
    if (state.failNext > 0) { state.failNext--; throw new GatewayUnavailable('Payment provider did not respond'); }
  }

  /**
   * Vault a card. Returns only non-sensitive data. PAN/CVC never leave this function.
   * @returns {Promise<{token:string, brand:string, last4:string, expMonth:number, expYear:number}>}
   */
  async function tokenize({ cardNumber, expMonth, expYear, cvc, holder, userId = null }) {
    // Validate first (no latency for obviously bad input); messages never echo the input.
    let digits = String(cardNumber ?? '').replace(/[\s-]/g, '');
    if (!/^\d{12,19}$/.test(digits) || !luhnValid(digits)) { digits = ''; throw new AppError(Codes.VALIDATION, 'Card number is invalid', 400, { field: 'cardNumber' }); }
    const brand = brandOf(digits);
    if (!brand) { digits = ''; throw new AppError(Codes.VALIDATION, 'Card brand not supported', 400, { field: 'cardNumber' }); }
    const m = Number(expMonth);
    let y = Number(expYear);
    if (y >= 0 && y < 100) y += 2000;
    if (!Number.isInteger(m) || m < 1 || m > 12 || !Number.isInteger(y)) { digits = ''; throw new AppError(Codes.VALIDATION, 'Expiry date is invalid', 400, { field: 'exp' }); }
    const d = new Date(now());
    if (y < d.getUTCFullYear() || (y === d.getUTCFullYear() && m < d.getUTCMonth() + 1) || y > d.getUTCFullYear() + 25) {
      digits = ''; throw new AppError('CARD_EXPIRED', 'Card has expired or expiry is invalid', 400, { field: 'exp' });
    }
    const cvcLen = brand === 'amex' ? 4 : 3;
    if (!new RegExp(`^\\d{${cvcLen}}$`).test(String(cvc ?? ''))) { digits = ''; throw new AppError(Codes.VALIDATION, 'Security code is invalid', 400, { field: 'cvc' }); }
    const holderName = String(holder ?? '').replace(/[^\p{L}\p{M} .'-]/gu, '').trim().slice(0, 80);

    const behaviour = TEST_CARDS.get(digits) || 'ok';
    const last4 = digits.slice(-4);
    // Keyed, non-reversible fingerprint (in-process pepper) — lets us spot reuse within a run without storing the PAN.
    const fingerprint = createHash('sha256').update(pepper).update(digits).digest('base64url').slice(0, 22);
    digits = ''; // drop our reference to the PAN as early as possible
    await latency();
    checkReachable();
    const token = `tok_${randomBytes(18).toString('base64url')}`;
    db.run(`INSERT INTO pay_tokens (token, user_id, brand, last4, exp_month, exp_year, holder, behaviour, fingerprint, created_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, token, userId == null ? null : String(userId), brand, last4, m, y, holderName || null, behaviour, fingerprint, now());
    return { token, brand, last4, expMonth: m, expYear: y };
  }

  function tokenRow(token) {
    return token ? db.get('SELECT token, user_id, brand, last4, exp_month, exp_year, holder, behaviour FROM pay_tokens WHERE token = ?', String(token)) : null;
  }

  function txnView(r) {
    return r ? { id: r.id, idemKey: r.idem_key, type: r.type, status: r.status, declineCode: r.decline_code, currency: r.currency, amountMinor: r.amount_minor, createdAt: r.created_at } : null;
  }

  function lookup(idemKey) {
    return txnView(db.get('SELECT * FROM pay_gw_txns WHERE idem_key = ?', idemKey));
  }

  function count(kind, row) {
    if (row.status !== 'succeeded') { counters.declines++; return; }
    if (kind === 'capture') {
      counters.captures++;
      counters.capturedByCurrency[row.currency] = (counters.capturedByCurrency[row.currency] || 0) + row.amount_minor;
      if (row.checkout_id) counters.byCheckout.set(row.checkout_id, (counters.byCheckout.get(row.checkout_id) || 0) + 1);
    } else {
      counters.refunds++;
      counters.refundedByCurrency[row.currency] = (counters.refundedByCurrency[row.currency] || 0) + row.amount_minor;
    }
  }

  function finishCall(result) {
    if (state.dropNext > 0) { state.dropNext--; throw new GatewayNetworkError(); }
    return result;
  }

  /**
   * Capture (authorise + capture) money. Idempotent per idemKey.
   * @returns {Promise<{id:string, status:'succeeded'|'declined', declineCode?:string}>}
   */
  async function capture({ idemKey, token, currency, amountMinor, checkoutId = null }) {
    await latency();
    checkReachable();
    const t = tokenRow(token);
    const { row, created } = tx(() => {
      const existing = db.get('SELECT * FROM pay_gw_txns WHERE idem_key = ?', idemKey);
      if (existing) return { row: existing, created: false };
      let status = 'succeeded';
      let decline = null;
      if (!t) { status = 'declined'; decline = 'invalid_token'; }
      else if (t.behaviour === 'declined') { status = 'declined'; decline = 'card_declined'; }
      else if (t.behaviour === 'insufficient_funds') { status = 'declined'; decline = 'insufficient_funds'; }
      else {
        const d = new Date(now());
        if (t.exp_year < d.getUTCFullYear() || (t.exp_year === d.getUTCFullYear() && t.exp_month < d.getUTCMonth() + 1)) { status = 'declined'; decline = 'expired_card'; }
      }
      const id = newId('tpx');
      db.run(`INSERT INTO pay_gw_txns (id, idem_key, type, status, decline_code, token, checkout_id, currency, amount_minor, created_at)
              VALUES (?, ?, 'capture', ?, ?, ?, ?, ?, ?, ?)`, id, idemKey, status, decline, t ? t.token : null, checkoutId, currency, amountMinor, now());
      return { row: db.get('SELECT * FROM pay_gw_txns WHERE id = ?', id), created: true };
    });
    if (created) count('capture', row);
    return finishCall({ id: row.id, status: row.status, declineCode: row.decline_code || undefined });
  }

  /** Refund part of a capture. Idempotent per idemKey. */
  async function refund({ idemKey, captureId, currency, amountMinor }) {
    await latency();
    checkReachable();
    const { row, created } = tx(() => {
      const existing = db.get('SELECT * FROM pay_gw_txns WHERE idem_key = ?', idemKey);
      if (existing) return { row: existing, created: false };
      const cap = db.get(`SELECT * FROM pay_gw_txns WHERE id = ? AND type = 'capture' AND status = 'succeeded'`, captureId);
      const already = db.get(`SELECT COALESCE(SUM(amount_minor),0) AS s FROM pay_gw_txns WHERE parent_id = ? AND type = 'refund' AND status = 'succeeded'`, captureId).s;
      let status = 'succeeded';
      let decline = null;
      if (!cap) { status = 'declined'; decline = 'no_such_capture'; }
      else if (cap.currency !== currency) { status = 'declined'; decline = 'currency_mismatch'; }
      else if (already + amountMinor > cap.amount_minor) { status = 'declined'; decline = 'exceeds_captured'; }
      const id = newId('tpx');
      db.run(`INSERT INTO pay_gw_txns (id, idem_key, type, status, decline_code, parent_id, checkout_id, currency, amount_minor, created_at)
              VALUES (?, ?, 'refund', ?, ?, ?, ?, ?, ?, ?)`, id, idemKey, status, decline, captureId, cap?.checkout_id ?? null, currency, amountMinor, now());
      return { row: db.get('SELECT * FROM pay_gw_txns WHERE id = ?', id), created: true };
    });
    if (created) count('refund', row);
    return finishCall({ id: row.id, status: row.status, declineCode: row.decline_code || undefined });
  }

  function health() { return { up: !state.down, name: 'testpay', mode: 'test' }; }

  const control = {
    setDown(v = true) { state.down = !!v; logger?.warn?.('testpay kill switch', { down: state.down }); return health(); },
    isDown: () => state.down,
    setLatency(minMs, maxMs = minMs) { state.latencyMin = Math.max(0, Number(minMs) || 0); state.latencyMax = Math.max(state.latencyMin, Number(maxMs) || 0); },
    failNext(n = 1) { state.failNext = Math.max(0, n | 0); },
    dropNextResponse(n = 1) { state.dropNext = Math.max(0, n | 0); },
    counters: () => counters,
    resetCounters() { counters = freshCounters(); },
    resetFaults() { state.down = false; state.failNext = 0; state.dropNext = 0; },
  };

  return { tokenize, tokenRow, capture, refund, lookup, health, control };
}

function num(v, d) { const n = Number(v); return v !== undefined && v !== '' && Number.isFinite(n) ? n : d; }
