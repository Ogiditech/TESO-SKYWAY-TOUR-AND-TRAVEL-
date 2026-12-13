// OWNED BY AGENT 1 — application factory. Wires db, modules, core services, routers and workers.
// Usage: const { app, ctx, close } = await createApp({ config: {...}, modules: {...} })
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { loadConfig } from './core/config.js';
import { createLogger } from './core/logger.js';
import { openDb, createTx, runMigrations, coreMigrations } from './core/db.js';
import { createMoney } from './core/money.js';
import { createCache } from './core/cache.js';
import { createSearch } from './core/search.js';
import { createSupplierRegistry, supplierSettings } from './core/supplierBase.js';
import { createJobs } from './core/jobs.js';
import { createEvents } from './core/events.js';
import { loadModules } from './core/registry.js';
import { fallbackSecurity, fallbackPayments, fallbackOps } from './core/fallbacks.js';
import { createBaskets, itemFromRow } from './core/basket.js';
import { createBooking } from './core/booking.js';
import { createTrips } from './core/trips.js';
import { createDisruptions } from './core/disruptions.js';
import { coreRouter } from './core/routes.js';
import { AppError, Codes } from './core/errors.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/**
 * @param {{config?:object, modules?:{products?:any[], payments?:any, security?:any, ops?:any}, seed?:boolean}} [options]
 */
export async function createApp(options = {}) {
  const config = loadConfig(options.config || {});
  Object.assign(supplierSettings, {
    delayMinMs: config.supplier.delayMinMs, delayMaxMs: config.supplier.delayMaxMs,
    failureRate: config.supplier.failureRate, timeoutMs: config.supplier.timeoutMs,
  });
  const logger = createLogger({ level: config.logLevel, file: config.logToFile ? path.join(config.dataDir, 'logs', 'app.log') : null });
  const db = openDb(config.dbPath);
  const tx = createTx(db);

  const loaded = await loadModules({ logger, overrides: options.modules || {} });
  // Partial modules are completed with safe fallbacks so a missing function never crashes the core.
  const security = { ...fallbackSecurity({ dataDir: config.dataDir, logger }), ...(loaded.security || {}) };
  const payments = { ...fallbackPayments(), ...(loaded.payments || {}) };
  const opsMod = loaded.ops || fallbackOps();
  const pricingImpl = { ...fallbackOps().pricing, ...(opsMod.pricing || {}) };

  const ctx = {
    config, db, tx, logger, now: () => Date.now(),
    money: createMoney(config),
    cache: createCache(),
    suppliers: createSupplierRegistry(),
    events: null, jobs: null, search: null,
    products: new Map(loaded.products.map((p) => [p.name, p])),
    payments, security, ops: opsMod,
    pricing: null, baskets: null, booking: null, trips: null, disruptions: null,
    moduleStatus: loaded.status,
    itemFromRow,
  };
  ctx.search = createSearch({ cache: ctx.cache, config, logger });
  ctx.events = createEvents({ db, logger, now: () => ctx.now() });
  ctx.jobs = createJobs({ db, tx, logger, config, now: () => ctx.now() });
  ctx.pricing = {
    markupMinor: (args) => { try { return Math.max(0, Math.round(pricingImpl.markupMinor(ctx, args) || 0)); } catch { return 0; } },
    promo: (args) => pricingImpl.promo(ctx, args),
  };
  ctx.baskets = createBaskets(ctx);
  ctx.trips = createTrips(ctx);
  ctx.booking = createBooking(ctx);
  ctx.disruptions = createDisruptions(ctx);
  ctx.suppliers.bind(ctx);
  ctx.jobs.bind(ctx);
  logger.setRedactor(security.redact);

  // ---- migrations ----
  runMigrations(db, tx, coreMigrations);
  const modulesInOrder = [['security', loaded.security], ['payments', loaded.payments], ['ops', loaded.ops], ...loaded.products.map((p) => [p.name, p])];
  for (const [name, mod] of modulesInOrder) {
    if (!mod?.migrations?.length) continue;
    try { runMigrations(db, tx, mod.migrations); } catch (e) {
      logger.error('module migration failed', { module: name, error: e.message });
      throw e; // a half-migrated schema is not safe to serve
    }
  }

  // ---- suppliers, jobs, init ----
  for (const p of loaded.products) for (const s of p.suppliers || []) ctx.suppliers.register(s);
  registerCoreJobs(ctx);
  for (const [name, mod] of modulesInOrder) {
    for (const [type, handler] of Object.entries(mod?.jobs || {})) {
      if (typeof handler === 'function') ctx.jobs.register(type, handler);
      else ctx.jobs.register(type, handler.handler, handler);
    }
    if (typeof mod?.init === 'function') {
      try { await mod.init(ctx); } catch (e) { logger.error('module init failed', { module: name, error: e.message }); }
    }
  }

  // ---- seed ----
  // Each module is seeded once (tracked in module_seeds), so a module added to an existing DB gets its data on
  // first boot. options.seed === true forces every seed (npm run seed); false disables seeding.
  if (options.seed === true || (options.seed !== false && config.seedOnStart)) {
    await seedAll(ctx, modulesInOrder, options.seedSize, { force: options.seed === true });
  }

  // ---- HTTP ----
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', 'loopback');
  app.use((_req, res, next) => {
    res.set({ 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer', 'X-Frame-Options': 'DENY',
      'Content-Security-Policy': "default-src 'self'; img-src 'self' data: https:; style-src 'self' 'unsafe-inline'; connect-src 'self'" });
    next();
  });
  app.use(express.json({ limit: '200kb' }));
  app.use(security.authenticate);
  app.use((req, _res, next) => { req.ctx = ctx; next(); });

  const api = express.Router();
  const mount = (prefix, mod, name) => {
    if (typeof mod?.routes !== 'function') return;
    const router = express.Router();
    try { mod.routes(router, ctx); api.use(prefix, router); } catch (e) { logger.error('module routes failed', { module: name, error: e.message }); }
  };
  mount('/auth', loaded.security, 'security');
  mount('/payments', loaded.payments, 'payments');
  mount('/ops', loaded.ops, 'ops');
  // Search endpoints of every product share one central limiter (products must not add their own).
  const searchLimiter = security.rateLimit({ name: 'search' });
  for (const p of loaded.products) api.get([`/${p.name}/search`, `/${p.name}/calendar`, `/${p.name}/suggest`], searchLimiter);
  for (const p of loaded.products) mount(`/${p.name}`, p, p.name);
  api.use(coreRouter(ctx));
  api.use((_req, _res, next) => next(new AppError(Codes.NOT_FOUND, 'API route not found', 404)));
  app.use('/api', api);

  app.use(express.static(path.join(ROOT, 'public'), { maxAge: '5m', extensions: ['html'] }));
  app.get('/{*rest}', (req, res, next) => {
    if (req.path.startsWith('/api/')) return next();
    // A missing asset (file with an extension) is a 404, not the SPA shell — broken links must stay visible.
    if (/\.[a-z0-9]{1,8}$/i.test(req.path)) return res.status(404).type('text/plain').send('Not found');
    res.sendFile(path.join(ROOT, 'public', 'index.html'), (err) => err && next());
  });

  // Single error handler — never echoes internal messages or PII.
  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, _next) => {
    if (typeof security.sanitizeError === 'function') {
      let out;
      try { out = security.sanitizeError(err); } catch { out = null; }
      if (out?.status) {
        if (out.status >= 500) logger.error('request failed', { method: req.method, path: req.path, code: err?.code, error: err?.message, stack: err?.stack });
        if (!res.headersSent) res.status(out.status).json(out.body);
        return;
      }
    }
    if (err?.type === 'entity.parse.failed') err = new AppError(Codes.VALIDATION, 'Malformed JSON body', 400);
    const status = err instanceof AppError ? err.status : (err?.status && err.status < 500 ? err.status : 500);
    if (status >= 500) logger.error('request failed', { method: req.method, path: req.path, code: err?.code, error: err?.message, stack: err?.stack });
    const body = err instanceof AppError
      ? { error: { code: err.code, message: err.message, ...(err.details ? { details: err.details } : {}) } }
      : { error: { code: status >= 500 ? 'INTERNAL' : 'BAD_REQUEST', message: status >= 500 ? 'Something went wrong' : 'Bad request' } };
    if (!res.headersSent) res.status(status).json(body);
  });

  // ---- workers ----
  if (config.startWorkers) startWorkers(ctx);

  async function close() {
    await ctx.jobs.stop();
    ctx.events.closeAll();
    for (const [, mod] of modulesInOrder) { try { await mod?.close?.(ctx); } catch { /* ignore */ } }
    try { db.close(); } catch { /* ignore */ }
    await logger.close();
  }

  logger.info('app ready', { products: [...ctx.products.keys()], modules: loaded.status });
  return { app, ctx, close };
}

function registerCoreJobs(ctx) {
  ctx.disruptions.register();
  // Retry a supplier cancel that failed during checkout rollback.
  ctx.jobs.register('core.cancelItem', async (c, { basketItemId, reason }) => {
    const item = itemFromRow(c.db.get('SELECT * FROM basket_items WHERE id = ?', basketItemId));
    if (!item) return;
    await c.products.get(item.product)?.cancelItem(c, { item, reason: `retry:${reason}` });
  }, { onDead: (c, p) => { c.trips.openHelp({ reason: `Supplier cancel failed for basket item ${p.basketItemId}`, source: 'system' }); } });
}

export function startWorkers(ctx) {
  ctx.jobs.start(ctx);
  ctx.jobs.every('basket.sweep', ctx.config.holdSweepMs, () => ctx.baskets.sweep());
  ctx.jobs.every('booking.recover', 30_000, () => ctx.booking.recover());
  ctx.booking.recover().catch((e) => ctx.logger.error('initial recovery failed', { error: e.message }));
}

export async function seedAll(ctx, modules, size = 'demo', { force = false } = {}) {
  for (const [name, mod] of modules) {
    if (typeof mod?.seed !== 'function') continue;
    if (!force && ctx.db.get('SELECT module FROM module_seeds WHERE module = ?', name)) continue;
    try {
      await mod.seed(ctx, { size });
      ctx.db.run('INSERT INTO module_seeds (module, seeded_at) VALUES (?, ?) ON CONFLICT(module) DO UPDATE SET seeded_at = excluded.seeded_at', name, Date.now());
      ctx.logger.info('seeded', { module: name });
    } catch (e) {
      ctx.logger.error('seed failed', { module: name, error: e.message });
    }
  }
}
