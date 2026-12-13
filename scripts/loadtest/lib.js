// OWNED BY AGENT 10 (QA) — helpers for the load-test scripts: spawn an isolated server, keep-alive HTTP client, stats.
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fork } from 'node:child_process';
import { fileURLToPath } from 'node:url';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Start scripts/loadtest/server.js in its own process with a temp DB + data dir. Never touches the dev server (:3000).
 * @param {{port?:number, env?:object, label?:string}} o
 * @returns {Promise<{base:string, port:number, child:any, dataDir:string, stop:()=>Promise<void>, logs:string[]}>}
 */
export async function startServer({ port = 3100, env = {}, label = 'loadtest' } = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), `skyway-${label}-`));
  const child = fork(path.join(ROOT, 'scripts', 'loadtest', 'server.js'), [], {
    cwd: ROOT, silent: true,
    env: { ...process.env, PORT: String(port), SKYWAY_DB: path.join(dataDir, 'skyway.db'), SKYWAY_DATA_DIR: dataDir, LOG_LEVEL: 'warn', SEED_ON_START: '1', ...env },
  });
  const logs = [];
  const ready = new Promise((resolve, reject) => {
    let buf = '';
    const onData = (d) => {
      buf += d.toString();
      const m = /QA_READY (\d+)/.exec(buf);
      if (m) resolve(Number(m[1]));
      if (buf.length > 1e6) buf = buf.slice(-1e5);
    };
    child.stdout.on('data', onData);
    child.stderr.on('data', (d) => { logs.push(d.toString()); if (logs.length > 200) logs.shift(); });
    child.on('exit', (code) => reject(new Error(`server exited early (${code}): ${logs.join('').slice(-800)}`)));
    setTimeout(() => reject(new Error('server did not start within 60 s')), 60_000).unref();
  });
  const p = await ready;
  child.removeAllListeners('exit');
  const base = `http://127.0.0.1:${p}`;
  async function stop() {
    if (child.exitCode != null) return;
    const done = new Promise((r) => child.once('exit', r));
    try { child.send('shutdown'); } catch { child.kill(); }
    const t = setTimeout(() => child.kill(), 5000);
    await done; clearTimeout(t);
  }
  return { base, port: p, child, dataDir, stop, logs };
}

/** Keep-alive HTTP client with a bounded socket pool. */
export function makeClient(base, { maxSockets = 256 } = {}) {
  const agent = new http.Agent({ keepAlive: true, maxSockets, keepAliveMsecs: 15_000 });
  const u0 = new URL(base);
  function request(method, p, { headers = {}, body, timeoutMs = 60_000 } = {}) {
    return new Promise((resolve) => {
      const payload = body === undefined ? null : JSON.stringify(body);
      const h = { ...headers };
      if (payload != null) { h['content-type'] = 'application/json'; h['content-length'] = Buffer.byteLength(payload); }
      const t0 = performance.now();
      const req = http.request({ host: u0.hostname, port: u0.port, path: p, method, headers: h, agent, timeout: timeoutMs }, (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json = null; try { json = text ? JSON.parse(text) : null; } catch { json = null; }
          resolve({ status: res.statusCode, body: json, text, ms: performance.now() - t0, headers: res.headers });
        });
        res.on('error', (e) => resolve({ status: 0, error: e.message, ms: performance.now() - t0 }));
      });
      req.on('timeout', () => req.destroy(new Error('timeout')));
      req.on('error', (e) => resolve({ status: 0, error: e.message, ms: performance.now() - t0 }));
      if (payload != null) req.write(payload);
      req.end();
    });
  }
  return { request, agent, close: () => agent.destroy() };
}

/** Run `fn(i)` for i in [0,n) with at most `limit` in flight; optional schedule(i) → ms offset to start at. */
export async function scheduled(n, limit, fn, schedule = null) {
  const t0 = performance.now();
  let next = 0, inFlight = 0;
  const results = new Array(n);
  return new Promise((resolve) => {
    let done = 0;
    const pump = () => {
      while (inFlight < limit && next < n) {
        const i = next;
        const at = schedule ? schedule(i) : 0;
        const wait = at - (performance.now() - t0);
        if (wait > 2) { setTimeout(pump, Math.min(wait, 50)); return; }
        next++; inFlight++;
        const queuedMs = Math.max(0, (performance.now() - t0) - at);
        Promise.resolve(fn(i)).then((r) => { results[i] = { ...r, queuedMs }; }, (e) => { results[i] = { status: 0, error: e.message, queuedMs }; })
          .finally(() => { inFlight--; done++; if (done === n) resolve(results); else pump(); });
      }
    };
    if (n === 0) resolve(results); else pump();
  });
}

export function percentile(values, p) {
  if (!values.length) return null;
  const s = [...values].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.max(0, Math.ceil((p / 100) * s.length) - 1))];
}

/** Pretty table for the console. rows: array of [label, value, verdict?] */
export function table(title, rows) {
  const w = Math.max(...rows.map((r) => String(r[0]).length), 10);
  const v = Math.max(...rows.map((r) => String(r[1]).length), 6);
  const line = `+${'-'.repeat(w + 2)}+${'-'.repeat(v + 2)}+--------+`;
  const out = [line, `| ${title.padEnd(w + v + 13)}|`, line];
  for (const r of rows) out.push(`| ${String(r[0]).padEnd(w)} | ${String(r[1]).padStart(v)} | ${String(r[2] ?? '').padEnd(6)} |`);
  out.push(line);
  return out.join('\n');
}

export const isMain = (metaUrl) => {
  try { return path.resolve(fileURLToPath(metaUrl)) === path.resolve(process.argv[1] || ''); } catch { return false; }
};
