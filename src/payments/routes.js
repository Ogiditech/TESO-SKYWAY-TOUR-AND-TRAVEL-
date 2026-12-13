// OWNED BY AGENT 7 (Payments) — REST routes mounted at /api/payments.
// Auth: req.user = { id, role, name } is set by security.authenticate (app-level). Card data never appears in
// responses, error messages or logs: tokenize() errors are fixed strings and the body fields are wiped after use.
import { AppError, Codes } from '../core/errors.js';
import { queryLedger, summary, dubaiDayRange } from './ledger.js';
import { renderReceiptPdf } from './receipts.js';

const STAFF = new Set(['consultant', 'ops', 'finance', 'admin']);
const FINANCE = new Set(['finance', 'admin']);
const DASHBOARD = new Set(['finance', 'ops', 'admin']);

function needUser(req) {
  if (!req.user) throw new AppError(Codes.UNAUTHENTICATED, 'Login required', 401);
  return req.user;
}
function needRole(req, roles) {
  const u = needUser(req);
  if (!roles.has(u.role)) throw new AppError(Codes.FORBIDDEN, 'Not allowed', 403);
  return u;
}
function parseTime(v) {
  if (v == null || v === '') return undefined;
  if (/^\d+$/.test(String(v))) return Number(v);
  const t = Date.parse(String(v));
  if (Number.isNaN(t)) throw new AppError(Codes.VALIDATION, 'Invalid date', 400);
  return t;
}

/**
 * @param {import('express').Router} router
 * @param {any} ctx
 * @param {any} provider
 */
export function mountRoutes(router, ctx, provider) {
  const q = provider._q;
  const limiter = (() => {
    try { return ctx?.security?.rateLimit?.({ name: 'payments-tokenize', windowMs: 60_000, max: 30 }); } catch { return null; }
  })();
  const pass = (_req, _res, next) => next();

  router.get('/health', (_req, res) => res.json(provider.health()));

  // ---- card tokenization (browser → here; the core only ever sees the token) ----
  router.post('/tokenize', limiter || pass, async (req, res) => {
    const user = needUser(req);
    const b = req.body || {};
    const input = { cardNumber: b.cardNumber, expMonth: b.expMonth, expYear: b.expYear, cvc: b.cvc, holder: b.holder };
    // Wipe sensitive fields from the request object so no later middleware/error handler can see them.
    if (req.body && typeof req.body === 'object') { delete req.body.cardNumber; delete req.body.cvc; delete req.body.number; }
    try {
      const r = await provider.tokenize({ ...input, userId: user.id });
      res.status(201).json(r);
    } catch (e) {
      if (e instanceof AppError) throw new AppError(e.code, e.message, e.status, e.details && { field: e.details.field });
      ctx.logger?.error('tokenize failed', { code: e?.code });
      throw new AppError('TOKENIZE_FAILED', 'Card could not be verified', 400);
    } finally {
      input.cardNumber = undefined; input.cvc = undefined;
    }
  });

  // ---- receipts ----
  router.get('/receipts', (req, res) => {
    const u = needUser(req);
    const who = req.query.userId && FINANCE.has(u.role) ? String(req.query.userId) : String(u.id);
    res.json({ receipts: q.receiptsFor(who, { limit: req.query.limit }) });
  });

  router.get('/receipts/:id', (req, res) => {
    const u = needUser(req);
    let id = String(req.params.id);
    const wantPdf = id.endsWith('.pdf') || req.query.format === 'pdf';
    if (id.endsWith('.pdf')) id = id.slice(0, -4);
    const r = q.receiptById(id);
    if (!r) throw new AppError(Codes.NOT_FOUND, 'Receipt not found', 404);
    if (String(r.userId) !== String(u.id) && !FINANCE.has(u.role)) throw new AppError(Codes.NOT_FOUND, 'Receipt not found', 404);
    if (!wantPdf) return res.json(r);
    const buf = renderReceiptPdf(r, { vatRate: ctx.config?.vatRate ?? 0.05 });
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="${r.number}.pdf"`);
    res.setHeader('Cache-Control', 'private, no-store');
    res.setHeader('Content-Length', String(buf.length));
    res.end(buf);
  });

  // ---- charges (owner or finance) ----
  router.get('/charges/:id', (req, res) => {
    const u = needUser(req);
    const c = q.chargeById(String(req.params.id));
    if (!c || (String(c.userId) !== String(u.id) && !FINANCE.has(u.role))) throw new AppError(Codes.NOT_FOUND, 'Charge not found', 404);
    res.json({ charge: c, refunds: q.refundsOf(c.chargeId) });
  });

  // ---- cruise final payment schedules ----
  router.get('/schedules', (req, res) => {
    const u = needUser(req);
    res.json({ schedules: STAFF.has(u.role) && req.query.all ? q.allSchedules() : q.schedulesFor(u.id) });
  });

  // ---- change fees / fare differences ----
  router.post('/adjustments', async (req, res) => {
    const u = needUser(req);
    const b = req.body || {};
    const idempotencyKey = b.idempotencyKey || req.get('Idempotency-Key');
    if (!idempotencyKey) throw new AppError(Codes.IDEMPOTENCY_KEY_REQUIRED, 'idempotencyKey (or Idempotency-Key header) required', 400);
    const amount = Number(b.amountAedMinor);
    const r = await provider.adjust({ idempotencyKey: String(idempotencyKey), tripRef: b.tripRef, itemId: b.itemId, kind: b.kind,
      amountAedMinor: Number.isInteger(amount) ? amount : NaN, actor: u, description: typeof b.description === 'string' ? b.description.slice(0, 120) : undefined });
    res.status(r.status === 'failed' ? 402 : 201).json(r);
  });

  // ---- finance ----
  router.get('/ledger', (req, res) => {
    needRole(req, FINANCE);
    let { from, to } = { from: parseTime(req.query.from), to: parseTime(req.query.to) };
    if (req.query.day) ({ from, to } = dubaiDayRange(String(req.query.day)));
    res.json(queryLedger(q.db(), { from, to, kind: req.query.kind, account: req.query.account, currency: req.query.currency, userId: req.query.userId,
      checkoutId: req.query.checkoutId, chargeId: req.query.chargeId, entryId: req.query.entryId, limit: req.query.limit, offset: req.query.offset }));
  });

  router.get('/summary', (req, res) => {
    needRole(req, DASHBOARD);
    const range = dubaiDayRange(req.query.day ? String(req.query.day) : undefined, ctx.now ? ctx.now() : Date.now());
    res.json({ day: range.day, timezone: 'Asia/Dubai', from: range.from, to: range.to, ...summary(q.db(), range) });
  });

  // ---- fault injection (QA): admin, or SKYWAY_TEST_HOOKS=1 ----
  router.post('/testkit/down', (req, res) => {
    if (!ctx.config?.testHooks) needRole(req, new Set(['admin']));
    const down = req.body?.down !== false;
    res.json(provider.testkit.setDown(down));
  });
  router.get('/testkit/checkouts/:id/charges', (req, res) => {
    if (!ctx.config?.testHooks) needRole(req, FINANCE);
    res.json({ checkoutId: req.params.id, charges: provider.testkit.chargesForCheckout(req.params.id) });
  });
}
