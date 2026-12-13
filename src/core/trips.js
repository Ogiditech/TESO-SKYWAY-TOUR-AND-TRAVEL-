// OWNED BY AGENT 1 — trips / itineraries: one trip links every booked item (flight → hotel/car/cruise),
// documents, traveller PII (encrypted), cancellations, one-tap refund offers, help requests, linked date shifts.
import { AppError, Codes, notFound, forbidden } from './errors.js';
import { newId, bookingRef } from './ids.js';
import { STAFF_ROLES } from './events.js';

/** trip_items row → API/plugin shape. */
export function tripItemFromRow(r) {
  if (!r) return null;
  return {
    id: r.id, tripId: r.trip_id, basketItemId: r.basket_item_id, product: r.product, status: r.status, supplier: r.supplier,
    supplierRef: r.supplier_ref, holdRef: r.hold_ref, title: r.title, startAt: r.start_at, endAt: r.end_at,
    priceMinor: r.price_minor, feeMinor: r.fee_minor, vatMinor: r.vat_minor, paidAedMinor: r.paid_aed_minor, chargeId: r.charge_id,
    params: JSON.parse(r.params_json || '{}'), data: JSON.parse(r.data_json || '{}'), documents: JSON.parse(r.documents_json || '[]'),
    history: JSON.parse(r.history_json || '[]'), markupMinor: r.markup_minor ?? 0, createdAt: r.created_at, updatedAt: r.updated_at,
  };
}

const SENSITIVE_TRAVELLER_KEYS = new Set(['passportNumber', 'licenceNumber', 'licenseNumber']);

/** @param {any} ctx @returns {import('./contracts.js').Trips} */
export function createTrips(ctx) {
  const { db } = ctx;
  const now = () => ctx.now();
  const enc = (s) => (s == null || s === '' ? null : ctx.security.encrypt(String(s)));
  const dec = (s) => (s ? ctx.security.decrypt(s) : null);

  function tripRow(ref) { return db.get('SELECT * FROM trips WHERE ref = ?', ref); }
  function item(id) { return tripItemFromRow(db.get('SELECT * FROM trip_items WHERE id = ?', id)); }
  function itemsOf(tripId) { return db.all('SELECT * FROM trip_items WHERE trip_id = ? ORDER BY COALESCE(start_at, created_at)', tripId).map(tripItemFromRow); }

  function assertTripAccess(t, user) {
    if (!t) throw notFound('Trip');
    if (!user) throw new AppError(Codes.UNAUTHENTICATED, 'Login required', 401);
    if (t.user_id !== String(user.id) && !STAFF_ROLES.has(user.role)) throw forbidden();
    return t;
  }

  /** Create a new trip (unique ref) or reuse an existing one ("add to trip"). Returns trip id. */
  function ensureTrip({ userId, existingTripId = null, currency = 'AED' }) {
    if (existingTripId) return existingTripId;
    for (let i = 0; i < 10; i++) {
      const id = newId('trp');
      try {
        db.run(`INSERT INTO trips (id, ref, user_id, status, currency, created_at, updated_at) VALUES (?, ?, ?, 'confirmed', ?, ?, ?)`,
          id, bookingRef(), String(userId), currency, now(), now());
        return id;
      } catch (e) { if (!/UNIQUE/i.test(e.message)) throw e; }
    }
    throw new Error('Could not allocate trip reference');
  }

  /** Store traveller details once per trip; passport and licence numbers encrypted. */
  function saveTravellers(tripId, travellers = []) {
    if (!travellers.length) return;
    if (db.get('SELECT id FROM trip_travellers WHERE trip_id = ? LIMIT 1', tripId)) return; // idempotent
    ctx.tx(() => {
      travellers.forEach((tv, idx) => {
        const extra = {};
        for (const [k, v] of Object.entries(tv || {})) {
          if (!['type', 'firstName', 'lastName', 'dob', 'nationality', 'passportExpiry', ...SENSITIVE_TRAVELLER_KEYS].includes(k)) extra[k] = v;
        }
        db.run(`INSERT INTO trip_travellers (id, trip_id, idx, type, first_name, last_name, dob, nationality, passport_enc, passport_expiry, licence_enc, extra_json, created_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          newId('trv'), tripId, idx, tv.type || 'adult', tv.firstName ?? null, tv.lastName ?? null, tv.dob ?? null, tv.nationality ?? null,
          enc(tv.passportNumber), tv.passportExpiry ?? null, enc(tv.licenceNumber ?? tv.licenseNumber),
          Object.keys(extra).length ? enc(JSON.stringify(extra)) : null, now());
      });
    });
  }

  function addItemFromBasket(tripId, bi, { chargeId, paidAedMinor, documents = [], data = {} }) {
    const id = newId('tit');
    db.run(`INSERT INTO trip_items (id, trip_id, basket_item_id, product, status, supplier, supplier_ref, hold_ref, title, start_at, end_at,
              price_minor, fee_minor, vat_minor, paid_aed_minor, charge_id, params_json, data_json, documents_json, history_json, markup_minor, created_at, updated_at)
            VALUES (?, ?, ?, ?, 'confirmed', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      id, tripId, bi.id, bi.product, bi.supplier ?? null, bi.supplierRef, bi.holdRef, bi.title, bi.startAt ?? null, bi.endAt ?? null,
      bi.priceMinor, bi.feeMinor, bi.vatMinor, paidAedMinor, chargeId ?? null, JSON.stringify(bi.params || {}),
      JSON.stringify({ ...(bi.meta || {}), ...(data || {}), summary: bi.summary }), JSON.stringify(documents || []),
      JSON.stringify([{ at: now(), event: 'confirmed', supplierRef: bi.supplierRef }]), bi.markupMinor ?? 0, now(), now());
    return id;
  }

  /** Convert basket links (linked_to_item_id) into trip_item_links. */
  function linkFromBasket(tripId, basketId) {
    const rows = db.all(`SELECT bi.id AS bid, bi.linked_to_item_id AS lid FROM basket_items bi WHERE bi.basket_id = ? AND bi.linked_to_item_id IS NOT NULL`, basketId);
    for (const r of rows) {
      const to = db.get('SELECT id FROM trip_items WHERE basket_item_id = ?', r.bid);
      const from = db.get('SELECT id FROM trip_items WHERE basket_item_id = ?', r.lid);
      if (to && from) db.run('INSERT OR IGNORE INTO trip_item_links (from_item_id, to_item_id, kind) VALUES (?, ?, ?)', from.id, to.id, 'follows');
    }
  }

  /** Link two trip items explicitly (e.g. a product attaching a car to a flight after booking). */
  function link(fromItemId, toItemId, kind = 'follows') {
    db.run('INSERT OR IGNORE INTO trip_item_links (from_item_id, to_item_id, kind) VALUES (?, ?, ?)', fromItemId, toItemId, kind);
  }

  function recomputeTotal(tripId) {
    const r = db.get(`SELECT COALESCE(SUM(paid_aed_minor),0) AS s FROM trip_items WHERE trip_id = ? AND status NOT IN ('refunded','cancelled')`, tripId);
    db.run('UPDATE trips SET total_aed_minor = ?, updated_at = ? WHERE id = ?', r.s, now(), tripId);
  }

  /**
   * Update a trip item (used by products and the disruption pipeline). Appends a history entry.
   * @param {string} tripItemId
   * @param {{status?:string, supplierRef?:string, title?:string, startAt?:number, endAt?:number, data?:object, documents?:any[]}} patch
   * @param {object} [historyEntry]
   */
  function updateItem(tripItemId, patch, historyEntry) {
    return ctx.tx(() => {
      const cur = item(tripItemId);
      if (!cur) throw notFound('Trip item');
      const next = {
        status: patch.status ?? cur.status, supplier_ref: patch.supplierRef ?? cur.supplierRef, title: patch.title ?? cur.title,
        start_at: patch.startAt ?? cur.startAt, end_at: patch.endAt ?? cur.endAt,
        data_json: JSON.stringify(patch.data ? { ...cur.data, ...patch.data } : cur.data),
        documents_json: JSON.stringify(patch.documents ?? cur.documents),
        history_json: JSON.stringify([...cur.history, { at: now(), ...(historyEntry || { event: 'updated' }) }]),
      };
      db.run(`UPDATE trip_items SET status = ?, supplier_ref = ?, title = ?, start_at = ?, end_at = ?, data_json = ?, documents_json = ?, history_json = ?, updated_at = ? WHERE id = ?`,
        next.status, next.supplier_ref, next.title, next.start_at, next.end_at, next.data_json, next.documents_json, next.history_json, now(), tripItemId);
      return item(tripItemId);
    });
  }

  function userOfItem(tripItemId) {
    return db.get('SELECT t.user_id AS u, t.ref AS ref, t.currency AS currency FROM trip_items i JOIN trips t ON t.id = i.trip_id WHERE i.id = ?', tripItemId);
  }

  /**
   * Shift every item linked (transitively, links followed in BOTH directions) to `tripItemId` by deltaMs using the
   * target product's shiftDates(). A returned supplierRef replaces the old one. Items that cannot be shifted go to the
   * help queue. Returns per-item results.
   */
  async function shiftLinked(tripItemId, delta, reason = 'linked_change') {
    // delta: number (whole item moves) or { startDeltaMs, endDeltaMs } (e.g. only the return leg moved).
    const startDeltaMs = typeof delta === 'number' ? delta : Number(delta?.startDeltaMs || 0);
    const endDeltaMs = typeof delta === 'number' ? delta : Number(delta?.endDeltaMs ?? startDeltaMs);
    const deltaMs = startDeltaMs; // backward-compatible field for plugins that only shift the whole item
    const results = [];
    if (!startDeltaMs && !endDeltaMs) return results;
    const seen = new Set([tripItemId]);
    const queue = [tripItemId];
    const owner = userOfItem(tripItemId);
    while (queue.length) {
      const from = queue.shift();
      const neighbours = db.all(`SELECT to_item_id AS id FROM trip_item_links WHERE from_item_id = ?
                                  UNION SELECT from_item_id AS id FROM trip_item_links WHERE to_item_id = ?`, from, from);
      for (const { id: toId } of neighbours) {
        if (seen.has(toId)) continue;
        seen.add(toId); queue.push(toId);
        const target = item(toId);
        if (!target || ['cancelled', 'refunded'].includes(target.status)) continue;
        const plugin = ctx.products.get(target.product);
        try {
          if (!plugin?.shiftDates) throw new AppError('NOT_SUPPORTED', `${target.product} cannot shift dates`, 400);
          const r = await plugin.shiftDates(ctx, { item: target, deltaMs, startDeltaMs, endDeltaMs, reason });
          updateItem(toId, { startAt: r.startAt, endAt: r.endAt, data: r.data, documents: r.documents, supplierRef: r.supplierRef },
            { event: 'dates_shifted', startDeltaMs, endDeltaMs, reason, ...(r.supplierRef && r.supplierRef !== target.supplierRef ? { previousSupplierRef: target.supplierRef } : {}) });
          await syncFinalPayment(target, { ...target.data, ...(r.data || {}) });
          results.push({ itemId: toId, ok: true });
          ctx.events.notify(owner.u, { kind: 'trip.item_shifted', severity: 'info', title: `${target.title} moved to match your new flight`,
            body: r.message || 'Dates were adjusted automatically at no extra cost.', data: { tripRef: owner.ref, itemId: toId } });
        } catch (e) {
          results.push({ itemId: toId, ok: false, error: e.code || e.message });
          openHelp({ tripId: target.tripId, tripItemId: toId, userId: owner.u, reason: `Could not shift linked ${target.product}: ${e.code || 'error'}`, source: 'disruption' });
        }
      }
    }
    return results;
  }

  function openHelp({ tripId = null, tripItemId = null, userId = null, reason, source = 'system' }) {
    const id = newId('hlp');
    db.run(`INSERT INTO help_requests (id, trip_id, trip_item_id, user_id, reason, source, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, 'open', ?, ?)`,
      id, tripId, tripItemId, userId, String(reason).slice(0, 500), source, now(), now());
    ctx.events.publish('ops', 'help_request', { id, tripId, tripItemId, reason, source });
    return id;
  }

  function offerRefund(tripItemId, { amountAedMinor } = {}) {
    const it = item(tripItemId);
    const owner = userOfItem(tripItemId);
    const id = newId('rfo');
    db.run(`INSERT INTO refund_offers (id, trip_item_id, user_id, amount_aed_minor, status, created_at) VALUES (?, ?, ?, ?, 'offered', ?)
            ON CONFLICT DO NOTHING`, id, tripItemId, owner.u, amountAedMinor ?? it.paidAedMinor, now());
    return db.get(`SELECT * FROM refund_offers WHERE trip_item_id = ? AND status = 'offered'`, tripItemId);
  }

  /**
   * Record money moved for a trip item after checkout (final payment, change fee, fare difference: positive;
   * partial refund adjustments: negative). Keeps paid_aed_minor (the refund cap) correct. Used by payments.
   * @param {string} tripItemId @param {number} deltaAedMinor @param {string|object} [note]
   */
  function recordPayment(tripItemId, deltaAedMinor, note) {
    if (!Number.isInteger(deltaAedMinor)) throw new AppError(Codes.VALIDATION, 'deltaAedMinor must be an integer', 400);
    const res = ctx.tx(() => {
      const cur = item(tripItemId);
      if (!cur) throw notFound('Trip item');
      const paid = Math.max(0, cur.paidAedMinor + deltaAedMinor);
      db.run('UPDATE trip_items SET paid_aed_minor = ?, updated_at = ? WHERE id = ?', paid, now(), tripItemId);
      updateItem(tripItemId, {}, { event: 'payment_recorded', deltaAedMinor, paidAedMinor: paid, ...(typeof note === 'object' && note ? note : { note: note ?? null }) });
      return cur.tripId;
    });
    recomputeTotal(res);
    return item(tripItemId);
  }

  /** Update a help request (ops assign / resolve). @returns {boolean} */
  function updateHelp(id, { status, assignee, note } = {}) {
    if (status && !['open', 'assigned', 'resolved'].includes(status)) throw new AppError(Codes.VALIDATION, 'invalid status', 400);
    const u = db.run(`UPDATE help_requests SET status = COALESCE(?, status), assignee = COALESCE(?, assignee), note = COALESCE(?, note), updated_at = ? WHERE id = ?`,
      status ?? null, assignee != null ? String(assignee) : null, note ?? null, now(), id);
    if (!u.changes) throw notFound('Help request');
    ctx.events.publish('ops', 'help_request', { id, status: status ?? null });
    return true;
  }

  /** Cancel the scheduled balance payment of an item (cruise deposits). Never throws. */
  async function cancelFinalPayment(it, reason) {
    if (!(it?.data?.balanceMinor > 0) || typeof ctx.payments.cancelFinalPayment !== 'function') return;
    try { await ctx.payments.cancelFinalPayment({ tripItemId: it.id, reason }); } catch (e) {
      ctx.logger.error('cancelFinalPayment failed', { tripItemId: it.id, error: e.message });
      openHelp({ tripId: it.tripId, tripItemId: it.id, reason: 'Scheduled final payment could not be cancelled', source: 'system' });
    }
  }

  /** After a rebooking/shift changed finalDueAt or balance, move the schedule (payments.rescheduleFinalPayment). */
  async function syncFinalPayment(before, newData) {
    const oldDue = before?.data?.finalDueAt, newDue = newData?.finalDueAt;
    const oldBal = before?.data?.balanceMinor, newBal = newData?.balanceMinor ?? oldBal;
    if (!(oldBal > 0) || (oldDue === newDue && oldBal === newBal) || newDue == null) return;
    try {
      if (typeof ctx.payments.rescheduleFinalPayment === 'function') {
        await ctx.payments.rescheduleFinalPayment({ tripItemId: before.id, dueAt: newDue, amountAedMinor: newBal });
      } else {
        throw new AppError('NOT_SUPPORTED', 'payments.rescheduleFinalPayment not available', 501);
      }
    } catch (e) {
      ctx.logger.warn('final payment reschedule failed', { tripItemId: before.id, error: e.message });
      openHelp({ tripId: before.tripId, tripItemId: before.id, reason: 'Final payment date changed; schedule needs manual update', source: 'system' });
    }
  }

  // ---------------- traveller-facing ----------------
  function list(user) {
    return db.all('SELECT * FROM trips WHERE user_id = ? ORDER BY created_at DESC LIMIT 200', String(user.id)).map((t) => ({
      ref: t.ref, status: t.status, currency: t.currency, totalAedMinor: t.total_aed_minor, createdAt: t.created_at,
      items: itemsOf(t.id).map((i) => ({ id: i.id, product: i.product, title: i.title, status: i.status, startAt: i.startAt, endAt: i.endAt })),
    }));
  }

  function get(ref, user) {
    const t = assertTripAccess(tripRow(ref), user);
    if (String(user.id) !== t.user_id) {
      // Staff viewing a traveller's trip (names, itinerary) is audited (rule 5). Passport/licence need travellersPII.
      Promise.resolve(ctx.security.audit(ctx, { actorId: user.id, actorRole: user.role, action: 'view_trip', subjectUserId: t.user_id, subjectRef: ref }))
        .catch((e) => ctx.logger.warn('audit failed', { error: e.message }));
    }
    const items = itemsOf(t.id);
    const ids = items.map((i) => i.id);
    const links = ids.length ? db.all(`SELECT * FROM trip_item_links WHERE from_item_id IN (${ids.map(() => '?').join(',')})`, ...ids) : [];
    const offers = ids.length ? db.all(`SELECT * FROM refund_offers WHERE trip_item_id IN (${ids.map(() => '?').join(',')}) ORDER BY created_at DESC`, ...ids) : [];
    const travellers = db.all('SELECT id, idx, type, first_name, last_name, passport_enc, licence_enc FROM trip_travellers WHERE trip_id = ? ORDER BY idx', t.id)
      .map((r) => ({ id: r.id, idx: r.idx, type: r.type, firstName: r.first_name, lastName: r.last_name, hasPassport: !!r.passport_enc, hasLicence: !!r.licence_enc }));
    return {
      ref: t.ref, status: t.status, currency: t.currency, totalAedMinor: t.total_aed_minor, createdAt: t.created_at,
      items, links: links.map((l) => ({ from: l.from_item_id, to: l.to_item_id, kind: l.kind })),
      refundOffers: offers.map((o) => ({ id: o.id, itemId: o.trip_item_id, amountAedMinor: o.amount_aed_minor, status: o.status, createdAt: o.created_at })),
      travellers,
    };
  }

  /** Decrypted traveller PII — only if security.canViewPII allows; every access audited. */
  async function travellersPII(ref, user) {
    const t = tripRow(ref);
    if (!t) throw notFound('Trip');
    if (!user || !ctx.security.canViewPII(user, t.user_id)) throw forbidden();
    await ctx.security.audit(ctx, { actorId: user.id, actorRole: user.role, action: 'view_traveller_pii', subjectUserId: t.user_id, subjectRef: ref });
    return db.all('SELECT * FROM trip_travellers WHERE trip_id = ? ORDER BY idx', t.id).map((r) => ({
      id: r.id, idx: r.idx, type: r.type, firstName: r.first_name, lastName: r.last_name, dob: r.dob, nationality: r.nationality,
      passportNumber: dec(r.passport_enc), passportExpiry: r.passport_expiry, licenceNumber: dec(r.licence_enc),
      extra: r.extra_json ? JSON.parse(dec(r.extra_json)) : {},
    }));
  }

  /** Traveller (or consultant) cancels a booked item → supplier cancel → refund per product rules. */
  /**
   * Refund `totalAed` for one item, drawn from the charges that actually paid for it (original checkout charge first,
   * then the item's own final-payment / change-fee / fare-difference charges). Each part uses its own idempotency key,
   * so a retry never refunds twice. Falls back to the original charge alone when payments has no refundSources().
   */
  async function refundAcrossCharges(it, totalAed, { keyPrefix, reason }) {
    const sources = typeof ctx.payments.refundSources === 'function'
      ? ctx.payments.refundSources({ chargeId: it.chargeId, tripItemId: it.id })
      : [{ chargeId: it.chargeId, currency: tripRow2(it.tripId)?.currency || 'AED', remainingMinor: Infinity, remainingAedMinor: Infinity }];
    const out = [];
    let left = totalAed;
    for (const s of sources) {
      if (left <= 0) break;
      const aed = Math.min(left, s.remainingAedMinor);
      if (aed <= 0) continue;
      // The part that closes a charge takes exactly its remaining amount (no FX rounding drift).
      const minor = aed === s.remainingAedMinor ? s.remainingMinor : Math.min(s.remainingMinor, ctx.money.convert(aed, s.currency));
      const key = out.length === 0 && s.chargeId === it.chargeId ? keyPrefix : `${keyPrefix}:${s.chargeId}`;
      const r = await ctx.payments.refund({ idempotencyKey: key, chargeId: s.chargeId, amountMinor: minor, amountAedMinor: aed, reason,
        lines: [{ kind: 'item', ref: it.id, description: it.title, amountMinor: minor, amountAedMinor: aed }] });
      if (r?.status === 'failed') throw new AppError(Codes.PAYMENT_FAILED ?? 'PAYMENT_FAILED', 'Refund failed', 502);
      out.push(r);
      left -= aed;
    }
    if (left > 0) throw new AppError('REFUND_EXCEEDS_CHARGE', 'Not enough paid on this item to refund', 409);
    return out;
  }
  function tripRow2(tripId) { return db.get('SELECT currency FROM trips WHERE id = ?', tripId); }

  async function cancelItem(ref, itemId, user) {
    const t = assertTripAccess(tripRow(ref), user);
    const it = item(itemId);
    if (!it || it.tripId !== t.id) throw notFound('Trip item');
    if (['cancelled', 'refunded'].includes(it.status)) return get(ref, user);
    const plugin = ctx.products.get(it.product);
    if (!plugin) throw new AppError(Codes.PRODUCT_UNKNOWN, 'Product unavailable', 503);
    const claimed = db.run(`UPDATE trip_items SET status = 'cancelling', updated_at = ? WHERE id = ? AND status NOT IN ('cancelled','refunded','cancelling')`, now(), itemId);
    if (claimed.changes !== 1) return get(ref, user);
    let refundableMinor = 0;
    try {
      ({ refundableMinor = 0 } = (await plugin.cancelItem(ctx, { item: it, reason: 'traveller_cancel' })) || {});
    } catch (e) {
      db.run(`UPDATE trip_items SET status = ?, updated_at = ? WHERE id = ?`, it.status, now(), itemId);
      throw e;
    }
    const refundAed = Math.max(0, Math.min(it.paidAedMinor, refundableMinor));
    let refunds = [];
    if (refundAed > 0 && it.chargeId) {
      try {
        refunds = await refundAcrossCharges(it, refundAed, { keyPrefix: `cxl:${itemId}`, reason: 'traveller_cancel' });
      } catch (e) {
        // The supplier booking is already cancelled: never leave the item stuck in 'cancelling'.
        ctx.logger.error('traveller cancel refund failed', { itemId, code: e.code, error: e.message });
        updateItem(itemId, { status: 'needs_human' }, { event: 'refund_failed', refundAedMinor: refundAed, code: e.code ?? null });
        openHelp({ tripId: t.id, tripItemId: itemId, userId: t.user_id, reason: `Cancelled with the supplier but the refund failed (${e.code || 'error'}) — refund manually`, source: 'system' });
        ctx.events.notify(t.user_id, { kind: 'trip.item_cancelled', severity: 'warning', title: `${it.title} cancelled`,
          body: 'Your booking is cancelled. Our team is completing your refund and will update you here.', data: { tripRef: ref, itemId } });
        return get(ref, user);
      }
    }
    const refund = refunds[0] ?? null;
    updateItem(itemId, { status: refundAed > 0 ? 'refunded' : 'cancelled' }, { event: 'cancelled_by_traveller', refundAedMinor: refundAed,
      refundId: refund?.refundId ?? null, refundStatus: refund?.status ?? null, refundIds: refunds.map((r) => r.refundId) });
    await cancelFinalPayment(it, 'traveller_cancel');
    recomputeTotal(t.id);
    ctx.events.notify(t.user_id, { kind: 'trip.item_cancelled', severity: 'info', title: `${it.title} cancelled`,
      body: refundAed > 0 ? `Refund of ${ctx.money.format(ctx.money.convert(refundAed, t.currency), t.currency)} is on its way.` : 'This booking was non-refundable.',
      data: { tripRef: ref, itemId } });
    return get(ref, user);
  }

  // ---------------- self-service date change ----------------
  function changeTarget(ref, itemId, user) {
    const t = assertTripAccess(tripRow(ref), user);
    const it = item(itemId);
    if (!it || it.tripId !== t.id) throw notFound('Trip item');
    const plugin = ctx.products.get(it.product);
    if (!plugin) throw new AppError(Codes.PRODUCT_UNKNOWN, 'Product unavailable', 503);
    let policy = typeof plugin.changePolicy === 'function' ? plugin.changePolicy(ctx, it) : { allowed: false, reason: 'Ask us for help to change this booking.' };
    if (!['confirmed', 'rebooked'].includes(it.status)) policy = { allowed: false, reason: 'Only an active booking can be changed.' };
    else if (!plugin.shiftDates) policy = { allowed: false, reason: 'Ask us for help to change this booking.' };
    const feeAedMinor = policy.allowed ? Math.max(0, policy.feeAedMinor || 0) : 0;
    const vatAedMinor = feeAedMinor ? ctx.money.vatOn ? ctx.money.vatOn(feeAedMinor) : Math.round(feeAedMinor * 0.05) : 0;
    return { t, it, plugin, policy: { ...policy, feeAedMinor, vatAedMinor, totalAedMinor: feeAedMinor + vatAedMinor } };
  }

  /** What a change would cost / whether it is allowed (shown before the traveller confirms). */
  function changeQuote(ref, itemId, user) {
    const { it, policy } = changeTarget(ref, itemId, user);
    return { itemId: it.id, product: it.product, title: it.title, startAt: it.startAt, endAt: it.endAt, ...policy };
  }

  /**
   * Move a booked item by whole days. Fee (if any) is charged ONCE first (idempotent on the client key), then the
   * product moves the booking atomically; linked items follow (trips.shiftLinked). If the move fails the fee is refunded.
   */
  async function changeItem(ref, itemId, user, { days, idempotencyKey } = {}) {
    const n = Number(days);
    if (!Number.isInteger(n) || n === 0 || Math.abs(n) > 60) throw new AppError(Codes.VALIDATION, 'days must be a whole number between -60 and 60 (not 0)', 400);
    if (!idempotencyKey) throw new AppError(Codes.VALIDATION, 'Idempotency-Key header required', 400);
    const { t, it, plugin, policy } = changeTarget(ref, itemId, user);
    if (!policy.allowed) throw new AppError('CHANGE_NOT_ALLOWED', policy.reason || 'This booking cannot be changed online', 409);
    const deltaMs = n * 86_400_000;
    if (it.startAt != null && it.startAt + deltaMs < now() + 3_600_000) throw new AppError(Codes.VALIDATION, 'The new date is in the past', 400);
    const key = `chg:${itemId}:${String(idempotencyKey).slice(0, 80)}`;
    const done = (it.history || []).find((h) => h.event === 'changed_by_traveller' && h.key === key);
    if (done) return get(ref, user);                                     // replay of a finished change

    // Only one change at a time per item.
    const claimed = db.run(`UPDATE trip_items SET status = 'changing', updated_at = ? WHERE id = ? AND status IN ('confirmed','rebooked')`, now(), itemId);
    if (claimed.changes !== 1) throw new AppError(Codes.CONFLICT, 'A change is already in progress for this booking', 409);
    let fee = null;
    try {
      if (policy.feeAedMinor > 0) {
        fee = await ctx.payments.adjust({ idempotencyKey: key, itemId, tripRef: ref, kind: 'change_fee', amountAedMinor: policy.feeAedMinor,
          description: `Change fee - ${it.title}` });
        if (fee?.status !== 'succeeded') throw new AppError(Codes.PAYMENT_FAILED ?? 'PAYMENT_FAILED', 'The change fee could not be charged', 402);
      }
      let r;
      try {
        r = await plugin.shiftDates(ctx, { item: it, deltaMs, startDeltaMs: deltaMs, endDeltaMs: deltaMs, reason: 'traveller_change' });
      } catch (e) {
        if (fee) {                                                      // undo the fee (incl. VAT) on the fee charge itself: nothing changed
          try {
            const rf = await ctx.payments.refund({ idempotencyKey: `${key}:undo`, chargeId: fee.chargeId, amountMinor: fee.amountMinor, amountAedMinor: fee.amountAedMinor,
              reason: 'change_not_possible', lines: [{ kind: 'fee', ref: itemId, description: 'Change fee refunded - change not possible', amountMinor: fee.amountMinor, amountAedMinor: fee.amountAedMinor }] });
            if (rf?.status === 'failed') throw new AppError('REFUND_FAILED', 'Change fee refund failed', 502);
            try { recordPayment(itemId, -fee.amountAedMinor, { event: 'change_fee_refunded', payKey: `${key}:undo` }); } catch { /* paid cap is advisory */ }
          }
          catch (e2) { ctx.logger.error('change fee refund failed', { itemId, code: e2.code }); openHelp({ tripId: t.id, tripItemId: itemId, userId: t.user_id, reason: 'Change failed and the change fee refund failed — refund manually', source: 'system' }); }
        }
        throw e;
      }
      db.run(`UPDATE trip_items SET status = ?, updated_at = ? WHERE id = ?`, it.status, now(), itemId);
      updateItem(itemId, { startAt: r.startAt, endAt: r.endAt, data: r.data, documents: r.documents, supplierRef: r.supplierRef },
        { event: 'changed_by_traveller', key, days: n, feeAedMinor: policy.feeAedMinor, chargeId: fee?.chargeId ?? null });
      const moved = await shiftLinked(itemId, { startDeltaMs: (r.startAt ?? 0) - (it.startAt ?? 0), endDeltaMs: (r.endAt ?? 0) - (it.endAt ?? 0) }, `traveller_change:${key}`);
      await syncFinalPayment(it, { ...it.data, ...(r.data || {}) });
      recomputeTotal(t.id);
      ctx.events.notify(t.user_id, { kind: 'trip.item_changed', severity: 'success', title: `${it.title}: dates changed`,
        body: (r.message || 'Your booking was moved.') + (policy.feeAedMinor ? ` Change fee ${ctx.money.format(ctx.money.convert(policy.totalAedMinor, t.currency), t.currency)} charged (receipt in My Trips).` : ' No change fee.')
          + (moved?.length ? ` ${moved.filter((m) => m.ok).length} linked booking(s) moved too.` : ''),
        data: { tripRef: ref, itemId } });
      return get(ref, user);
    } catch (e) {
      db.run(`UPDATE trip_items SET status = ?, updated_at = ? WHERE id = ? AND status = 'changing'`, it.status, now(), itemId);
      throw e;
    }
  }

  /** One-tap full refund (after a disruption offer). Idempotent. */
  async function acceptRefund(ref, itemId, user) {
    const t = assertTripAccess(tripRow(ref), user);
    const offer = db.get(`SELECT * FROM refund_offers WHERE trip_item_id = ? ORDER BY created_at DESC LIMIT 1`, itemId);
    if (!offer) throw notFound('Refund offer');
    if (offer.status === 'accepted') return get(ref, user);
    const u = db.run(`UPDATE refund_offers SET status = 'accepted', decided_at = ? WHERE id = ? AND status = 'offered'`, now(), offer.id);
    if (u.changes !== 1) return get(ref, user);
    const it = item(itemId);
    try { await ctx.products.get(it.product)?.cancelItem(ctx, { item: it, reason: 'refund_accepted' }); } catch (e) {
      ctx.logger.warn('supplier cancel on refund failed (refund continues)', { itemId, error: e.message });
    }
    let refund = null;
    if (offer.amount_aed_minor > 0 && it.chargeId) {
      try {
        refund = (await refundAcrossCharges(it, offer.amount_aed_minor, { keyPrefix: `offer:${offer.id}`, reason: 'disruption_refund' }))[0] ?? null;
      } catch (e) {
        ctx.logger.error('one-tap refund failed', { itemId, code: e.code, error: e.message });
        updateItem(itemId, { status: 'needs_human' }, { event: 'refund_failed', amountAedMinor: offer.amount_aed_minor, code: e.code ?? null });
        openHelp({ tripId: t.id, tripItemId: itemId, userId: t.user_id, reason: `One-tap refund failed (${e.code || 'error'}) — refund manually`, source: 'system' });
        ctx.events.notify(t.user_id, { kind: 'trip.refunded', severity: 'warning', title: `Refund for ${it.title} is being completed`,
          body: 'Our team is completing your refund and will update you here.', data: { tripRef: ref, itemId } });
        return get(ref, user);
      }
    }
    db.run('UPDATE refund_offers SET refund_id = ? WHERE id = ?', refund?.refundId ?? null, offer.id);
    updateItem(itemId, { status: 'refunded' }, { event: 'refund_accepted', refundId: refund?.refundId ?? null, refundStatus: refund?.status ?? null, amountAedMinor: offer.amount_aed_minor });
    await cancelFinalPayment(it, 'refund_accepted');
    recomputeTotal(t.id);
    ctx.events.notify(t.user_id, { kind: 'trip.refunded', severity: 'success', title: `Full refund for ${it.title}`,
      body: `${ctx.money.format(ctx.money.convert(offer.amount_aed_minor, t.currency), t.currency)} refunded to your card.`, data: { tripRef: ref, itemId } });
    return get(ref, user);
  }

  function requestHelp(ref, user, { reason = 'Traveller asked for help', itemId = null } = {}) {
    const t = assertTripAccess(tripRow(ref), user);
    return openHelp({ tripId: t.id, tripItemId: itemId, userId: t.user_id, reason: String(reason).slice(0, 500), source: 'traveller' });
  }

  return {
    recordPayment, updateHelp, cancelFinalPayment, syncFinalPayment,
    ensureTrip, saveTravellers, addItemFromBasket, linkFromBasket, link, recomputeTotal, updateItem, shiftLinked, openHelp, offerRefund,
    list, get, travellersPII, cancelItem, changeQuote, changeItem, acceptRefund, requestHelp, item, itemsOf, tripRow, userOfItem,
  };
}
