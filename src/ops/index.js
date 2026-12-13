// OWNED BY AGENT 9 (Operations) — OpsModule (ARCHITECTURE.md §5.4).
// Pricing hooks (markups per product/route/destination/supplier, promo codes) + staff REST API at /api/ops.
import { AppError, Codes, notFound, validation } from '../core/errors.js';
import { migrations } from './migrations.js';
import { createPricing, PRODUCTS } from './pricing.js';
import { createSupplierAdmin } from './suppliers.js';
import { createReports } from './reports.js';
import { listResources } from './resources.js';

const pricing = createPricing();
const supplierAdmin = createSupplierAdmin();
const reports = createReports(pricing);

const STAFF = ['consultant', 'ops', 'finance', 'admin'];
const SERVICE = ['consultant', 'ops', 'admin']; // traveller-facing service desk
const OPS = ['ops', 'admin'];
const PRICING_READ = ['ops', 'finance', 'admin'];

const actorOf = (req) => `${req.user?.role || '?'}:${req.user?.id || '?'}`;

async function audit(ctx, req, action, extra = {}) {
  try {
    await ctx.security?.audit?.(ctx, { actorId: req.user?.id, actorRole: req.user?.role, action, ...extra });
  } catch (e) { ctx.logger?.warn?.('ops audit failed', { action, error: e.message }); }
}

/** Find a traveller account by id or email via whatever the security module exposes (read-only fallback to sec_users). */
async function findUser(ctx, { userId, email }) {
  const sec = ctx.security || {};
  if (userId && typeof sec.getUser === 'function') {
    try {
      const u = await sec.getUser(ctx, String(userId));
      if (u) return { id: String(u.id), role: u.role, name: u.name ?? null };
    } catch { /* fall through */ }
  }
  for (const fn of ['findUserByEmail', 'getUserByEmail']) {
    if (email && typeof sec[fn] === 'function') {
      try { const u = await sec[fn](ctx, String(email).toLowerCase()); if (u) return { id: String(u.id), role: u.role, name: u.name ?? null }; } catch { /* ignore */ }
    }
  }
  try {
    const cols = ctx.db.all('PRAGMA table_info(sec_users)').map((c) => c.name);
    if (cols.length) {
      const nameCol = cols.includes('name') ? 'name' : (cols.includes('display_name') ? 'display_name' : 'NULL');
      let r = null;
      if (userId) r = ctx.db.get(`SELECT id, role, ${nameCol} AS name FROM sec_users WHERE id = ?`, String(userId));
      else if (email && cols.includes('email')) r = ctx.db.get(`SELECT id, role, ${nameCol} AS name FROM sec_users WHERE lower(email) = lower(?)`, String(email));
      if (r) return { id: String(r.id), role: r.role, name: r.name ?? null };
      return null;
    }
  } catch { /* table not there */ }
  // No way to verify: accept an explicit id only if the traveller already has trips with us.
  if (userId && ctx.db.get('SELECT 1 AS x FROM trips WHERE user_id = ? LIMIT 1', String(userId))) return { id: String(userId), role: 'traveller', name: null };
  return null;
}

function setQueueState(ctx, key, patch) {
  const ex = ctx.db.get('SELECT * FROM ops_queue_state WHERE key = ?', key) || {};
  const r = { ...ex, ...patch };
  ctx.db.run(`INSERT INTO ops_queue_state (key, status, assignee, assignee_name, note, updated_at) VALUES (?, ?, ?, ?, ?, ?)
              ON CONFLICT(key) DO UPDATE SET status = excluded.status, assignee = excluded.assignee, assignee_name = excluded.assignee_name,
              note = excluded.note, updated_at = excluded.updated_at`,
  key, r.status || 'open', r.assignee ?? null, r.assignee_name ?? null, r.note ?? null, ctx.now());
}

/** Sync a help request's status through a core service when one exists (core owns help_requests). */
async function syncHelpRequest(ctx, id, patch) {
  for (const [obj, fn] of [[ctx.trips, 'updateHelp'], [ctx.trips, 'setHelpStatus'], [ctx.helpRequests, 'update']]) {
    if (obj && typeof obj[fn] === 'function') {
      try { await obj[fn](id, patch); return true; } catch (e) { ctx.logger?.warn?.('help request sync failed', { id, error: e.message }); return false; }
    }
  }
  return false;
}

function routes(router, ctx) {
  const sec = ctx.security;
  const role = (...r) => sec.requireRole(...r);
  const auth = sec.requireAuth || ((req, _res, next) => (req.user ? next() : next(new AppError(Codes.UNAUTHENTICATED, 'Login required', 401))));
  router.use(auth);

  router.get('/', role(...STAFF), (req, res) => res.json({ module: 'ops', user: { id: req.user.id, role: req.user.role, name: req.user.name ?? null },
    products: [...(ctx.products?.keys?.() || [])], canManage: OPS.includes(req.user.role), canService: SERVICE.includes(req.user.role) }));

  // ---------------- markups ----------------
  router.get('/markups', role(...PRICING_READ), (_req, res) => res.json({ rules: pricing.listMarkups(ctx), products: PRODUCTS }));
  router.put('/markups', role(...OPS), async (req, res) => {
    const body = req.body || {};
    if (Array.isArray(body.rules)) pricing.replaceMarkups(ctx, body.rules, actorOf(req));
    else pricing.upsertMarkup(ctx, body, actorOf(req));
    await audit(ctx, req, 'ops.markups.update');
    res.json({ rules: pricing.listMarkups(ctx) });
  });
  router.delete('/markups/:id', role(...OPS), async (req, res) => {
    pricing.deleteMarkup(ctx, req.params.id);
    await audit(ctx, req, 'ops.markups.delete', { details: { id: req.params.id } });
    res.json({ rules: pricing.listMarkups(ctx) });
  });
  router.post('/markups/preview', role(...PRICING_READ), (req, res) => {
    const { product, baseMinor, meta } = req.body || {};
    res.json({ markupMinor: pricing.markupMinor(ctx, { product, baseMinor: Number(baseMinor), meta: meta || {} }) });
  });

  // ---------------- promos ----------------
  router.get('/promos', role(...PRICING_READ), (_req, res) => res.json({ promos: pricing.listPromos(ctx) }));
  router.post('/promos', role(...OPS), async (req, res) => {
    const p = pricing.createPromo(ctx, req.body || {});
    await audit(ctx, req, 'ops.promo.create', { details: { code: p.code } });
    res.status(201).json(p);
  });
  router.put('/promos/:code', role(...OPS), async (req, res) => {
    const p = pricing.updatePromo(ctx, req.params.code, req.body || {});
    await audit(ctx, req, 'ops.promo.update', { details: { code: p.code } });
    res.json(p);
  });
  router.delete('/promos/:code', role(...OPS), async (req, res) => {
    pricing.deletePromo(ctx, req.params.code);
    await audit(ctx, req, 'ops.promo.deactivate', { details: { code: req.params.code } });
    res.json({ ok: true });
  });

  // ---------------- suppliers ----------------
  router.get('/suppliers', role(...OPS), (_req, res) => {
    let payments = null;
    try { payments = ctx.payments?.health?.() ?? null; } catch { payments = { up: false }; }
    res.json({ ...supplierAdmin.list(ctx), payments });
  });
  router.put('/suppliers/:name', role(...OPS), async (req, res) => {
    const v = supplierAdmin.update(ctx, req.params.name, req.body || {}, actorOf(req));
    await audit(ctx, req, 'ops.supplier.update', { details: { supplier: req.params.name, change: req.body || {} } });
    res.json(v);
  });
  router.post('/suppliers/:name/:action', role(...OPS), async (req, res, next) => {
    if (!['kill', 'revive', 'slow', 'clear'].includes(req.params.action)) return next();
    const v = supplierAdmin.update(ctx, req.params.name, { ...(req.body || {}), action: req.params.action }, actorOf(req));
    await audit(ctx, req, `ops.supplier.${req.params.action}`, { details: { supplier: req.params.name } });
    res.json(v);
  });

  // ---------------- disruption simulation ----------------
  router.get('/resources', role(...OPS), async (req, res) => {
    const product = String(req.query.product || '');
    if (!product) throw validation('product is required');
    res.json(await listResources(ctx, product, { limit: req.query.limit, q: req.query.q }));
  });
  router.post('/simulate-cancellation', role(...OPS), async (req, res) => {
    const { product, resource, kind = 'cancel', details = {} } = req.body || {};
    if (!product || !ctx.products?.has?.(product)) throw new AppError(Codes.PRODUCT_UNKNOWN, 'Unknown product', 400);
    if (!resource || typeof resource !== 'object' || Array.isArray(resource) || !Object.keys(resource).length) throw validation('resource is required');
    const id = ctx.disruptions.report({ product, kind, resource, details: { ...details, simulated: true, source: 'ops-dashboard' }, reportedBy: `ops:${req.user.id}` });
    await audit(ctx, req, 'ops.simulate_cancellation', { details: { disruptionId: id, product, kind } });
    res.status(202).json({ id, product, kind, resource, startedAt: ctx.now() });
  });
  router.get('/disruptions', role(...OPS), (_req, res) => res.json({ disruptions: ctx.disruptions.list() }));
  router.get('/disruptions/:id', role(...OPS), (req, res) => res.json(ctx.disruptions.summary(req.params.id)));

  // ---------------- KPIs ----------------
  router.get('/stats/today', role(...STAFF), async (req, res) => res.json(await reports.statsToday(ctx, { since: req.query.since })));

  // ---------------- help queue ----------------
  router.get('/queue', role(...SERVICE), (req, res) => res.json(reports.queue(ctx, { includeResolved: req.query.all === '1' })));
  router.post('/queue/:id/:action', role(...SERVICE), async (req, res, next) => {
    if (!['assign', 'resolve', 'reopen'].includes(req.params.action)) return next();
    const key = req.params.id;
    const m = /^(hlp|itm):(.+)$/.exec(key);
    if (!m) throw validation('queue id must look like hlp:<id> or itm:<id>');
    const [, kind, refId] = m;
    const exists = kind === 'hlp' ? ctx.db.get('SELECT id FROM help_requests WHERE id = ?', refId) : ctx.db.get('SELECT id FROM trip_items WHERE id = ?', refId);
    if (!exists) throw notFound('Queue entry');
    const body = req.body || {};
    const note = body.note != null ? String(body.note).slice(0, 500) : undefined;
    const action = req.params.action;
    const patch = { status: action === 'assign' ? 'assigned' : action === 'resolve' ? 'resolved' : 'open' };
    if (action === 'assign') { patch.assignee = String(body.assigneeId || req.user.id); patch.assignee_name = String(body.assigneeName || req.user.name || req.user.id); }
    if (action === 'reopen') { patch.assignee = null; patch.assignee_name = null; }
    if (note !== undefined) patch.note = note;
    setQueueState(ctx, key, patch);
    if (kind === 'hlp') await syncHelpRequest(ctx, refId, { status: patch.status, assignee: patch.assignee ?? null, note: note ?? null });
    ctx.events.publish('ops', 'queue', { id: key, status: patch.status, by: req.user.id });
    await audit(ctx, req, `ops.queue.${action}`, { details: { id: key } });
    res.json({ ok: true, id: key, status: patch.status });
  });

  // ---------------- trips ----------------
  router.get('/trips/search', role(...SERVICE), (req, res) => res.json(reports.searchTrips(ctx, req.query || {})));
  router.get('/trips/:ref', role(...SERVICE), (req, res) => {
    const trip = ctx.trips.get(String(req.params.ref).toUpperCase(), req.user);
    const ids = trip.items.map((i) => i.id);
    const outcomes = ids.length ? ctx.db.all(`SELECT disruption_id, trip_item_id, outcome, notified_at, created_at FROM disruption_outcomes WHERE trip_item_id IN (${ids.map(() => '?').join(',')}) ORDER BY created_at`, ...ids) : [];
    const help = ctx.db.all('SELECT id, trip_item_id, reason, source, status, created_at FROM help_requests WHERE trip_id = (SELECT id FROM trips WHERE ref = ?) ORDER BY created_at', trip.ref);
    res.json({ ...trip, userId: ctx.trips.tripRow(trip.ref)?.user_id ?? null, disruptionOutcomes: outcomes, helpRequests: help });
  });

  // ---------------- book on behalf ----------------
  router.post('/book-on-behalf', role(...SERVICE), async (req, res) => {
    const { userId, email, tripRef, currency = 'AED' } = req.body || {};
    let target = null;
    if (tripRef) {
      const t = ctx.db.get('SELECT user_id FROM trips WHERE ref = ?', String(tripRef).toUpperCase());
      if (!t) throw notFound('Trip');
      target = (await findUser(ctx, { userId: t.user_id })) || { id: String(t.user_id), role: 'traveller', name: null };
    } else if (userId || email) {
      target = await findUser(ctx, { userId, email });
    } else throw validation('userId, email or tripRef is required');
    if (!target) throw notFound('Traveller');
    if (target.role && target.role !== 'traveller') throw validation('Can only book on behalf of a traveller account');
    const basketId = ctx.baskets.create(req.user, { currency, forUserId: target.id, tripRef: tripRef ? String(tripRef).toUpperCase() : undefined });
    await audit(ctx, req, 'ops.book_on_behalf', { subjectUserId: target.id, subjectRef: tripRef || null, details: { basketId } });
    ctx.events.publish('ops', 'book_on_behalf', { basketId, by: req.user.id });
    res.status(201).json({
      basketId, travellerId: target.id, travellerName: target.name,
      basket: await ctx.baskets.view(basketId, req.user),
      howTo: 'Use the normal basket endpoints with this basket id (POST /api/baskets/:id/items, /promo, /checkout). Staff may act on any basket.',
    });
  });
}

export default {
  name: 'ops',
  migrations,
  pricing: {
    markupMinor: (a, b) => pricing.markupMinor(a, b),
    promo: (a, b) => pricing.promo(a, b),
  },
  seed(ctx) { pricing.bind(ctx); pricing.seed(ctx); },
  init(ctx) {
    pricing.bind(ctx);
    // Seed defaults even on an existing DB created before the ops module existed (only if ops tables are empty).
    try {
      const empty = !ctx.db.get('SELECT 1 AS x FROM ops_markups LIMIT 1') && !ctx.db.get('SELECT 1 AS x FROM ops_promos LIMIT 1');
      if (empty) pricing.seed(ctx);
    } catch (e) { ctx.logger?.warn?.('ops seed on init failed', { error: e.message }); }
    supplierAdmin.applyPersisted(ctx);
    ctx.jobs?.every?.('ops.promo-release', 60_000, () => pricing.releaseStaleRedemptions(ctx));
    ctx.jobs?.every?.('ops.supplier-apply', 5_000, () => supplierAdmin.applyPersisted(ctx));
  },
  routes,
  // exposed for tests / other staff tooling
  _internals: { pricing, supplierAdmin, reports, listResources },
};
