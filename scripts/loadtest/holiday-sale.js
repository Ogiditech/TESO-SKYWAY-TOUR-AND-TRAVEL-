// OWNED BY AGENT 10 (QA) — HOLIDAY-SALE LOAD TEST (hard rules 1, 2, 3).   npm run loadtest   [--port 3100] [--searches 10000] [--bookings 1000]
// Boots its OWN server (separate port + temp DB, SKYWAY_LOADTEST=1) with REAL supplier behaviour (0–3 s delay, 5% failures)
// and one supplier slowed by 3 s, then within 60 s fires 10,000 searches spread over products/routes and 1,000 bookings
// against scenario stock of 50 seats, 20 rooms, 10 cars and 5 cabins. Measures search p50/p95/p99 (p95 must be < 3 s),
// booking outcomes, oversell (must be 0) and double charges (must be 0). Appends the run to public/report/results.json.
import { startServer, makeClient, scheduled, percentile, table, isMain, sleep } from './lib.js';
import { readResults, writeResults, refreshRules } from './results.js';
import { searchPath, PRODUCTS } from '../../tests/helpers/queries.js';

const arg = (name, def) => { const i = process.argv.indexOf(`--${name}`); return i > 0 ? process.argv[i + 1] : def; };

export async function runHolidaySale({ port = Number(arg('port', 3100)), searches = Number(arg('searches', 10_000)), bookings = Number(arg('bookings', 1000)),
  windowMs = 50_000, bookingStartMs = 5_000, bookingSpreadMs = 10_000, slowSupplier = arg('slow', 'airline-gh'), log = console.log } = {}) {
  log(`[holiday-sale] starting isolated server on :${port} (real supplier delay 0–3000 ms, 5% failures)…`);
  const srv = await startServer({ port, label: 'holiday-sale', env: { SKYWAY_LOADTEST: '1', SUPPLIER_DELAY_MIN_MS: '0', SUPPLIER_DELAY_MAX_MS: '3000', SUPPLIER_FAILURE_RATE: '0.05' } });
  const setup = makeClient(srv.base, { maxSockets: 8 });
  try {
    log(`[holiday-sale] creating scenario stock + ${bookings} buyers (sessions, card tokens)…`);
    const sale = (await setup.request('POST', `/__qa/holiday-sale?buyers=${bookings}`, { timeoutMs: 300_000 })).body;
    if (!sale?.buyers) throw new Error('scenario setup failed');
    const ops = (await setup.request('POST', '/__qa/user?role=ops')).body;
    const fault = await setup.request('POST', `/api/suppliers/${encodeURIComponent(slowSupplier)}/fault`, { headers: { authorization: `Bearer ${ops.token}` }, body: { mode: 'slow', ops: ['search'], delayMs: 3000 } });
    if (fault.status !== 200) throw new Error(`could not slow supplier ${slowSupplier}: ${fault.status} ${fault.text}`);
    log(`[holiday-sale] supplier ${slowSupplier} slowed by +3000 ms on search. GO: ${searches} searches over ${windowMs / 1000} s + ${bookings} bookings in a ${bookingSpreadMs / 1000} s burst.`);

    const searchClient = makeClient(srv.base, { maxSockets: 512 });
    const bookClient = makeClient(srv.base, { maxSockets: 256 });
    const now = Date.now();
    const t0 = performance.now();
    let lastIssued = 0;

    const searchRun = scheduled(searches, 512, async (i) => {
      const product = PRODUCTS[i % 4];
      const p = searchPath(product, Math.floor(i / 4), { now, spread: 150, offsetDays: 0 });
      lastIssued = Math.max(lastIssued, performance.now() - t0);
      const r = await searchClient.request('GET', p, { headers: { 'x-skyway-client': `shopper-${i % 3000}` }, timeoutMs: 30_000 });
      return { product, status: r.status, ms: r.ms, partial: !!r.body?.partial, error: r.error };
    }, (i) => (i / searches) * windowMs);

    const bookRun = scheduled(bookings, 256, async (i) => {
      const b = sale.buyers[i];
      lastIssued = Math.max(lastIssued, performance.now() - t0);
      const h = { authorization: `Bearer ${b.session}` };
      const t = performance.now();
      const bk = await bookClient.request('POST', '/api/baskets', { headers: h, body: { currency: 'AED' } });
      if (bk.status !== 201) return { product: b.product, stage: 'basket', status: bk.status, ms: performance.now() - t };
      const add = await bookClient.request('POST', `/api/baskets/${bk.body.id}/items`, { headers: h, body: { product: b.product, params: b.params, clientRequestId: `sale-${i}` } });
      if (add.status !== 201) return { product: b.product, stage: 'hold', status: add.status, code: add.body?.error?.code, ms: performance.now() - t };
      const travellers = Array.from({ length: b.pax }, (_, k) => ({ firstName: `Buyer${i}`, lastName: `G${k}`, passportNumber: `LT${String(1000000 + i * 3 + k)}`, passportExpiry: '2036-01-01', licenceNumber: b.product === 'cars' ? `LTDL${i}` : undefined }));
      const co = await bookClient.request('POST', `/api/baskets/${bk.body.id}/checkout`, { headers: { ...h, 'idempotency-key': `sale-checkout-${i}-${b.userId}` }, body: { paymentToken: b.card, travellers, onPartialFailure: 'release_all' }, timeoutMs: 120_000 });
      return { product: b.product, stage: 'checkout', status: co.status, checkout: co.body?.status, ms: performance.now() - t };
    }, (i) => bookingStartMs + (i / bookings) * bookingSpreadMs);

    const [sr, br] = await Promise.all([searchRun, bookRun]);
    const wallMs = performance.now() - t0;
    searchClient.close(); bookClient.close();
    await sleep(500);
    const proof = (await setup.request('GET', '/__qa/sale-proof')).body;

    const ok = sr.filter((r) => r.status === 200);
    const ms = ok.map((r) => r.ms);
    const byProduct = Object.fromEntries(PRODUCTS.map((p) => { const x = ok.filter((r) => r.product === p).map((r) => r.ms); return [p, { count: x.length, p50: Math.round(percentile(x, 50)), p95: Math.round(percentile(x, 95)), p99: Math.round(percentile(x, 99)) }]; }));
    const bookingMs = br.map((r) => r.ms).filter(Boolean);
    const result = {
      at: new Date().toISOString(),
      supplier: 'real behaviour: delay 0–3000 ms, 5% failures',
      slowSupplier: `${slowSupplier} +3000 ms`,
      wallMs: Math.round(wallMs),
      allIssuedWithinMs: Math.round(lastIssued),
      searches: {
        total: sr.length, ok: ok.length, errors: sr.length - ok.length, rateLimited: sr.filter((r) => r.status === 429).length,
        p50: Math.round(percentile(ms, 50)), p95: Math.round(percentile(ms, 95)), p99: Math.round(percentile(ms, 99)), max: Math.round(Math.max(...ms)),
        over3s: ms.filter((x) => x >= 3000).length, partial: ok.filter((r) => r.partial).length,
        maxClientQueueMs: Math.round(Math.max(...sr.map((r) => r.queuedMs || 0))), byProduct,
      },
      bookings: {
        total: br.length, completed: br.filter((r) => r.checkout === 'completed').length, failed: br.filter((r) => r.stage === 'checkout' && r.checkout !== 'completed').length,
        soldOut: br.filter((r) => r.stage === 'hold' && r.code === 'SOLD_OUT').length,
        holdErrors: br.filter((r) => r.stage === 'hold' && r.code !== 'SOLD_OUT').length, otherErrors: br.filter((r) => r.stage === 'basket' || r.status === 0 || r.status >= 500).length,
        p50: Math.round(percentile(bookingMs, 50)), p95: Math.round(percentile(bookingMs, 95)),
        holdErrorCodes: [...new Set(br.filter((r) => r.stage === 'hold' && r.code !== 'SOLD_OUT').map((r) => `${r.status}:${r.code}`))].slice(0, 10),
      },
      proof,
      oversold: proof.oversoldTotal,
      doubleCharges: proof.doubleCharges,
      chargedWithoutBooking: proof.chargedWithoutBooking,
    };
    result.checks = {
      'search p95 < 3000 ms': result.searches.p95 < 3000,
      'no failed searches': result.searches.errors === 0,
      'all traffic issued within 60 s': result.allIssuedWithinMs <= 60_000,
      'oversold = 0': result.oversold === 0,
      'double charges = 0': result.doubleCharges === 0,
      'nobody charged without a booking': result.chargedWithoutBooking === 0 && proof.completedNoCharge === 0,
      'no 5xx / network errors on bookings': result.bookings.otherErrors === 0,
    };
    result.pass = Object.values(result.checks).every(Boolean);
    printSummary(result, log);
    return result;
  } finally {
    setup.close();
    await srv.stop();
  }
}

function printSummary(r, log) {
  const v = (b) => (b ? 'PASS' : 'FAIL');
  log(table('HOLIDAY SALE — search (rule 3)', [
    ['searches fired', r.searches.total], ['ok (200)', r.searches.ok], ['errors', r.searches.errors, v(r.checks['no failed searches'])],
    ['p50', `${r.searches.p50} ms`], ['p95', `${r.searches.p95} ms`, v(r.checks['search p95 < 3000 ms'])], ['p99', `${r.searches.p99} ms`], ['max', `${r.searches.max} ms`],
    ['>= 3 s', r.searches.over3s], ['partial answers', r.searches.partial], ['wall time', `${(r.wallMs / 1000).toFixed(1)} s`], ['all issued within', `${(r.allIssuedWithinMs / 1000).toFixed(1)} s`, v(r.checks['all traffic issued within 60 s'])],
  ]));
  log(table('HOLIDAY SALE — bookings (rules 1 & 2)', [
    ['bookings fired', r.bookings.total], ['completed', r.bookings.completed], ['failed (charged 0)', r.bookings.failed], ['refused SOLD_OUT', r.bookings.soldOut],
    ['other hold errors', r.bookings.holdErrors], ['5xx / network', r.bookings.otherErrors, v(r.checks['no 5xx / network errors on bookings'])],
    ['booking p50 / p95', `${r.bookings.p50} / ${r.bookings.p95} ms`],
    ['seats sold / stock', `${r.proof.sold.flights}/${r.proof.stock.flights}`], ['max room-nights / stock', `${r.proof.sold.hotelsMaxPerNight}/${r.proof.stock.hotels}`],
    ['max cars per day / stock', `${r.proof.sold.carsMaxPerDay}/${r.proof.stock.cars}`], ['cabins sold / stock', `${r.proof.sold.cruises}/${r.proof.stock.cruises}`],
    ['oversold units', r.oversold, v(r.checks['oversold = 0'])], ['double charges', r.doubleCharges, v(r.checks['double charges = 0'])],
    ['charged w/o booking', r.chargedWithoutBooking, v(r.checks['nobody charged without a booking'])],
  ]));
  log(`[holiday-sale] RESULT: ${r.pass ? 'PASS' : 'FAIL'}`);
}

export function saveHolidaySale(result) {
  const res = readResults();
  res.latest = res.latest || {};
  res.latest.loadtest = result;
  refreshRules(res);
  res.history = res.history || [];
  res.history.push({ at: result.at, kind: 'holiday-sale', rules: { rule1: result.oversold === 0 ? 'PASS' : 'FAIL', rule2: result.doubleCharges === 0 ? 'PASS' : 'FAIL', rule3: result.checks['search p95 < 3000 ms'] ? 'PASS' : 'FAIL' },
    summary: `${result.searches.total} searches p95 ${result.searches.p95} ms, ${result.bookings.total} bookings (${result.bookings.completed} completed), oversold ${result.oversold}, double charges ${result.doubleCharges} → ${result.pass ? 'PASS' : 'FAIL'}` });
  writeResults(res);
}

if (isMain(import.meta.url)) {
  runHolidaySale().then((r) => { saveHolidaySale(r); console.log('[holiday-sale] wrote public/report/results.json'); process.exit(r.pass ? 0 : 1); })
    .catch((e) => { console.error('[holiday-sale] ERROR', e); process.exit(2); });
}
