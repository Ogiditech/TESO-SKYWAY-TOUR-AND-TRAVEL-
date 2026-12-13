// OWNED BY AGENT 1 — disruption pipeline (hard rule 4). See ARCHITECTURE.md §10.
// report → job disruption.fanout → one job disruption.trip per affected trip → product.handleDisruption
// → apply outcome (rebooked / refund_offered / needs_human) → in-app notification (always) within 60 s.
import { AppError, Codes, notFound, validation } from './errors.js';
import { newId } from './ids.js';

const OUTCOMES = new Set(['rebooked', 'refund_offered', 'needs_human']);

/** @param {any} ctx @returns {import('./contracts.js').Disruptions} */
export function createDisruptions(ctx) {
  const { db } = ctx;
  const now = () => ctx.now();

  function eventOf(d) {
    return { id: d.id, product: d.product, kind: d.kind, resource: JSON.parse(d.resource_json), details: JSON.parse(d.details_json || '{}'), createdAt: d.created_at };
  }

  /**
   * Report a supplier cancel/change. Returns the disruption id immediately; processing is asynchronous.
   * @param {{product:string, kind:'cancel'|'change', resource:object, details?:object, reportedBy?:string}} e
   */
  function report({ product, kind, resource, details = {}, reportedBy = 'system' }) {
    if (!ctx.products.has(product)) throw new AppError(Codes.PRODUCT_UNKNOWN, `Unknown product ${product}`, 400);
    if (!['cancel', 'change'].includes(kind)) throw validation('kind must be cancel or change');
    if (!resource || typeof resource !== 'object') throw validation('resource is required');
    const id = newId('dis');
    db.run(`INSERT INTO disruptions (id, product, kind, resource_json, details_json, status, reported_by, created_at) VALUES (?, ?, ?, ?, ?, 'processing', ?, ?)`,
      id, product, kind, JSON.stringify(resource), JSON.stringify(details), reportedBy, now());
    ctx.jobs.enqueue('core.disruption.fanout', { disruptionId: id }, { dedupeKey: `dis-fanout:${id}`, maxAttempts: 4 });
    ctx.events.publish('ops', 'disruption', { id, product, kind, resource, status: 'processing' });
    ctx.logger.info('disruption reported', { disruptionId: id, product, kind });
    return id;
  }

  async function fanout(_ctx, { disruptionId }) {
    const d = db.get('SELECT * FROM disruptions WHERE id = ?', disruptionId);
    if (!d) return;
    const event = eventOf(d);
    const plugin = ctx.products.get(d.product);
    const ids = (await plugin.listAffected(ctx, event)) || [];
    const rows = ids.length
      ? db.all(`SELECT id, trip_id FROM trip_items WHERE id IN (${ids.map(() => '?').join(',')}) AND status NOT IN ('cancelled','refunded')`, ...ids)
      : [];
    const byTrip = new Map();
    for (const r of rows) { if (!byTrip.has(r.trip_id)) byTrip.set(r.trip_id, []); byTrip.get(r.trip_id).push(r.id); }
    db.run('UPDATE disruptions SET affected_count = ? WHERE id = ?', rows.length, disruptionId);
    for (const [tripId, itemIds] of byTrip) {
      ctx.jobs.enqueue('core.disruption.trip', { disruptionId, tripId, itemIds }, { dedupeKey: `dis-trip:${disruptionId}:${tripId}`, maxAttempts: 4 });
    }
    ctx.events.publish('ops', 'disruption', { id: disruptionId, status: 'fanned_out', affected: rows.length, trips: byTrip.size });
    if (rows.length === 0) complete(disruptionId);
  }

  async function handleTrip(_ctx, { disruptionId, tripId, itemIds }) {
    const d = db.get('SELECT * FROM disruptions WHERE id = ?', disruptionId);
    const event = eventOf(d);
    const plugin = ctx.products.get(d.product);
    const pending = itemIds.filter((id) => !db.get('SELECT id FROM disruption_outcomes WHERE disruption_id = ? AND trip_item_id = ?', disruptionId, id));
    if (pending.length === 0) return;
    const items = pending.map((id) => ctx.trips.item(id));
    const outcomes = (await plugin.handleDisruption(ctx, { event, items })) || [];
    for (const it of items) {
      const o = outcomes.find((x) => x.itemId === it.id) || { itemId: it.id, outcome: 'needs_human', message: 'No automatic option found' };
      await applyOutcome(d, it, OUTCOMES.has(o.outcome) ? o : { ...o, outcome: 'needs_human' });
    }
    maybeComplete(disruptionId);
  }

  /** Called when all retries of a trip job are exhausted: never leave a traveller without an answer. */
  async function onTripDead(_ctx, { disruptionId, itemIds }) {
    const d = db.get('SELECT * FROM disruptions WHERE id = ?', disruptionId);
    for (const id of itemIds) {
      if (db.get('SELECT id FROM disruption_outcomes WHERE disruption_id = ? AND trip_item_id = ?', disruptionId, id)) continue;
      await applyOutcome(d, ctx.trips.item(id), { itemId: id, outcome: 'needs_human', message: 'Automatic rebooking failed' });
    }
    maybeComplete(disruptionId);
  }

  async function applyOutcome(d, it, o) {
    const owner = ctx.trips.userOfItem(it.id);
    // Claim the outcome slot first (UNIQUE) so retries never double-apply.
    const outcomeId = newId('dout');
    const ins = db.run(`INSERT INTO disruption_outcomes (id, disruption_id, trip_item_id, trip_id, outcome, detail_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)
                        ON CONFLICT(disruption_id, trip_item_id) DO NOTHING`, outcomeId, d.id, it.id, it.tripId, o.outcome, JSON.stringify({ message: o.message ?? null }), now());
    if (ins.changes !== 1) return;
    let notification;
    if (o.outcome === 'rebooked') {
      const r = o.replacement || {};
      const oldStart = it.startAt, oldEnd = it.endAt;
      ctx.trips.updateItem(it.id, { status: 'rebooked', supplierRef: r.supplierRef, title: r.title, startAt: r.startAt, endAt: r.endAt, data: r.data, documents: r.documents },
        { event: 'rebooked', disruptionId: d.id, previousSupplierRef: it.supplierRef, message: o.message ?? null });
      const startDeltaMs = r.startAt != null && oldStart != null ? r.startAt - oldStart : 0;
      const endDeltaMs = r.endAt != null && oldEnd != null ? r.endAt - oldEnd : startDeltaMs;
      if ((startDeltaMs || endDeltaMs) && !o.skipLinkedShift) {
        await ctx.trips.shiftLinked(it.id, { startDeltaMs, endDeltaMs }, `rebooked:${d.id}`);
      }
      await ctx.trips.syncFinalPayment(it, { ...it.data, ...(r.data || {}) });
      notification = { kind: 'disruption.rebooked', severity: 'warning', title: `${it.title}: you have been rebooked`,
        body: o.message || `New booking: ${r.title || it.title}. No extra cost.`, data: { tripRef: owner.ref, itemId: it.id, disruptionId: d.id } };
    } else if (o.outcome === 'refund_offered') {
      const offer = ctx.trips.offerRefund(it.id, { amountAedMinor: it.paidAedMinor });
      ctx.trips.updateItem(it.id, { status: 'refund_offered' }, { event: 'refund_offered', disruptionId: d.id, offerId: offer?.id });
      notification = { kind: 'disruption.refund_offer', severity: 'danger', title: `${it.title} was cancelled by the supplier`,
        body: o.message || 'Tap to get a full refund, or contact us for other options.', data: { tripRef: owner.ref, itemId: it.id, offerId: offer?.id, action: 'refund', disruptionId: d.id } };
    } else {
      ctx.trips.updateItem(it.id, { status: 'needs_human' }, { event: 'needs_human', disruptionId: d.id, message: o.message ?? null });
      ctx.trips.openHelp({ tripId: it.tripId, tripItemId: it.id, userId: owner.u, reason: `Disruption ${d.kind} on ${d.product}: ${o.message || 'no automatic option'}`, source: 'disruption' });
      notification = { kind: 'disruption.help', severity: 'danger', title: `${it.title} has changed`,
        body: 'The supplier changed your booking. Our team is on it and will contact you in the app. A full refund is always available.',
        data: { tripRef: owner.ref, itemId: it.id, disruptionId: d.id } };
    }
    const n = ctx.events.notify(owner.u, notification);
    db.run('UPDATE disruption_outcomes SET notified_at = ? WHERE id = ?', n.createdAt, outcomeId);
    ctx.events.publish('ops', 'disruption_outcome', { disruptionId: d.id, tripItemId: it.id, tripRef: owner.ref, outcome: o.outcome, latencyMs: n.createdAt - d.created_at });
  }

  function maybeComplete(disruptionId) {
    const d = db.get('SELECT affected_count FROM disruptions WHERE id = ?', disruptionId);
    const done = db.get('SELECT COUNT(*) AS n FROM disruption_outcomes WHERE disruption_id = ?', disruptionId).n;
    if (d.affected_count != null && done >= d.affected_count) complete(disruptionId);
  }

  function complete(disruptionId) {
    const s = summary(disruptionId);
    const u = db.run(`UPDATE disruptions SET status = 'completed', completed_at = ?, stats_json = ? WHERE id = ? AND status = 'processing'`,
      now(), JSON.stringify(s.stats), disruptionId);
    if (u.changes === 1) ctx.events.publish('ops', 'disruption', { id: disruptionId, status: 'completed', stats: s.stats });
  }

  function summary(disruptionId) {
    const d = db.get('SELECT * FROM disruptions WHERE id = ?', disruptionId);
    if (!d) throw notFound('Disruption');
    const outs = db.all('SELECT * FROM disruption_outcomes WHERE disruption_id = ?', disruptionId);
    const count = (k) => outs.filter((o) => o.outcome === k).length;
    const lat = outs.filter((o) => o.notified_at).map((o) => o.notified_at - d.created_at);
    return {
      ...eventOf(d), status: d.status, reportedBy: d.reported_by, affected: d.affected_count, completedAt: d.completed_at,
      stats: { affected: d.affected_count, processed: outs.length, rebooked: count('rebooked'), refundOffered: count('refund_offered'),
        needsHuman: count('needs_human'), notified: lat.length, maxNotifyLatencyMs: lat.length ? Math.max(...lat) : null },
      outcomes: outs.map((o) => ({ tripItemId: o.trip_item_id, tripId: o.trip_id, outcome: o.outcome, notifiedAt: o.notified_at, detail: JSON.parse(o.detail_json || '{}') })),
    };
  }

  /** listAffected kept failing: mark failed and put it in front of a person. */
  async function onFanoutDead(_ctx, { disruptionId }, _job, err) {
    db.run(`UPDATE disruptions SET status = 'failed', completed_at = ?, stats_json = ? WHERE id = ?`, now(), JSON.stringify({ error: String(err?.code || err?.message || 'error').slice(0, 200) }), disruptionId);
    ctx.trips.openHelp({ reason: `Disruption ${disruptionId} could not be processed automatically`, source: 'disruption' });
    ctx.events.publish('ops', 'disruption', { id: disruptionId, status: 'failed' });
  }

  function register() {
    ctx.jobs.register('core.disruption.fanout', fanout, { onDead: onFanoutDead });
    ctx.jobs.register('core.disruption.trip', handleTrip, { onDead: onTripDead });
  }

  return { report, summary, register, list: () => db.all('SELECT * FROM disruptions ORDER BY created_at DESC LIMIT 100').map((d) => ({ ...eventOf(d), status: d.status, affected: d.affected_count, completedAt: d.completed_at })) };
}
