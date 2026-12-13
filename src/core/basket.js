// OWNED BY AGENT 1 — trip basket: holds via product plugins, 15-min expiry, totals with fee + VAT.
import { AppError, Codes, notFound, forbidden, validation } from './errors.js';
import { newId } from './ids.js';
import { STAFF_ROLES } from './events.js';

const ACTIVE_ITEM = "status = 'held'";

/** Map a basket_items row to the API/plugin shape. */
export function itemFromRow(r) {
  if (!r) return null;
  return {
    id: r.id, basketId: r.basket_id, product: r.product, status: r.status, holdRef: r.hold_ref, supplier: r.supplier,
    priceMinor: r.price_minor, feeMinor: r.fee_minor, vatMinor: r.vat_minor, title: r.title,
    summary: JSON.parse(r.summary_json || '{}'), params: JSON.parse(r.params_json || '{}'), meta: JSON.parse(r.meta_json || '{}'),
    startAt: r.start_at, endAt: r.end_at, holdExpiresAt: r.hold_expires_at, linkedToItemId: r.linked_to_item_id,
    clientRequestId: r.client_request_id, supplierRef: r.supplier_ref, confirm: r.confirm_json ? JSON.parse(r.confirm_json) : null,
    error: r.error, markupMinor: r.markup_minor ?? 0, createdAt: r.created_at,
  };
}

/** @param {any} ctx shared context @returns {import('./contracts.js').Baskets} */
export function createBaskets(ctx) {
  const { db } = ctx;
  const now = () => ctx.now();

  function row(id) { return db.get('SELECT * FROM baskets WHERE id = ?', id); }
  function items(basketId, { activeOnly = false } = {}) {
    return db.all(`SELECT * FROM basket_items WHERE basket_id = ? ${activeOnly ? `AND ${ACTIVE_ITEM}` : ''} ORDER BY created_at`, basketId).map(itemFromRow);
  }

  function assertAccess(b, user) {
    if (!b) throw notFound('Basket');
    if (!user) throw new AppError(Codes.UNAUTHENTICATED, 'Login required', 401);
    if (b.user_id !== String(user.id) && !STAFF_ROLES.has(user.role)) throw forbidden();
    return b;
  }

  function getPlugin(name) {
    const p = ctx.products.get(name);
    if (!p) throw new AppError(Codes.PRODUCT_UNKNOWN, `Unknown product ${name}`, 400);
    return p;
  }

  function refreshExpiry(basketId) {
    const r = db.get(`SELECT MIN(hold_expires_at) AS e FROM basket_items WHERE basket_id = ? AND ${ACTIVE_ITEM}`, basketId);
    db.run('UPDATE baskets SET expires_at = ?, updated_at = ? WHERE id = ?', r?.e ?? null, now(), basketId);
  }

  /**
   * Create a basket. Staff (consultant/admin) may create one on a traveller's behalf with `forUserId`.
   * @param {{id:string, role:string}} user
   * @param {{currency?:string, tripRef?:string, forUserId?:string}} [opts]
   */
  function create(user, { currency = 'AED', tripRef, forUserId } = {}) {
    ctx.money.assertCurrency(currency);
    let userId = String(user.id);
    if (forUserId) {
      if (!STAFF_ROLES.has(user.role)) throw forbidden();
      userId = String(forUserId);
    }
    let tripId = null;
    if (tripRef) {
      const t = db.get('SELECT id, user_id FROM trips WHERE ref = ?', tripRef);
      if (!t || (t.user_id !== userId)) throw notFound('Trip');
      tripId = t.id;
    }
    const id = newId('bsk');
    const t = now();
    db.run(`INSERT INTO baskets (id, user_id, status, currency, trip_id, created_at, updated_at) VALUES (?, ?, 'open', ?, ?, ?, ?)`,
      id, userId, currency, tripId, t, t);
    return id;
  }

  function current(user) {
    const b = db.get(`SELECT id FROM baskets WHERE user_id = ? AND status = 'open' ORDER BY created_at DESC LIMIT 1`, String(user.id));
    return b?.id || null;
  }

  /**
   * Add an item: product holds inventory atomically, core records the hold.
   * @param {string} basketId @param {any} user
   * @param {{product:string, params:object, linkedToItemId?:string, clientRequestId?:string}} input
   */
  async function addItem(basketId, user, { product, params = {}, linkedToItemId = null, clientRequestId = null }) {
    const b = assertAccess(row(basketId), user);
    if (b.status !== 'open') throw new AppError(Codes.BASKET_LOCKED, 'Basket is not open', 409);
    if (!product || typeof product !== 'string') throw validation('product is required');
    if (clientRequestId != null) {
      clientRequestId = String(clientRequestId).slice(0, 100);
      const existing = db.get('SELECT * FROM basket_items WHERE basket_id = ? AND client_request_id = ?', basketId, clientRequestId);
      if (existing) return itemFromRow(existing); // double-tap "add" → same item
    }
    const plugin = getPlugin(product);
    let linkedItem = null;
    if (linkedToItemId) {
      linkedItem = itemFromRow(db.get('SELECT * FROM basket_items WHERE id = ? AND basket_id = ?', linkedToItemId, basketId));
      if (!linkedItem) throw validation('linkedToItemId is not in this basket');
    }
    const expiresAt = now() + ctx.config.holdMinutes * 60_000;
    // Transient supplier failures (the simulated 5%) are retried; the plugin rolls back its local hold on each failure.
    let hold;
    for (let attempt = 0; ; attempt++) {
      try { hold = await plugin.holdItem(ctx, { basketId, userId: b.user_id, params, expiresAt, linkedItem }); break; } catch (e) {
        if (e?.transient && attempt < ctx.config.confirmRetries) { await new Promise((r) => setTimeout(r, 100 * 2 ** attempt)); continue; }
        throw e;
      }
    }
    if (!hold || !hold.holdRef || !Number.isInteger(hold.priceMinor) || hold.priceMinor < 0) {
      throw new Error(`Product ${product} returned an invalid hold`);
    }
    const id = newId('bit');
    const fee = ctx.money.feeFor(product, hold.priceMinor);
    const vat = ctx.money.vatOn(fee);
    const markupMinor = Math.max(0, Math.round(Number(hold.markupMinor ?? hold.meta?.markupMinor ?? 0)) || 0);
    const t = now();
    const holdItemShape = { id, basketId, product, holdRef: hold.holdRef, supplier: hold.supplier, params, meta: hold.meta || {} };
    try {
      ctx.tx(() => {
        const open = db.get(`SELECT status FROM baskets WHERE id = ?`, basketId);
        if (!open || open.status !== 'open') throw new AppError(Codes.BASKET_LOCKED, 'Basket is not open', 409);
        db.run(`INSERT INTO basket_items (id, basket_id, product, status, hold_ref, supplier, price_minor, fee_minor, vat_minor, title,
                  summary_json, params_json, meta_json, start_at, end_at, hold_expires_at, linked_to_item_id, client_request_id, markup_minor, created_at, updated_at)
                VALUES (?, ?, ?, 'held', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          id, basketId, product, hold.holdRef, hold.supplier ?? null, hold.priceMinor, fee, vat, String(hold.title || product),
          JSON.stringify(hold.summary || {}), JSON.stringify(params), JSON.stringify(hold.meta || {}), hold.startAt ?? null, hold.endAt ?? null,
          expiresAt, linkedToItemId, clientRequestId, markupMinor, t, t);
        refreshExpiry(basketId);
      });
    } catch (e) {
      // Could not record it (basket locked, duplicate clientRequestId race) → give the stock back.
      await safeRelease(plugin, holdItemShape, 'add_failed');
      if (clientRequestId && /UNIQUE/i.test(String(e.message))) {
        return itemFromRow(db.get('SELECT * FROM basket_items WHERE basket_id = ? AND client_request_id = ?', basketId, clientRequestId));
      }
      throw e;
    }
    ctx.events.pushToUser(b.user_id, 'basket', { basketId, change: 'item_added', itemId: id });
    return itemFromRow(db.get('SELECT * FROM basket_items WHERE id = ?', id));
  }

  async function safeRelease(plugin, item, reason) {
    try { await plugin.releaseHold(ctx, { item, reason }); } catch (e) {
      ctx.logger.error('releaseHold failed', { product: plugin.name, itemId: item.id, holdRef: item.holdRef, error: e.message });
    }
  }

  /**
   * Release one held item (status transition is conditional so it happens once).
   * @returns {Promise<boolean>} true if this call released it
   */
  async function releaseItem(item, reason, toStatus = 'released') {
    const u = db.run(`UPDATE basket_items SET status = ?, error = COALESCE(error, ?), updated_at = ? WHERE id = ? AND status = 'held'`,
      toStatus, reason, now(), item.id);
    if (u.changes !== 1) return false;
    const plugin = ctx.products.get(item.product);
    if (plugin) await safeRelease(plugin, item, reason);
    refreshExpiry(item.basketId);
    return true;
  }

  async function removeItem(basketId, user, itemId) {
    const b = assertAccess(row(basketId), user);
    if (b.status !== 'open') throw new AppError(Codes.BASKET_LOCKED, 'Basket is not open', 409);
    const it = itemFromRow(db.get('SELECT * FROM basket_items WHERE id = ? AND basket_id = ?', itemId, basketId));
    if (!it) throw notFound('Basket item');
    await releaseItem(it, 'removed_by_user');
    // Items linked to the removed one stay; the client may remove them too.
    ctx.events.pushToUser(b.user_id, 'basket', { basketId, change: 'item_removed', itemId });
    return true;
  }

  function setCurrency(basketId, user, currency) {
    const b = assertAccess(row(basketId), user);
    ctx.money.assertCurrency(currency);
    if (b.status !== 'open') throw new AppError(Codes.BASKET_LOCKED, 'Basket is not open', 409);
    db.run('UPDATE baskets SET currency = ?, updated_at = ? WHERE id = ?', currency, now(), basketId);
  }

  async function setPromo(basketId, user, code) {
    const b = assertAccess(row(basketId), user);
    if (b.status !== 'open') throw new AppError(Codes.BASKET_LOCKED, 'Basket is not open', 409);
    if (code) {
      const its = items(basketId, { activeOnly: true });
      const res = await ctx.pricing.promo({ code, basket: { id: basketId, userId: b.user_id, items: its }, totals: ctx.money.totals(its) });
      if (!res) throw validation('Promo code is not valid');
    }
    db.run('UPDATE baskets SET promo_code = ?, updated_at = ? WHERE id = ?', code || null, now(), basketId);
  }

  /** Discount (AED minor) for a basket and a set of items, via ops pricing hook. */
  async function discountFor(b, its) {
    if (!b.promo_code || its.length === 0) return { discountMinor: 0, label: null };
    try {
      const res = await ctx.pricing.promo({ code: b.promo_code, basket: { id: b.id, userId: b.user_id, items: its }, totals: ctx.money.totals(its) });
      return res ? { discountMinor: Math.max(0, res.discountMinor | 0), label: res.label || b.promo_code } : { discountMinor: 0, label: null };
    } catch (e) {
      ctx.logger.warn('promo evaluation failed', { basketId: b.id, error: e.message });
      return { discountMinor: 0, label: null };
    }
  }

  /** Full basket view: items, totals (AED + display currency), countdown. */
  async function view(basketId, user) {
    const b = assertAccess(row(basketId), user);
    const all = items(basketId);
    const active = all.filter((i) => i.status === 'held' || i.status === 'confirmed');
    const { discountMinor, label } = await discountFor(b, active);
    const totals = ctx.money.totals(active, { currency: b.currency, discountMinor });
    const checkout = db.get(`SELECT id, status FROM checkouts WHERE basket_id = ? ORDER BY created_at DESC LIMIT 1`, basketId);
    return {
      id: b.id, userId: b.user_id, status: b.status, currency: b.currency, promoCode: b.promo_code, promoLabel: label,
      tripId: b.trip_id, expiresAt: b.expires_at, serverTime: now(), items: all, totals,
      checkout: checkout ? { id: checkout.id, status: checkout.status } : null,
    };
  }

  /** Expire held items whose hold ran out (baskets still open). Runs every HOLD_SWEEP_MS. */
  async function sweep() {
    const due = db.all(
      `SELECT bi.* FROM basket_items bi JOIN baskets b ON b.id = bi.basket_id
       WHERE bi.status = 'held' AND bi.hold_expires_at < ? AND b.status = 'open' LIMIT 500`, now()).map(itemFromRow);
    const touched = new Map();
    for (const it of due) {
      if (await releaseItem(it, 'hold_expired', 'expired')) touched.set(it.basketId, true);
    }
    for (const basketId of touched.keys()) {
      const b = row(basketId);
      const left = db.get(`SELECT COUNT(*) AS n FROM basket_items WHERE basket_id = ? AND status = 'held'`, basketId).n;
      if (left === 0) db.run(`UPDATE baskets SET status = 'expired', updated_at = ? WHERE id = ? AND status = 'open'`, now(), basketId);
      ctx.events.pushToUser(b.user_id, 'basket', { basketId, change: 'holds_expired' });
      ctx.events.notify(b.user_id, { kind: 'basket.expired', severity: 'warning', title: 'Your held items expired',
        body: 'The 15-minute hold ran out, so we released the items. Search again to rebook.', data: { basketId } });
    }
    return due.length;
  }

  return { create, current, addItem, removeItem, releaseItem, setCurrency, setPromo, view, sweep, items, row, assertAccess, discountFor, getPlugin };
}
