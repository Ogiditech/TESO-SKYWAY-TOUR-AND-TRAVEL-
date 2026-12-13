// OWNED BY AGENT 10 (QA) — load-test server process. Boots the REAL app (env-configured: PORT, SKYWAY_DB,
// SKYWAY_DATA_DIR, SUPPLIER_*, SKYWAY_LOADTEST=1) and adds a few loopback-only QA endpoints under /__qa/ (scenario
// setup + proofs) by wrapping the app in an outer HTTP handler. Never used by the product.
import http from 'node:http';
import { createApp } from '../../src/app.js';
import { supplierSettings } from '../../src/core/supplierBase.js';
import { holidaySale, saleProof, fullFlight, verifyShift, makeUser } from './scenario.js';

const { app, ctx, close } = await createApp({ seed: true });
const state = { sale: null, ff: null };

function send(res, status, body) {
  const s = JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(s) });
  res.end(s);
}

async function qa(req, res) {
  const u = new URL(req.url, 'http://x');
  const q = Object.fromEntries(u.searchParams);
  try {
    if (u.pathname === '/__qa/holiday-sale') {
      state.sale = await holidaySale(ctx, Number(q.buyers || 1000));
      return send(res, 200, state.sale);
    }
    if (u.pathname === '/__qa/sale-proof') return send(res, 200, saleProof(ctx, state.sale));
    if (u.pathname === '/__qa/full-flight') {
      // Build the full flight quickly (quiet suppliers), then restore the configured (real) behaviour for the disruption.
      const saved = { ...supplierSettings };
      Object.assign(supplierSettings, { delayMinMs: 0, delayMaxMs: 0, failureRate: 0 });
      try { state.ff = await fullFlight(ctx, { passengers: Number(q.passengers || 180) }); } finally { Object.assign(supplierSettings, saved); }
      const { linked, ...rest } = state.ff;
      return send(res, 200, { ...rest, travellerIds: linked.map((l) => l.userId) });
    }
    if (u.pathname === '/__qa/verify-shift') return send(res, 200, verifyShift(ctx, state.ff));
    if (u.pathname === '/__qa/user') return send(res, 200, await makeUser(ctx, q.role || 'traveller', 'qa'));
    if (u.pathname === '/__qa/settings') return send(res, 200, { supplier: { ...supplierSettings, random: undefined }, loadtest: ctx.config.loadtest });
    return send(res, 404, { error: 'unknown qa endpoint' });
  } catch (e) {
    return send(res, 500, { error: e.message, stack: String(e.stack).split('\n').slice(0, 4) });
  }
}

const server = http.createServer((req, res) => (req.url.startsWith('/__qa/') ? qa(req, res) : app(req, res)));
server.keepAliveTimeout = 65_000;
server.headersTimeout = 70_000;
server.maxConnections = 10_000;
server.listen({ port: ctx.config.port, host: '127.0.0.1', backlog: 4096 }, () => {
  process.stdout.write(`\nQA_READY ${server.address().port}\n`);
});

async function shutdown() {
  server.closeAllConnections?.();
  server.close();
  try { await ctx.jobs.stop(); } catch { /* ignore */ }
  setTimeout(async () => { try { await close(); } catch { /* ignore */ } process.exit(0); }, 150);
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
process.on('message', (m) => { if (m === 'shutdown') shutdown(); });
