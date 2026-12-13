// OWNED BY AGENT 10 (QA) — run EVERYTHING and write the hard-rules report data (public/report/results.json):
//   node scripts/loadtest/run-all.js            test suite (JSON reporter) + holiday-sale load test + flight-cancel demo
//   node scripts/loadtest/run-all.js --skip-load   test suite only (keeps the previous load/demo numbers)
// Per hard rule: what the test did, the measured result, PASS/FAIL, timestamp, plus the list of every test case.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { ROOT, table } from './lib.js';
import { readResults, writeResults, readMetrics, buildRules, METRICS_DIR, RESULTS_PATH } from './results.js';
import { runHolidaySale } from './holiday-sale.js';
import { runFlightCancel } from './flight-cancel-demo.js';

const skipLoad = process.argv.includes('--skip-load');

function runTests() {
  return new Promise((resolve) => {
    const out = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'skyway-runall-')), 'tests.jsonl');
    const args = ['--test', '--test-concurrency=1',
      '--test-reporter=spec', '--test-reporter-destination=stdout',
      '--test-reporter=./scripts/loadtest/json-reporter.js', `--test-reporter-destination=${out}`,
      'tests/**/*.test.js'];
    const child = spawn(process.execPath, args, { cwd: ROOT, env: { ...process.env, QA_METRICS_DIR: METRICS_DIR }, stdio: ['ignore', 'pipe', 'pipe'] });
    const pipe = (s, to) => { let buf = ''; s.on('data', (d) => { buf += d; let i; while ((i = buf.indexOf('\n')) >= 0) { const line = buf.slice(0, i); buf = buf.slice(i + 1); if (!line.startsWith('{"t"')) to.write(`${line}\n`); } }); };
    pipe(child.stdout, process.stdout); pipe(child.stderr, process.stderr);
    child.on('exit', (code) => {
      let tests = [];
      try {
        tests = fs.readFileSync(out, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l))
          .filter((t) => t.nesting === 0)
          .map((t) => ({ ...t, file: t.file ? path.relative(ROOT, t.file.startsWith('file:') ? new URL(t.file).pathname.replace(/^\/([A-Za-z]:)/, '$1') : t.file).replace(/\\/g, '/') : null }));
      } catch (e) { console.error('[run-all] could not read test results', e.message); }
      resolve({ code, tests });
    });
  });
}

async function main() {
  const startedAt = new Date();
  fs.rmSync(METRICS_DIR, { recursive: true, force: true });
  fs.mkdirSync(METRICS_DIR, { recursive: true });

  console.log('[run-all] 1/3 automated test suite (node:test)…');
  const t0 = Date.now();
  const { code, tests } = await runTests();
  const suiteMs = Date.now() - t0;
  console.log(`[run-all] test suite finished in ${(suiteMs / 1000).toFixed(1)} s (exit ${code}): ${tests.filter((t) => t.status === 'pass').length}/${tests.length} passed`);

  const prev = readResults();
  let loadtest = prev.latest?.loadtest || null;
  let flightCancel = prev.latest?.flightCancel || null;
  if (!skipLoad) {
    console.log('[run-all] 2/3 holiday-sale load test…');
    try { loadtest = await runHolidaySale({}); } catch (e) { console.error('[run-all] load test error', e); loadtest = { at: new Date().toISOString(), pass: false, error: e.message, searches: {}, bookings: {}, oversold: null, doubleCharges: null }; }
    console.log('[run-all] 3/3 full-flight cancellation demo…');
    try { flightCancel = await runFlightCancel({ stream: false }); } catch (e) { console.error('[run-all] demo error', e); flightCancel = { at: new Date().toISOString(), pass: false, error: e.message }; }
  }

  const metrics = readMetrics();
  const finishedAt = new Date();
  const rules = buildRules({ tests, metrics, loadtest, flightCancel });
  const res = prev;
  res.latest = {
    startedAt: startedAt.toISOString(), finishedAt: finishedAt.toISOString(), durationMs: finishedAt - startedAt, suiteDurationMs: suiteMs,
    node: process.version, platform: `${process.platform} ${os.release()}`,
    rules, tests, metrics, loadtest, flightCancel,
    summary: { tests: tests.length, passed: tests.filter((t) => t.status === 'pass').length, failed: tests.filter((t) => t.status === 'fail').length, skipped: tests.filter((t) => t.status === 'skip').length },
  };
  res.history = res.history || [];
  res.history.push({ at: finishedAt.toISOString(), kind: skipLoad ? 'run-all (tests only)' : 'run-all', rules: Object.fromEntries(rules.map((r) => [r.id, r.status])),
    summary: `${res.latest.summary.passed}/${res.latest.summary.tests} tests passed in ${(suiteMs / 1000).toFixed(0)} s${loadtest?.searches?.p95 != null ? `; load p95 ${loadtest.searches.p95} ms` : ''}${flightCancel?.maxNotifyLatencyMs != null ? `; slowest alert ${flightCancel.maxNotifyLatencyMs} ms` : ''}` });
  writeResults(res);

  console.log(table('TESO SKYWAY — FIVE HARD RULES', rules.map((r, i) => [`Rule ${i + 1}: ${r.title.slice(0, 48)}`, `${r.tests.filter((t) => t.status === 'pass').length}/${r.tests.length} tests`, r.status])));
  const failed = tests.filter((t) => t.status === 'fail');
  if (failed.length) console.log(`Failing tests:\n${failed.map((t) => `  ✖ ${t.file} › ${t.name}`).join('\n')}`);
  console.log(`[run-all] wrote ${path.relative(ROOT, RESULTS_PATH)} — open http://localhost:3000/report/`);
  process.exit(rules.every((r) => r.status === 'PASS') && failed.length === 0 ? 0 : 1);
}

main().catch((e) => { console.error('[run-all] fatal', e); process.exit(2); });
