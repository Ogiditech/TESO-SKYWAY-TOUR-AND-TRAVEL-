// OWNED BY AGENT 9 (Operations) — markups (in-memory cache, called on every search result) and promo codes.
import { AppError, Codes, validation, notFound } from '../core/errors.js';
import { newId } from '../core/ids.js';

export const PRODUCTS = ['flights', 'hotels', 'cars', 'cruises'];
export const SCOPES = ['default', 'supplier', 'destination', 'route'];

const norm = (s) => String(s ?? '').trim().toUpperCase();

/** Default rules seeded on a fresh DB. */
export const DEFAULT_MARKUPS = [
  { product: 'flights', scope: 'default', match: '', percent: 6, note: 'Default flight markup' },
  { product: 'flights', scope: 'route', match: 'DXB-LHR', percent: 8, note: 'Dubai–London peak route' },
  { product: 'flights', scope: 'route', match: 'DXB-JFK', percent: 7 },
  { product: 'hotels', scope: 'default', match: '', percent: 10 },
  { product: 'hotels', scope: 'destination', match: 'DUBAI', percent: 12 },
  { product: 'cars', scope: 'default', match: '', percent: 8 },
  { product: 'cruises', scope: 'default', match: '', percent: 7 },
];

export const DEFAULT_PROMOS = [
  { code: 'HOLIDAY10', kind: 'percent', value: 10, label: 'Holiday sale 10% off', products: [], minSpendMinor: 0, maxDiscountMinor: 100000, usageLimit: 1000 },
  { code: 'WELCOME50', kind: 'fixed', value: 5000, label: 'AED 50 welcome discount', products: [], minSpendMinor: 50000, usageLimit: 500 },
  { code: 'CRUISE5', kind: 'percent', value: 5, label: '5% off cruises', products: ['cruises'], minSpendMinor: 0, usageLimit: null },
];

/**
 * Pricing engine bound to a ctx (set at init). Functions accept either (ctx, args) or (args) because the core
 * may wrap the hooks as ctx.pricing.markupMinor(args).
 */
export function createPricing() {
  let bound = null;
  /** product -> { default: rule|null, route: Map, destination: Map, supplier: Map } */
  let cache = null;

  const pick = (a, b) => (b === undefined ? [bound, a] : [a && a.db ? a : bound, b]);

  function bind(ctx) { bound = ctx; cache = null; }

  function load(ctx) {
    const c = new Map();
    let rows = [];
    try { rows = ctx.db.all('SELECT * FROM ops_markups'); } catch { rows = []; }
    for (const r of rows) {
      if (!c.has(r.product)) c.set(r.product, { default: null, route: new Map(), destination: new Map(), supplier: new Map() });
      const e = c.get(r.product);
      const rule = { percent: r.percent, fixedMinor: r.fixed_minor };
      if (r.scope === 'default') e.default = rule; else e[r.scope]?.set(norm(r.match), rule);
    }
    cache = c;
    return c;
  }

  function invalidate() { cache = null; }

  /** Find the most specific rule: route > destination > supplier > product default. */
  function ruleFor(ctx, product, meta = {}) {
    const c = cache || load(ctx);
    const e = c.get(product);
    if (!e) return null;
    const m = meta || {};
    if (e.route.size) {
      const o = m.origin ?? m.from ?? m.departurePort ?? m.pickup;
      const d = m.destination ?? m.to ?? m.dropoff;
      const keys = [m.route, o && d ? `${o}-${d}` : null].filter(Boolean).map(norm);
      for (const k of keys) if (e.route.has(k)) return e.route.get(k);
    }
    if (e.destination.size) {
      const keys = [m.destination, m.to, m.city, m.cityCode, m.country, m.port, m.region].filter(Boolean).map(norm);
      for (const k of keys) if (e.destination.has(k)) return e.destination.get(k);
    }
    if (e.supplier.size && m.supplier) {
      const k = norm(m.supplier);
      if (e.supplier.has(k)) return e.supplier.get(k);
    }
    return e.default;
  }

  /** Markup in AED minor for a base price. Synchronous and O(1): safe on every search result. */
  function markupMinor(a, b) {
    const [ctx, args] = pick(a, b);
    const { product, baseMinor, meta } = args || {};
    if (!ctx || !Number.isFinite(baseMinor) || baseMinor <= 0) return 0;
    const r = ruleFor(ctx, product, meta);
    if (!r) return 0;
    return Math.max(0, Math.round((baseMinor * r.percent) / 100) + (r.fixedMinor | 0));
  }

  /** Estimate markup already included in a sold price (for margin reports). */
  function markupIncluded(ctx, { product, priceMinor, meta }) {
    const r = ruleFor(ctx, product, meta);
    if (!r || !priceMinor) return 0;
    const base = (priceMinor - (r.fixedMinor | 0)) / (1 + r.percent / 100);
    return Math.max(0, Math.round(priceMinor - base));
  }

  // ---------------- markup admin ----------------
  function listMarkups(ctx) {
    return ctx.db.all('SELECT * FROM ops_markups ORDER BY product, CASE scope WHEN \'default\' THEN 0 ELSE 1 END, scope, match')
      .map((r) => ({ id: r.id, product: r.product, scope: r.scope, match: r.match, percent: r.percent, fixedMinor: r.fixed_minor, note: r.note, updatedBy: r.updated_by, updatedAt: r.updated_at }));
  }

  function cleanRule(r) {
    const product = String(r.product || '').toLowerCase();
    if (!/^[a-z][a-z0-9_-]{0,30}$/.test(product)) throw validation('product is required');
    const scope = String(r.scope || 'default');
    if (!SCOPES.includes(scope)) throw validation(`scope must be one of ${SCOPES.join(', ')}`);
    const match = scope === 'default' ? '' : norm(r.match);
    if (scope !== 'default' && !match) throw validation('match is required for non-default scope');
    const percent = Number(r.percent ?? 0);
    if (!Number.isFinite(percent) || percent < 0 || percent > 100) throw validation('percent must be between 0 and 100');
    const fixedMinor = Math.trunc(Number(r.fixedMinor ?? 0));
    if (!Number.isFinite(fixedMinor) || fixedMinor < 0) throw validation('fixedMinor must be >= 0');
    return { product, scope, match, percent, fixedMinor, note: r.note ? String(r.note).slice(0, 200) : null };
  }

  function upsertMarkup(ctx, r, actor) {
    const c = cleanRule(r);
    ctx.db.run(`INSERT INTO ops_markups (id, product, scope, match, percent, fixed_minor, note, updated_by, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT(product, scope, match) DO UPDATE SET percent = excluded.percent, fixed_minor = excluded.fixed_minor,
                note = COALESCE(excluded.note, ops_markups.note), updated_by = excluded.updated_by, updated_at = excluded.updated_at`,
    newId('mkp'), c.product, c.scope, c.match, c.percent, c.fixedMinor, c.note, actor ?? null, ctx.now());
    invalidate();
    return c;
  }

  function replaceMarkups(ctx, rules, actor) {
    if (!Array.isArray(rules)) throw validation('rules must be an array');
    const clean = rules.map(cleanRule);
    ctx.tx(() => {
      ctx.db.run('DELETE FROM ops_markups');
      for (const c of clean) {
        ctx.db.run(`INSERT INTO ops_markups (id, product, scope, match, percent, fixed_minor, note, updated_by, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
                    ON CONFLICT(product, scope, match) DO UPDATE SET percent = excluded.percent, fixed_minor = excluded.fixed_minor`,
        newId('mkp'), c.product, c.scope, c.match, c.percent, c.fixedMinor, c.note, actor ?? null, ctx.now());
      }
    });
    invalidate();
  }

  function deleteMarkup(ctx, id) {
    const n = ctx.db.run('DELETE FROM ops_markups WHERE id = ?', id).changes;
    invalidate();
    if (!n) throw notFound('Markup rule');
  }

  // ---------------- promos ----------------
  function promoFromRow(r) {
    return { code: r.code, kind: r.kind, value: r.value, label: r.label, products: JSON.parse(r.products_json || '[]'), minSpendMinor: r.min_spend_minor,
      maxDiscountMinor: r.max_discount_minor, validFrom: r.valid_from, validTo: r.valid_to, usageLimit: r.usage_limit, usedCount: r.used_count,
      active: !!r.active, createdAt: r.created_at, updatedAt: r.updated_at };
  }

  function listPromos(ctx) { return ctx.db.all('SELECT * FROM ops_promos ORDER BY created_at DESC').map(promoFromRow); }
  function getPromo(ctx, code) { const r = ctx.db.get('SELECT * FROM ops_promos WHERE code = ?', norm(code)); return r ? promoFromRow(r) : null; }

  function cleanPromo(p, partial = false, existing = null) {
    const o = { ...(existing || {}), ...p };
    const code = norm(o.code);
    if (!/^[A-Z0-9_-]{3,32}$/.test(code)) throw validation('code must be 3–32 letters/digits');
    if (!['percent', 'fixed'].includes(o.kind)) throw validation('kind must be percent or fixed');
    const value = Number(o.value);
    if (!Number.isFinite(value) || value <= 0) throw validation('value must be > 0');
    if (o.kind === 'percent' && value > 100) throw validation('percent must be <= 100');
    const products = Array.isArray(o.products) ? o.products.map((x) => String(x).toLowerCase()).filter(Boolean) : [];
    const int = (v) => (v === null || v === undefined || v === '' ? null : Math.trunc(Number(v)));
    const t = (v) => (v === null || v === undefined || v === '' ? null : (typeof v === 'number' ? v : Date.parse(v)));
    const out = { code, kind: o.kind, value: o.kind === 'fixed' ? Math.trunc(value) : value, label: o.label ? String(o.label).slice(0, 80) : null, products,
      minSpendMinor: int(o.minSpendMinor) ?? 0, maxDiscountMinor: int(o.maxDiscountMinor), validFrom: t(o.validFrom), validTo: t(o.validTo),
      usageLimit: int(o.usageLimit), active: o.active === undefined ? true : !!o.active };
    for (const k of ['validFrom', 'validTo']) if (out[k] !== null && !Number.isFinite(out[k])) throw validation(`${k} is not a valid date`);
    if (out.usageLimit !== null && out.usageLimit < 0) throw validation('usageLimit must be >= 0');
    void partial;
    return out;
  }

  function createPromo(ctx, p) {
    const c = cleanPromo(p);
    const t = ctx.now();
    try {
      ctx.db.run(`INSERT INTO ops_promos (code, kind, value, label, products_json, min_spend_minor, max_discount_minor, valid_from, valid_to, usage_limit, active, created_at, updated_at)
                  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      c.code, c.kind, c.value, c.label, JSON.stringify(c.products), c.minSpendMinor, c.maxDiscountMinor, c.validFrom, c.validTo, c.usageLimit, c.active ? 1 : 0, t, t);
    } catch (e) {
      if (/UNIQUE|PRIMARY/i.test(e.message)) throw new AppError(Codes.CONFLICT, 'Promo code already exists', 409);
      throw e;
    }
    return getPromo(ctx, c.code);
  }

  function updatePromo(ctx, code, p) {
    const ex = getPromo(ctx, code);
    if (!ex) throw notFound('Promo code');
    const c = cleanPromo({ ...p, code: ex.code }, true, ex);
    ctx.db.run(`UPDATE ops_promos SET kind = ?, value = ?, label = ?, products_json = ?, min_spend_minor = ?, max_discount_minor = ?, valid_from = ?, valid_to = ?,
                usage_limit = ?, active = ?, updated_at = ? WHERE code = ?`,
    c.kind, c.value, c.label, JSON.stringify(c.products), c.minSpendMinor, c.maxDiscountMinor, c.validFrom, c.validTo, c.usageLimit, c.active ? 1 : 0, ctx.now(), ex.code);
    return getPromo(ctx, ex.code);
  }

  function deletePromo(ctx, code) {
    // Soft-delete keeps existing redemptions/history consistent.
    const n = ctx.db.run('UPDATE ops_promos SET active = 0, updated_at = ? WHERE code = ?', ctx.now(), norm(code)).changes;
    if (!n) throw notFound('Promo code');
  }

  /** Discount computed for a promo against basket items (no side effects). */
  function computeDiscount(p, items, t) {
    if (!p.active) return null;
    if (p.validFrom && t < p.validFrom) return null;
    if (p.validTo && t > p.validTo) return null;
    const eligible = (items || []).filter((i) => !p.products.length || p.products.includes(i.product));
    const base = eligible.reduce((a, i) => a + (i.priceMinor | 0), 0);
    if (base <= 0 || base < p.minSpendMinor) return null;
    let d = p.kind === 'percent' ? Math.round((base * p.value) / 100) : Math.min(p.value, base);
    if (p.maxDiscountMinor != null) d = Math.min(d, p.maxDiscountMinor);
    return d > 0 ? d : null;
  }

  /**
   * ops.pricing.promo hook. Reserves one usage per (code, basket) atomically: the UPDATE only succeeds while
   * used_count < usage_limit, so the limit holds under concurrent baskets.
   */
  async function promo(a, b) {
    const [ctx, args] = pick(a, b);
    const { code, basket } = args || {};
    if (!ctx || !code) return null;
    const p = getPromo(ctx, code);
    if (!p) return null;
    const discountMinor = computeDiscount(p, basket?.items, ctx.now());
    if (!discountMinor) return null;
    const label = p.label || p.code;
    if (!basket?.id) return { discountMinor, label };
    const ok = ctx.tx((db) => {
      const ex = db.get('SELECT id, released_at FROM ops_promo_redemptions WHERE code = ? AND basket_id = ?', p.code, basket.id);
      if (ex && ex.released_at == null) {
        db.run('UPDATE ops_promo_redemptions SET discount_minor = ? WHERE id = ?', discountMinor, ex.id);
        return true;
      }
      const u = db.run('UPDATE ops_promos SET used_count = used_count + 1 WHERE code = ? AND (usage_limit IS NULL OR used_count < usage_limit)', p.code);
      if (u.changes !== 1) return false;
      if (ex) db.run('UPDATE ops_promo_redemptions SET released_at = NULL, discount_minor = ?, created_at = ? WHERE id = ?', discountMinor, ctx.now(), ex.id);
      else {
        db.run('INSERT INTO ops_promo_redemptions (id, code, basket_id, user_id, discount_minor, created_at) VALUES (?, ?, ?, ?, ?, ?)',
          newId('prd'), p.code, basket.id, basket.userId ?? null, discountMinor, ctx.now());
      }
      return true;
    });
    return ok ? { discountMinor, label } : null;
  }

  /** Give back usages held by baskets that expired, failed or switched to another code. */
  function releaseStaleRedemptions(ctx) {
    let rows = [];
    try {
      rows = ctx.db.all(`SELECT r.id, r.code FROM ops_promo_redemptions r JOIN baskets b ON b.id = r.basket_id
                         WHERE r.released_at IS NULL AND (b.status IN ('expired','failed') OR (b.status = 'open' AND (b.promo_code IS NULL OR UPPER(b.promo_code) <> r.code)))
                         LIMIT 500`);
    } catch { return 0; }
    let n = 0;
    for (const r of rows) {
      ctx.tx((db) => {
        const u = db.run('UPDATE ops_promo_redemptions SET released_at = ? WHERE id = ? AND released_at IS NULL', ctx.now(), r.id);
        if (u.changes === 1) { db.run('UPDATE ops_promos SET used_count = MAX(0, used_count - 1) WHERE code = ?', r.code); n++; }
      });
    }
    return n;
  }

  function seed(ctx) {
    const t = ctx.now();
    if (!ctx.db.get('SELECT 1 AS x FROM ops_markups LIMIT 1')) {
      for (const r of DEFAULT_MARKUPS) upsertMarkup(ctx, r, 'seed');
    }
    for (const p of DEFAULT_PROMOS) {
      if (getPromo(ctx, p.code)) continue;
      const c = cleanPromo({ ...p, validFrom: t - 86_400_000, validTo: t + 365 * 86_400_000 });
      ctx.db.run(`INSERT INTO ops_promos (code, kind, value, label, products_json, min_spend_minor, max_discount_minor, valid_from, valid_to, usage_limit, active, created_at, updated_at)
                  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`,
      c.code, c.kind, c.value, c.label, JSON.stringify(c.products), c.minSpendMinor, c.maxDiscountMinor, c.validFrom, c.validTo, c.usageLimit, t, t);
    }
    invalidate();
  }

  return { bind, markupMinor, markupIncluded, ruleFor, invalidate, listMarkups, upsertMarkup, replaceMarkups, deleteMarkup,
    listPromos, getPromo, createPromo, updatePromo, deletePromo, promo, computeDiscount, releaseStaleRedemptions, seed };
}
