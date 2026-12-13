// OWNED BY AGENT 1 — checkout orchestration. Backbone of hard rules 1 & 2. See ARCHITECTURE.md §9.2.
//
//   confirm EVERY item with its supplier  →  only then charge ONCE (idempotency key)  →  finalize trip
//   any confirm fails → release_all (charge nothing) | keep_rest | ask (awaiting_decision)
//   charge fails      → cancel confirmed items with suppliers, charge nothing
//   post-charge item failure → cancel that item + automatic refund of exactly what was paid for it
//
// Exactly-once is guaranteed by the database, not by timing:
//   * checkouts.idempotency_key UNIQUE                 (same key → same checkout, same result)
//   * partial UNIQUE index (basket_id) WHERE status<>'failed' (different keys → still one live checkout)
//   * conditional UPDATE to 'charging'                 (only one code path can ever reach payments.charge)
//   * payments.charge idempotent on 'chk:<checkoutId>' (provider never moves money twice)
import { createHash } from 'node:crypto';
import { AppError, Codes, notFound, forbidden, validation } from './errors.js';
import { newId } from './ids.js';
import { itemFromRow } from './basket.js';
import { STAFF_ROLES } from './events.js';

const TERMINAL = new Set(['completed', 'failed']);
const POLICIES = new Set(['ask', 'release_all', 'keep_rest']);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** @param {any} ctx @returns {import('./contracts.js').Booking} */
export function createBooking(ctx) {
  const { db } = ctx;
  const now = () => ctx.now();
  /** checkout ids being processed by this process (recovery must not touch them) */
  const active = new Set();

  const getRow = (id) => db.get('SELECT * FROM checkouts WHERE id = ?', id);
  const basketItems = (basketId) => db.all('SELECT * FROM basket_items WHERE basket_id = ? ORDER BY created_at', basketId).map(itemFromRow);

  function setStatus(id, from, to, extra = {}) {
    const cols = Object.keys(extra);
    const sets = ['status = ?', 'updated_at = ?', ...cols.map((c) => `${c} = ?`)].join(', ');
    const fromList = Array.isArray(from) ? from : [from];
    const res = db.run(`UPDATE checkouts SET ${sets} WHERE id = ? AND status IN (${fromList.map(() => '?').join(',')})`,
      to, now(), ...cols.map((c) => extra[c]), id, ...fromList);
    return res.changes === 1;
  }

  function sealRequest(obj) {
    const s = JSON.stringify(obj);
    return ctx.security?.encrypt ? ctx.security.encrypt(s) : s;
  }
  function openRequest(sealed) {
    if (!sealed) return { travellers: [], paymentToken: null };
    try { return JSON.parse(ctx.security?.decrypt ? ctx.security.decrypt(sealed) : sealed); } catch { return { travellers: [], paymentToken: null }; }
  }

  /** Public view of a checkout (no PII). */
  function view(id) {
    const c = getRow(id);
    if (!c) return null;
    const items = basketItems(c.basket_id).map((i) => ({ id: i.id, product: i.product, title: i.title, status: i.status, error: i.error,
      priceMinor: i.priceMinor, supplierRef: i.status === 'confirmed' ? i.supplierRef : null }));
    const trip = c.trip_id ? db.get('SELECT ref FROM trips WHERE id = ?', c.trip_id) : null;
    const result = c.result_json ? JSON.parse(c.result_json) : {};
    return {
      id: c.id, basketId: c.basket_id, status: c.status, onPartialFailure: c.on_partial_failure, currency: c.currency,
      amountMinor: c.amount_minor, amountAedMinor: c.amount_aed_minor, chargeId: c.charge_id, tripRef: trip?.ref ?? null,
      decisionDeadline: c.decision_deadline, error: c.error, items, refunds: result.refunds || [], createdAt: c.created_at, updatedAt: c.updated_at,
    };
  }

  function assertOwner(c, user) {
    if (!c) throw notFound('Checkout');
    if (c.user_id !== String(user.id) && !STAFF_ROLES.has(user.role)) throw forbidden();
  }

  /**
   * Start (or replay) a checkout.
   * @param {string} basketId
   * @param {{id:string, role:string}} user
   * @param {{idempotencyKey:string, travellers?:object[], paymentToken?:string, onPartialFailure?:'ask'|'release_all'|'keep_rest'}} input
   * @returns {Promise<{checkout:any, replayed:boolean, inProgress:boolean}>}
   */
  async function checkout(basketId, user, { idempotencyKey, travellers = [], paymentToken = null, onPartialFailure = 'ask' }) {
    if (!idempotencyKey || typeof idempotencyKey !== 'string' || idempotencyKey.length < 8 || idempotencyKey.length > 200) {
      throw new AppError(Codes.IDEMPOTENCY_KEY_REQUIRED, 'Idempotency-Key header (8-200 chars) is required', 400);
    }
    if (!POLICIES.has(onPartialFailure)) throw validation('onPartialFailure must be ask, release_all or keep_rest');
    if (!Array.isArray(travellers)) throw validation('travellers must be an array');
    const requestHash = createHash('sha256').update(JSON.stringify({ basketId, travellers, paymentToken, onPartialFailure })).digest('hex');

    // Replay?
    const existing = db.get('SELECT * FROM checkouts WHERE idempotency_key = ?', idempotencyKey);
    if (existing) return replay(existing, user, requestHash);

    const b = ctx.baskets.row(basketId);
    ctx.baskets.assertAccess(b, user);
    const held = basketItems(basketId).filter((i) => i.status === 'held');
    if (b.status === 'open' && held.length === 0) throw new AppError(Codes.BASKET_EMPTY, 'Basket has no held items', 400);
    if (!paymentToken || typeof paymentToken !== 'string') throw validation('paymentToken is required (tokenize the card first)');
    for (const it of held) {
      const p = ctx.products.get(it.product);
      if (p?.validateTravellers) p.validateTravellers(it, travellers); // throws VALIDATION (no PII in message)
    }

    const id = newId('chk');
    const t = now();
    try {
      ctx.tx(() => {
        db.run(`INSERT INTO checkouts (id, basket_id, user_id, idempotency_key, request_hash, status, on_partial_failure, currency, request_json, created_at, updated_at)
                VALUES (?, ?, ?, ?, ?, 'confirming', ?, ?, ?, ?, ?)`,
          id, basketId, b.user_id, idempotencyKey, requestHash, onPartialFailure, b.currency, sealRequest({ travellers, paymentToken }), t, t);
        const u = db.run(`UPDATE baskets SET status = 'checking_out', updated_at = ? WHERE id = ? AND status = 'open'`, t, basketId);
        if (u.changes !== 1) throw new AppError(Codes.BASKET_LOCKED, 'Basket is already being checked out', 409);
      });
    } catch (e) {
      const msg = String(e.message);
      if (/UNIQUE/i.test(msg) && /idempotency_key/i.test(msg)) {
        return replay(db.get('SELECT * FROM checkouts WHERE idempotency_key = ?', idempotencyKey), user, requestHash);
      }
      if (/UNIQUE/i.test(msg) || e.code === Codes.BASKET_LOCKED) {
        const live = db.get(`SELECT id FROM checkouts WHERE basket_id = ? AND status <> 'failed'`, basketId);
        throw new AppError(Codes.BASKET_LOCKED, 'Basket is already being checked out', 409, { checkoutId: live?.id });
      }
      throw e;
    }
    ctx.events.publish('ops', 'checkout', { checkoutId: id, basketId, status: 'confirming' });
    await run(id);
    return { checkout: view(id), replayed: false, inProgress: false };
  }

  function replay(row, user, requestHash) {
    assertOwner(row, user);
    if (row.request_hash !== requestHash) {
      throw new AppError(Codes.IDEMPOTENCY_MISMATCH, 'Idempotency-Key was already used with a different request', 409);
    }
    const v = view(row.id);
    return { checkout: v, replayed: true, inProgress: !TERMINAL.has(v.status) && v.status !== 'awaiting_decision' };
  }

  /** Drive a checkout forward from whatever state it is in. Safe to call repeatedly. */
  async function run(id) {
    if (active.has(id)) return;
    active.add(id);
    try {
      let c = getRow(id);
      if (c.status === 'confirming') await confirmPhase(c);
      c = getRow(id);
      if (c.status === 'charging') await chargePhase(c);
      c = getRow(id);
      if (c.status === 'finalizing') await finalizePhase(c);
    } catch (e) {
      ctx.logger.error('checkout run failed', { checkoutId: id, error: e.message, code: e.code });
      // Anything unexpected before money moved → roll back. After money moved, recovery resumes finalizing.
      const c = getRow(id);
      if (c && (c.status === 'confirming' || c.status === 'awaiting_decision')) await rollback(id, 'internal_error');
    } finally {
      active.delete(id);
    }
  }

  async function confirmWithRetry(plugin, item, travellers, checkoutId) {
    const retries = ctx.config.confirmRetries;
    for (let attempt = 0; ; attempt++) {
      try {
        return await plugin.confirmItem(ctx, { item, travellers, checkoutId });
      } catch (e) {
        if (e?.transient && attempt < retries) { await sleep(150 * 2 ** attempt); continue; }
        throw e;
      }
    }
  }

  async function confirmPhase(c) {
    const { travellers } = openRequest(c.request_json);
    const items = basketItems(c.basket_id).filter((i) => i.status === 'held');
    const lockUntil = now() + ctx.config.checkoutLockMs;

    const outcome = await Promise.all(items.map(async (item) => {
      const plugin = ctx.products.get(item.product);
      try {
        if (!plugin) throw new AppError(Codes.PRODUCT_UNKNOWN, `Product ${item.product} unavailable`, 503);
        if (item.holdExpiresAt < now()) throw new AppError(Codes.HOLD_EXPIRED, 'Hold expired before checkout', 409);
        await plugin.extendHold(ctx, { item, expiresAt: lockUntil });
        db.run('UPDATE basket_items SET hold_expires_at = ?, updated_at = ? WHERE id = ?', lockUntil, now(), item.id);
        const conf = await confirmWithRetry(plugin, item, travellers, c.id);
        if (!conf || !conf.supplierRef) throw new Error('confirmItem returned no supplierRef');
        const u = db.run(`UPDATE basket_items SET status = 'confirmed', supplier_ref = ?, confirm_json = ?, updated_at = ? WHERE id = ? AND status = 'held'`,
          conf.supplierRef, JSON.stringify(conf), now(), item.id);
        if (u.changes !== 1) throw new Error('item state changed during confirm');
        return { item, ok: true };
      } catch (e) {
        db.run(`UPDATE basket_items SET error = ?, updated_at = ? WHERE id = ?`, String(e.code || 'CONFIRM_FAILED'), now(), item.id);
        ctx.logger.warn('item confirm failed', { checkoutId: c.id, itemId: item.id, product: item.product, code: e.code, error: e.message });
        return { item, ok: false, error: e };
      }
    }));

    const failed = outcome.filter((o) => !o.ok);
    const confirmed = outcome.filter((o) => o.ok);
    if (failed.length === 0) {
      setStatus(c.id, 'confirming', 'charging');
      return;
    }
    // Failed items' holds are useless now — release them in every policy.
    for (const f of failed) await ctx.baskets.releaseItem(getItem(f.item.id), `confirm_failed:${f.error?.code || 'ERROR'}`, 'failed');

    if (confirmed.length === 0 || c.on_partial_failure === 'release_all') {
      await rollback(c.id, confirmed.length === 0 ? 'all_items_failed' : 'item_failed_release_all');
      return;
    }
    if (c.on_partial_failure === 'keep_rest') {
      setStatus(c.id, 'confirming', 'charging');
      return;
    }
    // ask
    if (setStatus(c.id, 'confirming', 'awaiting_decision', { decision_deadline: lockUntil })) {
      ctx.events.notify(c.user_id, { kind: 'checkout.decision', severity: 'warning', title: 'One part of your trip could not be confirmed',
        body: `${failed.map((f) => f.item.title).join(', ')} could not be confirmed. Keep the rest or cancel everything — nothing has been charged.`,
        data: { checkoutId: c.id, basketId: c.basket_id, failedItemIds: failed.map((f) => f.item.id) } });
      ctx.events.pushToUser(c.user_id, 'booking', { checkoutId: c.id, status: 'awaiting_decision' });
    }
  }

  const getItem = (id) => itemFromRow(db.get('SELECT * FROM basket_items WHERE id = ?', id));

  /**
   * Traveller decision after a partial failure.
   * @param {string} id @param {any} user @param {boolean} keep
   */
  async function decide(id, user, keep) {
    const c = getRow(id);
    assertOwner(c, user);
    if (c.status !== 'awaiting_decision') {
      if (TERMINAL.has(c.status) || c.status === 'charging' || c.status === 'finalizing') return view(id); // idempotent
      throw new AppError(Codes.CONFLICT, 'Checkout is not waiting for a decision', 409);
    }
    if (keep) {
      if (setStatus(id, 'awaiting_decision', 'charging')) await run(id);
    } else {
      await rollback(id, 'traveller_cancelled');
    }
    return view(id);
  }

  /** Split the charged amount over items (discount allocated proportionally). */
  function perItemAmounts(items, totals) {
    const gross = items.map((i) => i.priceMinor + i.feeMinor + i.vatMinor);
    const aedDisc = ctx.money.allocate(totals.aed.discountMinor, gross);
    const aed = items.map((_, k) => gross[k] - aedDisc[k]);
    const disp = ctx.money.allocate(totals.display.totalMinor, aed);
    return Object.fromEntries(items.map((i, k) => [i.id, { aedMinor: aed[k], minor: disp[k] }]));
  }

  async function chargePhase(c) {
    const b = ctx.baskets.row(c.basket_id);
    const items = basketItems(c.basket_id).filter((i) => i.status === 'confirmed');
    if (items.length === 0) { await rollback(c.id, 'nothing_confirmed'); return; }
    const { discountMinor } = await ctx.baskets.discountFor(b, items);
    const totals = ctx.money.totals(items, { currency: c.currency, discountMinor });
    const perItem = perItemAmounts(items, totals);
    db.run('UPDATE checkouts SET amount_aed_minor = ?, amount_minor = ?, result_json = ?, updated_at = ? WHERE id = ?',
      totals.aed.totalMinor, totals.display.totalMinor, JSON.stringify({ perItem, refunds: [] }), now(), c.id);

    const { paymentToken } = openRequest(c.request_json);
    const key = `chk:${c.id}`;
    let charge = null;
    if (totals.display.totalMinor === 0) {
      charge = { chargeId: null, status: 'succeeded' };
    } else {
      try {
        charge = await ctx.payments.charge({ idempotencyKey: key, userId: c.user_id, checkoutId: c.id, currency: c.currency,
          amountMinor: totals.display.totalMinor, amountAedMinor: totals.aed.totalMinor, lines: totals.lines, paymentToken });
      } catch (e) {
        ctx.logger.warn('payment call failed', { checkoutId: c.id, code: e.code, error: e.message });
        // Ambiguous (e.g. dropped connection): ask the provider what happened under our key.
        try { charge = await ctx.payments.getCharge(key); } catch { charge = null; }
        if (!charge) charge = { status: 'failed', failureReason: e.code || 'PAYMENT_ERROR' };
      }
    }
    if (charge.status === 'succeeded') {
      setStatus(c.id, 'charging', 'finalizing', { charge_id: charge.chargeId ?? null });
      ctx.events.publish('ops', 'checkout', { checkoutId: c.id, status: 'charged', amountAedMinor: totals.aed.totalMinor });
    } else {
      await rollback(c.id, `payment_failed:${charge.failureReason || 'declined'}`);
    }
  }

  async function refundItem(c, item, amount, reason) {
    const key = `rfd:${item.id}`;
    const res = await ctx.payments.refund({ idempotencyKey: key, chargeId: c.charge_id, amountMinor: amount.minor, amountAedMinor: amount.aedMinor,
      reason, lines: [{ kind: 'item', ref: item.id, description: item.title, amountMinor: amount.minor, amountAedMinor: amount.aedMinor }] });
    return { itemId: item.id, refundId: res?.refundId ?? null, status: res?.status ?? 'unknown', amountMinor: amount.minor, amountAedMinor: amount.aedMinor };
  }

  async function finalizePhase(c) {
    const b = ctx.baskets.row(c.basket_id);
    const result = JSON.parse(c.result_json || '{}');
    const perItem = result.perItem || {};
    const refunds = result.refunds || [];
    const { travellers, paymentToken } = openRequest(c.request_json);
    const items = basketItems(c.basket_id).filter((i) => i.status === 'confirmed');

    const tripId = c.trip_id || ctx.trips.ensureTrip({ userId: c.user_id, existingTripId: b.trip_id, currency: c.currency, checkoutId: c.id });
    if (!c.trip_id) db.run('UPDATE checkouts SET trip_id = ?, updated_at = ? WHERE id = ?', tripId, now(), c.id);
    ctx.trips.saveTravellers(tripId, travellers);

    let okCount = 0;
    for (const item of items) {
      const done = db.get('SELECT id FROM trip_items WHERE basket_item_id = ?', item.id);
      if (done) { okCount++; await scheduleBalance(c, item, done.id, paymentToken, tripId); continue; } // resumed
      if (refunds.some((r) => r.itemId === item.id)) continue;
      const plugin = ctx.products.get(item.product);
      const amount = perItem[item.id] || { aedMinor: 0, minor: 0 };
      try {
        let docs = item.confirm?.documents || [];
        if (plugin?.finalizeItem) {
          const fin = await plugin.finalizeItem(ctx, { item, tripId, travellers });
          if (fin?.documents) docs = fin.documents;
        }
        const tripItemId = ctx.trips.addItemFromBasket(tripId, item, { chargeId: c.charge_id, paidAedMinor: amount.aedMinor, documents: docs, data: item.confirm?.data });
        okCount++;
        await scheduleBalance(c, item, tripItemId, paymentToken, tripId);
      } catch (e) {
        // Payment succeeded but this booking failed afterwards → cancel with supplier + automatic refund.
        ctx.logger.error('post-charge item failure, refunding', { checkoutId: c.id, itemId: item.id, code: e.code, error: e.message });
        try { await plugin?.cancelItem(ctx, { item, reason: 'post_charge_failure' }); } catch (ce) { ctx.logger.error('cancel after failure failed', { itemId: item.id, error: ce.message }); }
        db.run(`UPDATE basket_items SET status = 'cancelled', error = ?, updated_at = ? WHERE id = ?`, String(e.code || 'BOOKING_FAILED'), now(), item.id);
        const r = amount.minor > 0 ? await refundItem(c, item, amount, 'booking_failed_after_payment') : { itemId: item.id, status: 'not_needed', amountMinor: 0, amountAedMinor: 0 };
        refunds.push(r);
        db.run('UPDATE checkouts SET result_json = ?, updated_at = ? WHERE id = ?', JSON.stringify({ perItem, refunds }), now(), c.id);
        ctx.events.notify(c.user_id, { kind: 'booking.refunded', severity: 'warning', title: `${item.title} could not be booked`,
          body: `We refunded ${ctx.money.format(r.amountMinor, c.currency)} automatically.`, data: { checkoutId: c.id, itemId: item.id } });
      }
    }
    ctx.trips.linkFromBasket(tripId, c.basket_id);
    ctx.trips.recomputeTotal(tripId);
    ctx.tx(() => {
      setStatus(c.id, 'finalizing', 'completed', { result_json: JSON.stringify({ perItem, refunds }), request_json: null });
      db.run(`UPDATE baskets SET status = 'completed', updated_at = ? WHERE id = ?`, now(), c.basket_id);
      if (okCount === 0) db.run(`UPDATE trips SET status = 'cancelled', updated_at = ? WHERE id = ?`, now(), tripId);
    });
    const trip = db.get('SELECT ref FROM trips WHERE id = ?', tripId);
    if (okCount > 0) {
      ctx.events.notify(c.user_id, { kind: 'booking.confirmed', severity: 'success', title: `Trip ${trip.ref} is confirmed`,
        body: `Paid ${ctx.money.format(getRow(c.id).amount_minor ?? 0, c.currency)}. Your e-tickets and vouchers are in My Trips.`, data: { tripRef: trip.ref, checkoutId: c.id } });
    }
    ctx.events.pushToUser(c.user_id, 'booking', { checkoutId: c.id, status: 'completed', tripRef: trip.ref });
    ctx.events.publish('ops', 'booking', { checkoutId: c.id, tripRef: trip.ref, products: items.map((i) => i.product), amountAedMinor: getRow(c.id).amount_aed_minor });
  }

  /**
   * Deposit products (cruises): schedule the balance with payments. Idempotent ('fin:<tripItemId>').
   * A scheduling failure never un-books the paid deposit: it goes to the help queue instead.
   */
  async function scheduleBalance(c, item, tripItemId, paymentToken, tripId) {
    const meta = { ...(item.meta || {}), ...(item.confirm?.data || {}) };
    if (!(meta.balanceMinor > 0) || typeof ctx.payments.scheduleFinalPayment !== 'function') return;
    try {
      await ctx.payments.scheduleFinalPayment({ idempotencyKey: `fin:${tripItemId}`, tripItemId, userId: c.user_id, amountAedMinor: meta.balanceMinor,
        dueAt: meta.finalDueAt, paymentToken, currency: c.currency });
    } catch (e) {
      ctx.logger.error('scheduleFinalPayment failed', { checkoutId: c.id, tripItemId, code: e.code, error: e.message });
      ctx.trips.openHelp({ tripId, tripItemId, userId: c.user_id, reason: 'Final payment could not be scheduled', source: 'system' });
    }
  }

  /**
   * Undo everything for a checkout that has NOT been charged: release held items, cancel supplier-confirmed items.
   * Never touches money. Conditional transitions make it safe to call twice.
   */
  async function rollback(id, reason) {
    const c = getRow(id);
    if (!c || TERMINAL.has(c.status) || c.status === 'finalizing') return;
    for (const item of basketItems(c.basket_id)) {
      if (item.status === 'held') {
        await ctx.baskets.releaseItem(item, reason, 'released');
      } else if (item.status === 'confirmed') {
        const u = db.run(`UPDATE basket_items SET status = 'cancelled', error = COALESCE(error, ?), updated_at = ? WHERE id = ? AND status = 'confirmed'`, reason, now(), item.id);
        if (u.changes === 1) {
          try { await ctx.products.get(item.product)?.cancelItem(ctx, { item, reason: `checkout_rollback:${reason}` }); } catch (e) {
            ctx.logger.error('supplier cancel during rollback failed', { checkoutId: id, itemId: item.id, error: e.message });
            ctx.jobs.enqueue('core.cancelItem', { basketItemId: item.id, reason }, { dedupeKey: `cancel:${item.id}`, maxAttempts: 8 });
          }
        }
      }
    }
    ctx.tx(() => {
      if (setStatus(id, ['confirming', 'awaiting_decision', 'charging'], 'failed', { error: reason.slice(0, 200), request_json: null })) {
        db.run(`UPDATE baskets SET status = 'failed', updated_at = ? WHERE id = ?`, now(), c.basket_id);
      }
    });
    ctx.events.notify(c.user_id, { kind: 'checkout.failed', severity: 'danger', title: 'Booking not completed',
      body: 'Nothing was charged and all held items were released.', data: { checkoutId: id, basketId: c.basket_id, reason: reason.split(':')[0] } });
    ctx.events.pushToUser(c.user_id, 'booking', { checkoutId: id, status: 'failed' });
    ctx.events.publish('ops', 'checkout', { checkoutId: id, status: 'failed', reason: reason.split(':')[0] });
  }

  /** Resume or roll back checkouts interrupted by a crash or abandoned at the decision step. */
  async function recover() {
    const t = now();
    const stale = db.all(`SELECT * FROM checkouts WHERE status IN ('confirming','awaiting_decision','charging','finalizing')`);
    for (const c of stale) {
      if (active.has(c.id)) continue;
      if (c.status === 'awaiting_decision' && c.decision_deadline && c.decision_deadline < t) {
        await rollback(c.id, 'decision_timeout');
      } else if (c.status === 'confirming' && c.updated_at < t - ctx.config.checkoutLockMs) {
        await rollback(c.id, 'interrupted');
      } else if (c.status === 'charging' && c.updated_at < t - 30_000) {
        let charge = null;
        try { charge = await ctx.payments.getCharge(`chk:${c.id}`); } catch { charge = null; }
        if (charge?.status === 'succeeded') {
          setStatus(c.id, 'charging', 'finalizing', { charge_id: charge.chargeId });
          await run(c.id);
        } else {
          await rollback(c.id, 'interrupted_before_charge');
        }
      } else if (c.status === 'finalizing' && c.updated_at < t - 30_000) {
        await run(c.id);
      }
    }
  }

  function get(id, user) {
    const c = getRow(id);
    assertOwner(c, user);
    return view(id);
  }

  return { checkout, decide, get, view, recover, rollback, run };
}
