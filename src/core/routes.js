// OWNED BY AGENT 1 — core REST API (baskets, checkout, trips, notifications, SSE, disruptions, suppliers, help queue).
import express from 'express';
import { validation, notFound } from './errors.js';

const STAFF = ['consultant', 'ops', 'finance', 'admin'];

/** @param {any} ctx @returns {import('express').Router} */
export function coreRouter(ctx) {
  const r = express.Router();
  const sec = ctx.security;
  const auth = sec.requireAuth;

  // ---------------- meta ----------------
  r.get('/health', (_req, res) => {
    res.json({ ok: true, uptimeS: Math.round(process.uptime()), modules: ctx.moduleStatus, products: [...ctx.products.keys()],
      payments: ctx.payments.health?.() ?? { up: true }, jobs: ctx.jobs.stats(), cache: ctx.cache.stats(), streams: ctx.events.stats() });
  });
  r.get('/meta', (_req, res) => {
    res.json({
      baseCurrency: 'AED', currencies: ctx.money.SUPPORTED, fxRates: ctx.money.rates, serviceFees: ctx.config.serviceFees, vatRate: ctx.config.vatRate,
      holdMinutes: ctx.config.holdMinutes, products: [...ctx.products.values()].map((p) => ({ name: p.name, label: p.label || { en: p.name } })),
    });
  });

  // ---------------- baskets ----------------
  r.post('/baskets', auth, (req, res) => {
    const { currency, tripRef, forUserId } = req.body || {};
    const id = ctx.baskets.create(req.user, { currency, tripRef, forUserId });
    res.status(201).json({ id });
  });
  r.get('/baskets/current', auth, async (req, res) => {
    const id = ctx.baskets.current(req.user);
    if (!id) throw notFound('Open basket');
    res.json(await ctx.baskets.view(id, req.user));
  });
  r.get('/baskets/:id', auth, async (req, res) => res.json(await ctx.baskets.view(req.params.id, req.user)));
  r.post('/baskets/:id/items', auth, async (req, res) => {
    const { product, params, linkedToItemId, clientRequestId } = req.body || {};
    const item = await ctx.baskets.addItem(req.params.id, req.user, { product, params, linkedToItemId, clientRequestId: clientRequestId ?? req.get('Idempotency-Key') ?? null });
    res.status(201).json({ item, basket: await ctx.baskets.view(req.params.id, req.user) });
  });
  r.delete('/baskets/:id/items/:itemId', auth, async (req, res) => {
    await ctx.baskets.removeItem(req.params.id, req.user, req.params.itemId);
    res.json(await ctx.baskets.view(req.params.id, req.user));
  });
  r.post('/baskets/:id/currency', auth, async (req, res) => {
    ctx.baskets.setCurrency(req.params.id, req.user, req.body?.currency);
    res.json(await ctx.baskets.view(req.params.id, req.user));
  });
  r.post('/baskets/:id/promo', auth, async (req, res) => {
    await ctx.baskets.setPromo(req.params.id, req.user, req.body?.code || null);
    res.json(await ctx.baskets.view(req.params.id, req.user));
  });

  // ---------------- checkout ----------------
  r.post('/baskets/:id/checkout', auth, async (req, res) => {
    const body = req.body || {};
    const { checkout, replayed, inProgress } = await ctx.booking.checkout(req.params.id, req.user, {
      idempotencyKey: req.get('Idempotency-Key') || body.idempotencyKey,
      travellers: body.travellers || [], paymentToken: body.paymentToken, onPartialFailure: body.onPartialFailure || 'ask',
    });
    if (replayed) res.set('Idempotent-Replayed', 'true');
    res.status(inProgress ? 202 : 200).json(checkout);
  });
  r.get('/checkouts/:id', auth, (req, res) => res.json(ctx.booking.get(req.params.id, req.user)));
  r.post('/checkouts/:id/decision', auth, async (req, res) => {
    if (typeof req.body?.keep !== 'boolean') throw validation('keep (boolean) is required');
    res.json(await ctx.booking.decide(req.params.id, req.user, req.body.keep));
  });

  // ---------------- trips ----------------
  r.get('/trips', auth, (req, res) => res.json({ trips: ctx.trips.list(req.user) }));
  r.get('/trips/:ref', auth, (req, res) => res.json(ctx.trips.get(req.params.ref, req.user)));
  r.get('/trips/:ref/travellers', auth, async (req, res) => {
    res.set('Cache-Control', 'no-store');
    res.json({ travellers: await ctx.trips.travellersPII(req.params.ref, req.user) });
  });
  r.post('/trips/:ref/items/:itemId/cancel', auth, async (req, res) => res.json(await ctx.trips.cancelItem(req.params.ref, req.params.itemId, req.user)));
  r.get('/trips/:ref/items/:itemId/change', auth, (req, res) => res.json(ctx.trips.changeQuote(req.params.ref, req.params.itemId, req.user)));
  r.post('/trips/:ref/items/:itemId/change', auth, async (req, res) => res.json(await ctx.trips.changeItem(req.params.ref, req.params.itemId, req.user,
    { days: req.body?.days, idempotencyKey: req.get('Idempotency-Key') })));
  r.post('/trips/:ref/items/:itemId/refund', auth, async (req, res) => res.json(await ctx.trips.acceptRefund(req.params.ref, req.params.itemId, req.user)));
  r.post('/trips/:ref/help', auth, (req, res) => res.status(201).json({ id: ctx.trips.requestHelp(req.params.ref, req.user, req.body || {}) }));

  // ---------------- notifications & live events ----------------
  r.get('/notifications', auth, (req, res) => {
    res.json({ notifications: ctx.events.list(req.user.id, { unreadOnly: req.query.unread === '1' }), unread: ctx.events.unreadCount(req.user.id) });
  });
  r.post('/notifications/read-all', auth, (req, res) => res.json({ updated: ctx.events.markAllRead(req.user.id) }));
  r.post('/notifications/:id/read', auth, (req, res) => res.json({ updated: ctx.events.markRead(req.user.id, req.params.id) }));
  r.get('/events/stream', auth, (req, res) => ctx.events.streamHandler(req, res));

  // ---------------- disruptions (staff) ----------------
  r.post('/disruptions', auth, sec.requireRole('ops', 'admin'), (req, res) => {
    const { product, kind, resource, details } = req.body || {};
    const id = ctx.disruptions.report({ product, kind, resource, details, reportedBy: `user:${req.user.id}` });
    res.status(202).json({ id });
  });
  r.get('/disruptions', auth, sec.requireRole('ops', 'admin'), (_req, res) => res.json({ disruptions: ctx.disruptions.list() }));
  r.get('/disruptions/:id', auth, sec.requireRole('ops', 'admin'), (req, res) => res.json(ctx.disruptions.summary(req.params.id)));

  // ---------------- help queue (staff; Agent 9 builds the richer UI/API on top) ----------------
  r.get('/help-requests', auth, sec.requireRole(...STAFF), (req, res) => {
    const status = req.query.status || 'open';
    res.json({ requests: ctx.db.all(`SELECT h.*, t.ref AS trip_ref FROM help_requests h LEFT JOIN trips t ON t.id = h.trip_id WHERE h.status = ? ORDER BY h.created_at LIMIT 500`, status) });
  });
  r.post('/help-requests/:id', auth, sec.requireRole(...STAFF), (req, res) => {
    const { status, note, assignee } = req.body || {};
    ctx.trips.updateHelp(req.params.id, { status, note, assignee: assignee ?? req.user.id });
    res.json({ ok: true });
  });

  // ---------------- suppliers & fault injection ----------------
  r.get('/suppliers', auth, sec.requireRole('ops', 'admin'), (_req, res) => res.json({ suppliers: ctx.suppliers.stats(), payments: ctx.payments.health?.() }));
  const faultGuard = ctx.config.testHooks ? [] : [auth, sec.requireRole('admin', 'ops')];
  r.post('/suppliers/:name/fault', ...faultGuard, (req, res) => {
    const s = ctx.suppliers.get(req.params.name);
    if (!s) throw notFound('Supplier');
    const spec = req.body || {};
    if (spec.mode === 'clear' || !spec.mode) s.clearFault();
    else if (['down', 'fail', 'slow', 'timeout'].includes(spec.mode)) s.setFault(spec);
    else throw validation('mode must be down, fail, slow, timeout or clear');
    ctx.events.publish('ops', 'supplier', s.stats());
    res.json(s.stats());
  });

  return r;
}
