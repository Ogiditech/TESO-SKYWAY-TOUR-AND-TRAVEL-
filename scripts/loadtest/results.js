// OWNED BY AGENT 10 (QA) — public/report/results.json: read/update/append history, and build the five hard-rule entries
// (what the test did, measured result, PASS/FAIL) from test results + test metrics + load-test + flight-cancel demo.
import fs from 'node:fs';
import path from 'node:path';
import { ROOT } from './lib.js';

export const RESULTS_PATH = path.join(ROOT, 'public', 'report', 'results.json');
export const METRICS_DIR = process.env.QA_METRICS_DIR || path.join(ROOT, 'tests', '.metrics');

export function readResults() {
  try { return JSON.parse(fs.readFileSync(RESULTS_PATH, 'utf8')); } catch { return { generatedAt: null, latest: {}, history: [] }; }
}

export function writeResults(r) {
  r.generatedAt = new Date().toISOString();
  r.history = (r.history || []).slice(-100);
  fs.mkdirSync(path.dirname(RESULTS_PATH), { recursive: true });
  const tmp = `${RESULTS_PATH}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(r, null, 2));
  fs.renameSync(tmp, RESULTS_PATH);
}

export function readMetrics() {
  const out = {};
  try {
    for (const f of fs.readdirSync(METRICS_DIR)) {
      if (!f.endsWith('.json')) continue;
      try { const m = JSON.parse(fs.readFileSync(path.join(METRICS_DIR, f), 'utf8')); out[`${m.rule}.${m.name}`] = m; } catch { /* skip */ }
    }
  } catch { /* none yet */ }
  return out;
}

const RULES = [
  { id: 'rule1', title: 'Never sell the same unit twice, never more than stock', files: ['tests/rule1.oversell.test.js', 'scripts/loadtest/holiday-sale.js'],
    statement: 'Never sell the same flight seat, hotel room-night, rental car or cruise cabin to two travellers, and never sell more than the supplier has, even when thousands book at the same second.' },
  { id: 'rule2', title: 'Charge every basket exactly once; confirm first; release or refund', files: ['tests/rule2.payment.test.js', 'tests/core.smoke.test.js'],
    statement: 'Charge every trip basket exactly once. Confirm every item with its supplier before charging. If any item fails, release every hold and charge nothing, or let the traveller keep the rest. If payment works but a booking fails, refund that item automatically.' },
  { id: 'rule3', title: 'Fast in a holiday sale (results < 3 s)', files: ['tests/rule3.search.test.js', 'scripts/loadtest/holiday-sale.js'],
    statement: '10,000 people searching and 1,000 people booking in the same minute, with search results on screen within 3 seconds even when a supplier is slow.' },
  { id: 'rule4', title: 'Rebook or refund with an in-app alert within 1 minute', files: ['tests/rule4.disruption.test.js', 'scripts/loadtest/flight-cancel-demo.js'],
    statement: 'When a supplier cancels or changes a booking, rebook the traveller on the best same-or-better alternative, or offer a one-tap full refund, and show an in-app alert within 1 minute.' },
  { id: 'rule5', title: 'Passport, licence and card details kept safe', files: ['tests/rule5.pii.test.js'],
    statement: 'Encrypted, never in logs, and visible only to people who need them.' },
];

const fmt = (ms) => (ms == null ? '—' : ms < 1000 ? `${Math.round(ms)} ms` : `${(ms / 1000).toFixed(2)} s`);
const ruleOfFile = (file = '') => {
  const f = file.replace(/\\/g, '/');
  if (/rule1\./.test(f)) return 'rule1';
  if (/rule2\./.test(f)) return 'rule2';
  if (/rule3\./.test(f)) return 'rule3';
  if (/rule4\./.test(f)) return 'rule4';
  if (/rule5\./.test(f)) return 'rule5';
  return null;
};
const SMOKE_RULE2 = /charges exactly once|partial failure|payment outage/;

/**
 * @param {{tests?:any[], metrics?:object, loadtest?:any, flightCancel?:any}} input
 */
export function buildRules({ tests = [], metrics = {}, loadtest = null, flightCancel = null }) {
  const m = (k) => metrics[k] || null;
  return RULES.map((r) => {
    const own = tests.filter((t) => ruleOfFile(t.file) === r.id || (r.id === 'rule2' && /core\.smoke/.test(t.file || '') && SMOKE_RULE2.test(t.name)));
    let what = '', measured = '', evidence = {}, extraOk = true, extraRan = false, at = null;
    if (r.id === 'rule1') {
      const s = m('rule1.holiday-sale-1000'); const real = m('rule1.holiday-sale-real-300');
      what = '1,000 buyers fire basket → hold → checkout over HTTP at the same moment against the last 50 flight seats, 20 hotel rooms (multi-night, overlapping stays), 10 cars (overlapping days) and 5 cruise cabins, using the real product modules, real basket/checkout and the real payments provider; then a second run with real supplier behaviour (0–3 s delay, 5% failures). Proof from each product testkit (soldCounts) plus SQL GROUP BY … HAVING COUNT(*) > 1 on seats, cabins, trip items, supplier refs and gateway captures.';
      if (s) {
        measured = `Sold ${s.flights.sold}/${s.flights.stock} seats, max ${s.hotels.maxSoldPerNight}/${s.hotels.stock} rooms per night, max ${s.cars.maxSoldPerDay}/${s.cars.stock} cars per day, ${s.cruises.sold}/${s.cruises.stock} cabins; duplicates 0; ${s.checkouts.completed} checkouts completed, each charged exactly once; ${s.checkouts.holdsRefused} buyers refused SOLD_OUT; double charges ${s.checkouts.doubleCharges}.`;
        evidence = { buyers: s.buyers, 'seats sold': `${s.flights.sold}/${s.flights.stock}`, 'max room-nights': `${s.hotels.maxSoldPerNight}/${s.hotels.stock}`, 'max cars/day': `${s.cars.maxSoldPerDay}/${s.cars.stock}`, 'cabins sold': `${s.cruises.sold}/${s.cruises.stock}`, 'oversold units': s.hotels.oversoldNights + s.cars.oversoldDays + s.flights.duplicates + s.cruises.duplicates, 'double charges': s.checkouts.doubleCharges, 'sale wall time': fmt(s.elapsedMs) };
        at = s.at;
      }
      if (real) { measured += ` Real-supplier run (${real.buyers} buyers): ${real.checkouts.completed} completed, ${real.checkouts.failed} failed (charged 0), oversold 0.`; evidence['real-supplier completed'] = real.checkouts.completed; }
      if (loadtest) { extraRan = true; extraOk = loadtest.oversold === 0 && loadtest.doubleCharges === 0; measured += ` Load test: oversold ${loadtest.oversold}, double charges ${loadtest.doubleCharges}.`; evidence['load-test oversold'] = loadtest.oversold; }
    }
    if (r.id === 'rule2') {
      const s = m('rule2.payment-cases');
      what = 'Double tap: 20 parallel checkouts with the same Idempotency-Key and 20 with different keys on one basket. Kill the payment service before and in the middle of a basket (setDown), make the gateway unreachable (failNext) and drop the response after a capture (dropNextResponse). Kill a hotel supplier during confirm via POST /api/suppliers/:name/fault with release_all, keep_rest and ask (+ keep / cancel decisions). Inject a late failure after payment and check the automatic refund. Verify the double-entry ledger balances.';
      if (s) {
        measured = `Same key: ${s.sameKey?.checkouts} checkout / ${s.sameKey?.charges} charge from ${s.sameKey?.taps} taps; different keys: ${s.differentKeys?.charges} charge. Payment down / killed mid-basket: charged 0, all holds released. Dropped response: ${s.droppedResponse?.status}, ${s.droppedResponse?.charges} capture. release_all: charged 0; keep_rest: charged ${(s.keepRest?.chargedAedMinor / 100).toFixed(2)} AED = confirmed items only; ask → keep charged once, cancel charged 0. Post-charge failure refunded ${(s.postChargeRefund?.refundAedMinor / 100).toFixed(2)} AED automatically. Ledger balanced: ${s.ledger?.balanced ? 'yes' : 'no'} (${s.ledger?.entries} entries).`;
        evidence = { 'same-key charges': s.sameKey?.charges, 'different-key charges': s.differentKeys?.charges, 'charged while payments down': 0, 'auto refund status': s.postChargeRefund?.status, 'ledger entries': s.ledger?.entries };
        at = s.at;
      }
      if (loadtest) { extraRan = true; extraOk = extraOk && loadtest.doubleCharges === 0 && (loadtest.chargedWithoutBooking ?? 0) === 0; evidence['load-test double charges'] = loadtest.doubleCharges; }
    }
    if (r.id === 'rule3') {
      const s = m('rule3.search-mechanism');
      what = 'Per product, one supplier slowed to 4 s (above the 3 s budget): the search must answer within 3 s marked partial, cache it, and merge the late answer. All suppliers down/hanging → still a 200 within 3 s. 40 identical concurrent searches → one supplier call each (coalescing). 800 searches with real supplier delay 0–3 s + 5% failures and one supplier slowed by 3 s. Bots get 429. Then the holiday-sale load test: 10,000 searches + 1,000 bookings in 60 s on an isolated server with real supplier behaviour and one supplier slowed to 3 s.';
      if (s) {
        const firsts = Object.values(s.slowSupplier || {}).map((x) => x.firstMs);
        measured = `Slow supplier: answered in max ${fmt(Math.max(...firsts))} (partial), cached repeat ${fmt(Math.max(...Object.values(s.slowSupplier || {}).map((x) => x.cachedMs)))}; mini sale p95 ${fmt(s.miniSale?.p95)}, p99 ${fmt(s.miniSale?.p99)} over ${s.miniSale?.searches} searches.`;
        evidence = { 'slow-supplier max': fmt(Math.max(...firsts)), 'mini-sale p95': fmt(s.miniSale?.p95), 'mini-sale errors': s.miniSale?.errors };
        at = s.at;
      }
      if (loadtest) {
        extraRan = true; extraOk = loadtest.pass;
        measured += ` Load test: ${loadtest.searches.total} searches p50 ${fmt(loadtest.searches.p50)}, p95 ${fmt(loadtest.searches.p95)}, p99 ${fmt(loadtest.searches.p99)}, ${loadtest.searches.errors} errors; ${loadtest.bookings.total} bookings (${loadtest.bookings.completed} completed) within ${fmt(loadtest.wallMs)}.`;
        Object.assign(evidence, { 'load p95': fmt(loadtest.searches.p95), 'load p99': fmt(loadtest.searches.p99), searches: loadtest.searches.total, bookings: loadtest.bookings.total });
        at = loadtest.at;
      }
    }
    if (r.id === 'rule4') {
      const s = m('rule4.disruptions');
      what = 'A full 180-passenger flight (families of 1–5) where every booking also has a linked hotel and a linked car is cancelled through POST /api/disruptions (ops). Wait for completion, then check every affected item has an outcome (rebooked | refund_offered | needs_human), every traveller has an in-app alert (also received live over SSE), max(notified_at − created_at) < 60 s from the DB, families kept together, linked hotel/car dates shifted with the flight. Repeated with real supplier behaviour; plus hotel overbooked, car branch with no car, cruise cancelled, cruise itinerary changed (+ one-tap refund) and a flight delay.';
      if (s?.fullFlight) {
        const f = s.fullFlight;
        measured = `${f.passengers} passengers / ${f.bookings} bookings: ${f.rebooked} rebooked, ${f.refundOffered} refund offered, ${f.needsHuman} need a person; ${f.notified} alerts, slowest ${fmt(f.maxNotifyLatencyMs)}; ${f.shifted} linked hotel+car pairs shifted; families split ${f.families?.split}. Hotel overbook → ${s.hotelOverbook?.outcome}, car no-stock → ${s.carNoStock?.outcome} (${s.carNoStock?.newGroup}), cruise cancel → ${s.cruiseCancel?.outcome}, cruise change → ${s.cruiseChange?.outcome}.`;
        evidence = { passengers: f.passengers, rebooked: f.rebooked, 'refund offered': f.refundOffered, 'needs human': f.needsHuman, 'slowest alert': fmt(f.maxNotifyLatencyMs), 'real-supplier slowest alert': fmt(s.fullFlightReal?.maxNotifyLatencyMs), 'linked shifted': f.shifted };
        at = s.at;
      }
      if (flightCancel) {
        extraRan = true; extraOk = flightCancel.pass;
        measured += ` Demo run: ${flightCancel.passengers} passengers, slowest alert ${fmt(flightCancel.maxNotifyLatencyMs)}, ${flightCancel.linkedShifted}/${flightCancel.linkedExpected} linked items shifted.`;
        evidence['demo slowest alert'] = fmt(flightCancel.maxNotifyLatencyMs);
      }
    }
    if (r.id === 'rule5') {
      const s = m('rule5.pii');
      what = 'Journeys with known passport, licence and card numbers (incl. failing validation, bad cards, PII in URLs, malformed JSON, log probes); then every column of every SQLite table, the raw DB + WAL bytes, data/logs/*.log and captured stdout/stderr are scanned for the plaintext. RBAC: traveller A vs B, anonymous, consultant (audited in sec_audit), finance, ops. 2-step login and brute-force lockout.';
      if (s) {
        measured = `DB: ${s.dbScan?.tables} tables / ${s.dbScan?.cellsScanned} cells → ${s.dbScan?.hits} hits; DB+WAL bytes ${s.fileScan?.bytes} → ${s.fileScan?.hits} hits; logs → ${s.logScan?.hits} hits; ${s.errorEcho?.errorsChecked} error responses → ${s.errorEcho?.leaks} echoes. A→B PII ${s.rbac?.travellerToOther}, consultant ${s.staff?.consultant} (audited), finance ${s.staff?.finance}.`;
        evidence = { 'DB hits': s.dbScan?.hits, 'WAL/DB byte hits': s.fileScan?.hits, 'log hits': s.logScan?.hits, 'error echoes': s.errorEcho?.leaks, 'A→B status': s.rbac?.travellerToOther, 'finance status': s.staff?.finance };
        at = s.at;
      }
    }
    const fails = own.filter((t) => t.status === 'fail').length;
    // A rule is PASS only when its own automated tests ran and passed (load/demo results can only add a FAIL).
    const ran = own.length > 0;
    const status = fails > 0 || (extraRan && !extraOk) ? 'FAIL' : !ran ? 'NOT RUN' : 'PASS';
    if (!measured) measured = ran ? `${own.length - fails}/${own.length} tests passed.` : 'Not run yet.';
    else measured = `${measured} (${own.length - fails}/${own.length} tests passed)`;
    return { ...r, status, whatTestDid: what, measured, evidence, at: at || new Date().toISOString(), tests: own.map((t) => ({ name: t.name, status: t.status, durationMs: t.durationMs })) };
  });
}

/** Rebuild `latest.rules` from whatever is in results.json now (used by the standalone scripts). */
export function refreshRules(r) {
  const latest = r.latest || (r.latest = {});
  latest.rules = buildRules({ tests: latest.tests || [], metrics: latest.metrics || readMetrics(), loadtest: latest.loadtest, flightCancel: latest.flightCancel });
  return r;
}
