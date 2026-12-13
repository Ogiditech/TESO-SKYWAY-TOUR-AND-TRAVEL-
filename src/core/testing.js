// OWNED BY AGENT 1 — test doubles AND reference implementations of the module contracts.
// Product agents: createFakeProduct() is the smallest correct ProductPlugin (atomic holds, conditional
// confirm, idempotent release/cancel). Copy its patterns. QA: use these to isolate the core in tests.
import { AppError, Codes } from './errors.js';
import { MockSupplier } from './supplierBase.js';
import { newId } from './ids.js';
import { defaultRedact } from './logger.js';
import { createAesGcm } from './fallbacks.js';

/**
 * A complete product plugin over a tiny "units" inventory table (fake_units: id, capacity, held, sold).
 * @param {{name?:string, units?:{id:string, capacity:number, priceMinor:number}[]}} [opts]
 */
export function createFakeProduct({ name = 'fake', units = [{ id: 'U1', capacity: 5, priceMinor: 10000 }] } = {}) {
  const t = `${name.replace(/-/g, '_')}_units`;
  const h = `${name.replace(/-/g, '_')}_holds`;
  const supplier = new MockSupplier({ name: `${name}-supplier`, product: name });

  return {
    name,
    label: { en: name },
    suppliers: [supplier],
    supplier,
    migrations: [{
      id: `${name}-001-init`,
      up(db) {
        db.exec(`CREATE TABLE ${t} (id TEXT PRIMARY KEY, capacity INTEGER NOT NULL, held INTEGER NOT NULL DEFAULT 0, sold INTEGER NOT NULL DEFAULT 0, price_minor INTEGER NOT NULL,
                   CHECK (held >= 0 AND sold >= 0 AND held + sold <= capacity));
                 CREATE TABLE ${h} (hold_ref TEXT PRIMARY KEY, unit_id TEXT NOT NULL, status TEXT NOT NULL, expires_at INTEGER NOT NULL, supplier_ref TEXT);`);
      },
    }],
    seed(ctx) {
      for (const u of units) ctx.db.run(`INSERT OR IGNORE INTO ${t} (id, capacity, price_minor) VALUES (?, ?, ?)`, u.id, u.capacity, u.priceMinor);
    },
    routes(router, ctx) {
      router.get('/search', async (req, res) => {
        const r = await ctx.search.fanOut({ key: `${name}:${JSON.stringify(req.query)}`, suppliers: [supplier], query: req.query });
        res.json({ ...r, results: ctx.db.all(`SELECT id, capacity - held - sold AS available, price_minor AS priceMinor FROM ${t}`) });
      });
    },
    async holdItem(ctx, { params, expiresAt }) {
      const unitId = params.unitId;
      const holdRef = newId('fh');
      const price = ctx.tx((db) => {
        const u = db.get(`SELECT * FROM ${t} WHERE id = ?`, unitId);
        if (!u) throw new AppError(Codes.NOT_FOUND, 'Unit not found', 404);
        const r = db.run(`UPDATE ${t} SET held = held + 1 WHERE id = ? AND held + sold < capacity`, unitId);
        if (r.changes !== 1) throw new AppError(Codes.SOLD_OUT, 'Sold out', 409);
        db.run(`INSERT INTO ${h} (hold_ref, unit_id, status, expires_at) VALUES (?, ?, 'held', ?)`, holdRef, unitId, expiresAt);
        return u.price_minor + ctx.pricing.markupMinor({ product: name, baseMinor: u.price_minor, meta: { unitId } });
      });
      try {
        await supplier.hold({ holdRef });
      } catch (e) {
        ctx.tx((db) => { // give the unit back
          if (db.run(`UPDATE ${h} SET status = 'released' WHERE hold_ref = ? AND status = 'held'`, holdRef).changes) db.run(`UPDATE ${t} SET held = held - 1 WHERE id = ?`, unitId);
        });
        throw e;
      }
      return { holdRef, supplier: supplier.name, priceMinor: price, title: `${name} ${unitId}`, summary: { unitId }, startAt: null, endAt: null };
    },
    async extendHold(ctx, { item, expiresAt }) {
      const r = ctx.db.run(`UPDATE ${h} SET expires_at = ? WHERE hold_ref = ? AND status = 'held'`, expiresAt, item.holdRef);
      if (r.changes !== 1) throw new AppError(Codes.HOLD_EXPIRED, 'Hold no longer active', 409);
    },
    async releaseHold(ctx, { item }) {
      ctx.tx((db) => {
        const hold = db.get(`SELECT * FROM ${h} WHERE hold_ref = ?`, item.holdRef);
        if (hold && db.run(`UPDATE ${h} SET status = 'released' WHERE hold_ref = ? AND status = 'held'`, item.holdRef).changes) {
          db.run(`UPDATE ${t} SET held = held - 1 WHERE id = ?`, hold.unit_id);
        }
      });
      supplier.cancel(item.holdRef).catch(() => {});
    },
    async confirmItem(ctx, { item }) {
      const existing = ctx.db.get(`SELECT * FROM ${h} WHERE hold_ref = ?`, item.holdRef);
      if (existing?.status === 'sold') return { supplierRef: existing.supplier_ref, documents: [{ type: 'voucher', number: existing.supplier_ref }] };
      const { supplierRef } = await supplier.confirm(item.holdRef);
      ctx.tx((db) => {
        const r = db.run(`UPDATE ${h} SET status = 'sold', supplier_ref = ? WHERE hold_ref = ? AND status = 'held'`, supplierRef, item.holdRef);
        if (r.changes !== 1) throw new AppError(Codes.HOLD_EXPIRED, 'Hold no longer active', 409);
        db.run(`UPDATE ${t} SET held = held - 1, sold = sold + 1 WHERE id = ?`, existing.unit_id);
      });
      return { supplierRef, documents: [{ type: 'voucher', number: supplierRef, title: `${name} voucher` }] };
    },
    async cancelItem(ctx, { item }) {
      await supplier.cancel(item.supplierRef || item.holdRef);
      ctx.tx((db) => {
        const hold = db.get(`SELECT * FROM ${h} WHERE hold_ref = ?`, item.holdRef);
        if (hold && db.run(`UPDATE ${h} SET status = 'cancelled' WHERE hold_ref = ? AND status = 'sold'`, item.holdRef).changes) {
          db.run(`UPDATE ${t} SET sold = sold - 1 WHERE id = ?`, hold.unit_id);
        }
      });
      return { refundableMinor: item.priceMinor + (item.feeMinor || 0) + (item.vatMinor || 0) };
    },
    async listAffected(ctx, event) {
      return ctx.db.all(`SELECT ti.id FROM trip_items ti JOIN ${h} hh ON hh.hold_ref = ti.hold_ref WHERE ti.product = ? AND hh.unit_id = ? AND ti.status IN ('confirmed','rebooked')`,
        name, event.resource.unitId).map((r) => r.id);
    },
    async handleDisruption(_ctx, { items }) {
      return items.map((it) => ({ itemId: it.id, outcome: 'refund_offered', message: 'Unit withdrawn by supplier' }));
    },
    async shiftDates(_ctx, { item, deltaMs }) {
      return { startAt: item.startAt != null ? item.startAt + deltaMs : null, endAt: item.endAt != null ? item.endAt + deltaMs : null, message: 'shifted' };
    },
    testkit: {
      stock: (ctx, unitId) => ctx.db.get(`SELECT * FROM ${t} WHERE id = ?`, unitId),
    },
  };
}

/** Idempotent in-memory payments provider with a kill switch. Records every call for assertions. */
export function createFakePayments() {
  const charges = new Map();
  const refunds = new Map();
  const schedules = new Map();
  const state = { down: false, declineNext: 0, chargeCalls: 0 };
  return {
    name: 'fake-payments',
    state, charges, refunds, schedules,
    async scheduleFinalPayment(req) {
      if (!schedules.has(req.idempotencyKey)) schedules.set(req.idempotencyKey, { scheduleId: newId('sch'), status: 'scheduled', ...req });
      return schedules.get(req.idempotencyKey);
    },
    async cancelFinalPayment({ tripItemId }) {
      let n = 0;
      for (const s of schedules.values()) if (s.tripItemId === tripItemId && s.status === 'scheduled') { s.status = 'cancelled'; n++; }
      return { cancelled: n };
    },
    async rescheduleFinalPayment({ tripItemId, dueAt, amountAedMinor }) {
      for (const s of schedules.values()) if (s.tripItemId === tripItemId && s.status === 'scheduled') Object.assign(s, { dueAt, amountAedMinor });
      return { ok: true };
    },
    setDown(v = true) { state.down = v; },
    async tokenize({ cardNumber }) { return { token: `tok_${String(cardNumber).slice(-4)}_${newId('x')}`, brand: 'visa', last4: String(cardNumber).slice(-4) }; },
    async charge(req) {
      state.chargeCalls++;
      if (charges.has(req.idempotencyKey)) return charges.get(req.idempotencyKey);
      if (state.down) throw new AppError(Codes.PAYMENTS_UNAVAILABLE, 'Payment provider down', 503);
      const declined = state.declineNext > 0 && state.declineNext--;
      const c = { chargeId: newId('ch'), status: declined ? 'failed' : 'succeeded', currency: req.currency, amountMinor: req.amountMinor, amountAedMinor: req.amountAedMinor, failureReason: declined ? 'card_declined' : undefined, lines: req.lines };
      charges.set(req.idempotencyKey, c);
      return c;
    },
    async getCharge(key) { return charges.get(key) || null; },
    async refund(req) {
      if (refunds.has(req.idempotencyKey)) return refunds.get(req.idempotencyKey);
      const r = { refundId: newId('rf'), status: 'succeeded', ...req };
      refunds.set(req.idempotencyKey, r);
      return r;
    },
    health() { return { up: !state.down }; },
  };
}

/**
 * Header-based test security: `X-Test-User: <id>:<role>`. NEVER use outside tests.
 * @param {string} dataDir
 */
export function createFakeSecurity(dataDir) {
  const aes = createAesGcm(dataDir);
  const audits = [];
  const deny = (status, code) => Object.assign(new AppError(code, code === Codes.FORBIDDEN ? 'Not allowed' : 'Login required', status));
  return {
    name: 'fake-security',
    audits,
    authenticate(req, _res, next) {
      const h = req.get('X-Test-User');
      if (h) { const [id, role = 'traveller'] = h.split(':'); req.user = { id, role, name: id }; }
      next();
    },
    requireAuth: (req, _res, next) => next(req.user ? undefined : deny(401, Codes.UNAUTHENTICATED)),
    requireRole: (...roles) => (req, _res, next) => next(!req.user ? deny(401, Codes.UNAUTHENTICATED) : (roles.includes(req.user.role) || req.user.role === 'admin') ? undefined : deny(403, Codes.FORBIDDEN)),
    rateLimit: () => (_req, _res, next) => next(),
    encrypt: aes.encrypt,
    decrypt: aes.decrypt,
    mask: (v) => `${String(v).slice(0, 1)}****${String(v).slice(-2)}`,
    redact: defaultRedact,
    async audit(_ctx, e) { audits.push(e); },
    canViewPII: (user, subject) => String(user.id) === String(subject) || ['consultant', 'admin'].includes(user.role),
  };
}
