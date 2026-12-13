// OWNED BY AGENT 10 (QA) — LIVE DEMO: cancel a full 180-passenger flight with linked hotels and cars (hard rule 4).
//   node scripts/loadtest/flight-cancel-demo.js [--port 3101] [--passengers 180]
// Boots its own isolated server (temp DB, real supplier behaviour 0–3 s delay + 5% failures for the disruption),
// builds the full flight (families, each booking's trip has a linked hotel + car), cancels it as an ops user through
// POST /api/disruptions, streams the ops live feed (SSE) while the pipeline works, then prints per-outcome counts and the
// slowest in-app alert. Writes the result to public/report/results.json.
import { startServer, makeClient, table, isMain, sleep } from './lib.js';
import { readResults, writeResults, refreshRules } from './results.js';

const arg = (name, def) => { const i = process.argv.indexOf(`--${name}`); return i > 0 ? process.argv[i + 1] : def; };

export async function runFlightCancel({ port = Number(arg('port', 3101)), passengers = Number(arg('passengers', 180)), log = console.log, stream = true } = {}) {
  log(`[flight-cancel] starting isolated server on :${port}…`);
  const srv = await startServer({ port, label: 'flight-cancel', env: { SKYWAY_LOADTEST: '1', SUPPLIER_DELAY_MIN_MS: '0', SUPPLIER_DELAY_MAX_MS: '3000', SUPPLIER_FAILURE_RATE: '0.05' } });
  const c = makeClient(srv.base, { maxSockets: 16 });
  const ac = new AbortController();
  try {
    log(`[flight-cancel] building a full ${passengers}-passenger flight with linked hotels and cars…`);
    const ff = (await c.request('POST', `/__qa/full-flight?passengers=${passengers}`, { timeoutMs: 300_000 })).body;
    if (!ff?.flightId) throw new Error('scenario failed');
    log(`[flight-cancel] flight ${ff.flightId} DXB→${ff.to}: ${ff.passengers} passengers in ${ff.bookings} bookings, ${ff.bookings} linked hotels + ${ff.bookings} linked cars`);
    const ops = (await c.request('POST', '/__qa/user?role=ops')).body;

    // live ops feed (what the operations dashboard shows)
    const feed = { outcomes: 0, byOutcome: {}, lastLatency: 0 };
    const sse = fetch(`${srv.base}/api/events/stream?access_token=${encodeURIComponent(ops.token)}&topics=ops`, { signal: ac.signal }).then(async (r) => {
      const reader = r.body.getReader(); const dec = new TextDecoder(); let buf = '';
      for (;;) {
        const { value, done } = await reader.read(); if (done) break;
        buf += dec.decode(value, { stream: true });
        let i;
        while ((i = buf.indexOf('\n\n')) >= 0) {
          const chunk = buf.slice(0, i); buf = buf.slice(i + 2);
          const ev = /^event: (.+)$/m.exec(chunk)?.[1]; const data = /^data: (.+)$/m.exec(chunk)?.[1];
          if (ev === 'disruption_outcome' && data) {
            const d = JSON.parse(data);
            feed.outcomes++; feed.byOutcome[d.outcome] = (feed.byOutcome[d.outcome] || 0) + 1; feed.lastLatency = d.latencyMs;
            if (stream && (feed.outcomes % 10 === 0 || feed.outcomes === ff.bookings)) {
              log(`  live: ${String(feed.outcomes).padStart(3)}/${ff.bookings} answered  ${Object.entries(feed.byOutcome).map(([k, v]) => `${k}=${v}`).join(' ')}  (alert at +${d.latencyMs} ms)`);
            }
          }
        }
      }
    }).catch(() => {});
    await sleep(200);

    const t0 = Date.now();
    const rep = await c.request('POST', '/api/disruptions', { headers: { authorization: `Bearer ${ops.token}` }, body: { product: 'flights', kind: 'cancel', resource: { flightId: ff.flightId }, details: { reason: 'Demo: airline cancelled the flight' } } });
    if (rep.status !== 202) throw new Error(`disruption refused: ${rep.status} ${rep.text}`);
    log(`[flight-cancel] airline cancelled the flight (disruption ${rep.body.id}); automatic rebooking running…`);
    let s;
    for (;;) {
      s = (await c.request('GET', `/api/disruptions/${rep.body.id}`, { headers: { authorization: `Bearer ${ops.token}` } })).body;
      if (s.status === 'completed' || s.status === 'failed' || Date.now() - t0 > 90_000) break;
      await sleep(250);
    }
    const wallMs = Date.now() - t0;
    await sleep(300);
    const shift = (await c.request('GET', '/__qa/verify-shift')).body;
    const result = {
      at: new Date().toISOString(), supplier: 'real behaviour: delay 0–3000 ms, 5% failures', flightId: ff.flightId,
      passengers: ff.passengers, bookings: ff.bookings, status: s.status, wallMs,
      affected: s.stats.affected, processed: s.stats.processed, rebooked: s.stats.rebooked, refundOffered: s.stats.refundOffered, needsHuman: s.stats.needsHuman,
      notified: s.stats.notified, maxNotifyLatencyMs: s.stats.maxNotifyLatencyMs, liveFeedOutcomes: feed.outcomes, ...shift,
    };
    result.checks = {
      'disruption completed': s.status === 'completed',
      'every booking has an outcome': s.stats.processed === ff.bookings && s.stats.affected === ff.bookings,
      'every traveller alerted in-app': shift.travellersAlerted === ff.bookings && s.stats.notified === ff.bookings,
      'slowest alert < 60 s': s.stats.maxNotifyLatencyMs != null && s.stats.maxNotifyLatencyMs < 60_000,
      'linked hotels/cars shifted with the flight': shift.linkedMismatched === 0,
    };
    result.pass = Object.values(result.checks).every(Boolean);
    const v = (b) => (b ? 'PASS' : 'FAIL');
    log(table('FULL FLIGHT CANCELLED — outcomes (rule 4)', [
      ['passengers', result.passengers], ['bookings (trips)', result.bookings], ['affected items', result.affected], ['answered', result.processed, v(result.checks['every booking has an outcome'])],
      ['rebooked', result.rebooked], ['refund offered (one tap)', result.refundOffered], ['needs a person', result.needsHuman],
      ['in-app alerts', result.notified, v(result.checks['every traveller alerted in-app'])], ['slowest alert', `${result.maxNotifyLatencyMs} ms`, v(result.checks['slowest alert < 60 s'])],
      ['linked hotel+car shifted', `${result.linkedShifted}/${result.linkedExpected}`, v(result.checks['linked hotels/cars shifted with the flight'])], ['wall time', `${(wallMs / 1000).toFixed(1)} s`],
    ]));
    log(`[flight-cancel] RESULT: ${result.pass ? 'PASS' : 'FAIL'}`);
    return result;
  } finally {
    ac.abort();
    c.close();
    await srv.stop();
  }
}

export function saveFlightCancel(result) {
  const res = readResults();
  res.latest = res.latest || {};
  res.latest.flightCancel = result;
  refreshRules(res);
  res.history = res.history || [];
  res.history.push({ at: result.at, kind: 'flight-cancel-demo', rules: { rule4: result.pass ? 'PASS' : 'FAIL' },
    summary: `${result.passengers} pax / ${result.bookings} bookings: ${result.rebooked} rebooked, ${result.refundOffered} refund offered, ${result.needsHuman} need a person; slowest alert ${result.maxNotifyLatencyMs} ms → ${result.pass ? 'PASS' : 'FAIL'}` });
  writeResults(res);
}

if (isMain(import.meta.url)) {
  runFlightCancel().then((r) => { saveFlightCancel(r); console.log('[flight-cancel] wrote public/report/results.json'); process.exit(r.pass ? 0 : 1); })
    .catch((e) => { console.error('[flight-cancel] ERROR', e); process.exit(2); });
}
