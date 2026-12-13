// OWNED BY AGENT 10 (QA) — HARD RULE 3: search results within 3 s even when a supplier is slow (holiday sale).
// Full 10,000-search / 1,000-booking proof: scripts/loadtest/holiday-sale.js (npm run loadtest). This file proves the
// mechanism per product: deadline fan-out (partial:true), caching, late-answer merge, request coalescing, rate limits.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { bootApp, client, recordMetric, sleep, pool, REAL, QUIET } from './helpers/app.js';
import { searchPath, PRODUCTS, percentile } from './helpers/queries.js';
import { supplierSettings } from '../src/core/supplierBase.js';

const LIMIT_MS = 3000;
let A, call, ip = 0, metrics = {};
const nextIp = () => `10.${(++ip >> 16) & 255}.${(ip >> 8) & 255}.${ip & 255}`;
const timed = async (p, headers = {}) => {
  const t = performance.now();
  const r = await call('GET', p, { headers: { 'x-forwarded-for': nextIp(), ...headers } });
  return { ...r, ms: performance.now() - t };
};
const searchCalls = (s) => { const o = s.stats().byOp?.search; return typeof o === 'number' ? o : (o?.calls ?? 0); };

before(async () => { A = await bootApp({ prefix: 'skyway-r3-' }); call = client(A.base); });
after(async () => { recordMetric('rule3', 'search-mechanism', metrics); await A?.close(); });

test('one supplier per product slowed to 4 s → results within 3 s with partial:true; late answers merged into the cache', { timeout: 30_000 }, async () => {
  const out = {};
  await Promise.all(PRODUCTS.map(async (product) => {
    const sups = A.ctx.suppliers.byProduct(product);
    assert.ok(sups.length >= 2, `${product} has several suppliers`);
    const slow = sups[0];
    slow.setFault({ mode: 'slow', ops: ['search'], delayMs: 4000 });
    try {
      const p = searchPath(product, 0, { offsetDays: 1 });
      const r = await timed(p);
      assert.equal(r.status, 200, `${product} search ok (${r.text.slice(0, 120)})`);
      assert.ok(r.ms < LIMIT_MS, `${product} answered in ${Math.round(r.ms)} ms (< 3000)`);
      assert.equal(r.body.partial, true, `${product} marks the answer partial`);
      assert.ok(r.body.suppliersFailed.includes(slow.name), `${product} names the slow supplier`);
      // Cached right away: an identical search is instant.
      const again = await timed(p);
      assert.ok(again.ms < 300, `${product} cached repeat in ${Math.round(again.ms)} ms`);
      // When the slow supplier finally answers, its offers are merged into the cache.
      await sleep(4300);
      const later = await timed(p);
      assert.equal(later.body.partial, false, `${product} late supplier merged into the cached result`);
      assert.ok(later.ms < LIMIT_MS);
      out[product] = { slowSupplier: slow.name, firstMs: Math.round(r.ms), cachedMs: Math.round(again.ms), mergedMs: Math.round(later.ms), partialFirst: r.body.partial, partialLater: later.body.partial };
    } finally { slow.clearFault(); }
  }));
  metrics.slowSupplier = out;
});

test('every supplier of a product down or hanging → still a 200 answer within 3 s (empty, partial)', { timeout: 30_000 }, async () => {
  const out = {};
  await Promise.all(PRODUCTS.map(async (product) => {
    const sups = A.ctx.suppliers.byProduct(product);
    sups.forEach((s, i) => s.setFault(i % 2 ? { mode: 'down', ops: ['search'] } : { mode: 'timeout', ops: ['search'] }));
    try {
      const r = await timed(searchPath(product, 3, { offsetDays: 2 }));
      assert.equal(r.status, 200, `${product}: ${r.text.slice(0, 120)}`);
      assert.ok(r.ms < LIMIT_MS, `${product} answered in ${Math.round(r.ms)} ms`);
      assert.equal(r.body.partial, true);
      out[product] = { ms: Math.round(r.ms), results: r.body.results.length };
    } finally { sups.forEach((s) => s.clearFault()); }
  }));
  metrics.allSuppliersDown = out;
});

test('request coalescing: 40 identical concurrent searches → each supplier asked once', async () => {
  const out = {};
  for (const product of PRODUCTS) {
    const sups = A.ctx.suppliers.byProduct(product);
    sups.forEach((s) => s.setFault({ mode: 'slow', ops: ['search'], delayMs: 300 }));
    try {
      const before = sups.map(searchCalls);
      const p = searchPath(product, 7, { offsetDays: 3 });
      const res = await Promise.all(Array.from({ length: 40 }, () => timed(p)));
      assert.ok(res.every((r) => r.status === 200));
      const after = sups.map(searchCalls);
      const perSupplier = after.map((n, i) => n - before[i]);
      assert.ok(perSupplier.every((d) => d <= 1), `${product}: supplier calls per supplier ${perSupplier} (≤ 1 each)`);
      out[product] = { requests: 40, supplierCalls: perSupplier.reduce((a, b) => a + b, 0), suppliers: sups.length };
    } finally { sups.forEach((s) => s.clearFault()); }
  }
  metrics.coalescing = out;
});

test('mini holiday sale: 800 searches (100 in flight), REAL supplier delay 0–3 s + 5% failures, one supplier slowed by 3 s → p95 < 3 s', { timeout: 60_000 }, async () => {
  Object.assign(supplierSettings, REAL);
  const slow = A.ctx.suppliers.byProduct('flights')[1];
  slow.setFault({ mode: 'slow', ops: ['search'], delayMs: 3000 });
  try {
    const paths = Array.from({ length: 800 }, (_, i) => searchPath(PRODUCTS[i % 4], Math.floor(i / 4), { offsetDays: 10, spread: 60 }));
    const t0 = Date.now();
    const res = await pool(paths, 100, (p) => timed(p)); // ≤ agent sockets: no client-side queueing in the measurement
    const ms = res.map((r) => r.ms);
    const errors = res.filter((r) => r.status !== 200);
    const p50 = percentile(ms, 50), p95 = percentile(ms, 95), p99 = percentile(ms, 99), max = Math.max(...ms);
    metrics.miniSale = { searches: paths.length, wallMs: Date.now() - t0, p50: Math.round(p50), p95: Math.round(p95), p99: Math.round(p99), max: Math.round(max), errors: errors.length, partial: res.filter((r) => r.body?.partial).length };
    assert.equal(errors.length, 0, `no failed searches (${[...new Set(errors.map((e) => e.status))]})`);
    assert.ok(p95 < LIMIT_MS, `p95 ${Math.round(p95)} ms < 3000`);
    assert.ok(max < LIMIT_MS + 500, `max ${Math.round(max)} ms`);
  } finally { slow.clearFault(); Object.assign(supplierSettings, QUIET); }
});

test('search is rate-limited per client (bots/scrapers get 429 + Retry-After)', async () => {
  const out = {};
  for (const product of PRODUCTS) {
    const p = searchPath(product, 1, { offsetDays: 4 });
    let limited = null, sent = 0;
    for (; sent < 700 && !limited; sent++) {
      const r = await call('GET', p, { headers: { 'x-forwarded-for': `203.0.113.${70 + PRODUCTS.indexOf(product)}` } });
      if (r.status === 429) limited = r;
    }
    out[product] = limited ? { limitedAfter: sent, retryAfter: limited.headers.get('retry-after') } : { limitedAfter: null };
  }
  metrics.rateLimit = out;
  for (const product of PRODUCTS) {
    assert.ok(out[product].limitedAfter, `${product} search is rate limited (no 429 after 700 requests from one client)`);
    assert.ok(out[product].retryAfter, `${product} 429 carries Retry-After`);
  }
});
