// OWNED BY AGENT 10 (QA) — shared helpers for the hard-rule tests. Boots the REAL app (all real modules) on a temp
// DB + data dir, creates users with sessions, and wraps HTTP calls. Not a test file (no *.test.js suffix).
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createApp } from '../../src/app.js';
import { supplierSettings } from '../../src/core/supplierBase.js';
import * as SecService from '../../src/security/service.js';

export const QUIET = { delayMinMs: 0, delayMaxMs: 0, failureRate: 0 };
export const REAL = { delayMinMs: 0, delayMaxMs: 3000, failureRate: 0.05 };
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const DAY = 86_400_000;

/** A fixed scrypt-looking hash: users created by tests never log in with a password (sessions are issued). */
const DUMMY_HASH = 'scrypt$qa$not-a-real-password-hash';

/**
 * Boot the real application.
 * @param {{supplier?:object, config?:object, file?:boolean, listen?:boolean, prefix?:string}} [o]
 */
export async function bootApp({ supplier = QUIET, config = {}, file = true, listen = true, prefix = 'skyway-qa-' } = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const dbPath = file ? path.join(dataDir, 'skyway.db') : ':memory:';
  const { app, ctx, close } = await createApp({
    config: { dataDir, dbPath, logLevel: 'warn', logToFile: true, supplier, jobs: { pollMs: 25 }, ...config },
    seed: true,
  });
  Object.assign(supplierSettings, { delayMinMs: supplier.delayMinMs, delayMaxMs: supplier.delayMaxMs, failureRate: supplier.failureRate });
  let server = null, base = null;
  if (listen) {
    server = http.createServer(app);
    server.listen({ port: 0, host: '127.0.0.1', backlog: 4096 });
    await new Promise((r) => server.once('listening', r));
    server.keepAliveTimeout = 30_000;
    base = `http://127.0.0.1:${server.address().port}`;
  }
  const plugins = Object.fromEntries([...ctx.products.entries()]);
  async function shutdown() {
    if (server) { server.closeAllConnections?.(); await new Promise((r) => server.close(() => r())); }
    // Work around a shutdown race in jobs (tick after db.close, see tests/BUGS.md BUG-001): stop workers, let
    // queued immediates/intervals settle, then close.
    try { await ctx.jobs.stop(); } catch { /* ignore */ }
    await sleep(150);
    try { await close(); } catch { /* ignore */ }
  }
  return { app, ctx, close: shutdown, base, server, dataDir, dbPath, plugins, payments: ctx.payments, pay: ctx.payments.testkit };
}

let userSeq = 0;
/**
 * Create a user (any role) directly in sec_users and issue a real session token.
 * @returns {{id:string, role:string, token:string, user:{id:string, role:string}}}
 */
export async function makeUser(ctx, role = 'traveller', tag = '') {
  const n = ++userSeq;
  const id = `usr_qa_${role}_${tag || ''}${n}_${Math.random().toString(36).slice(2, 7)}`;
  await SecService.createUser(ctx, { id, email: `${id}@qa.tesoskyway.test`, name: `QA ${role} ${n}`, role, passwordHash: DUMMY_HASH, totpEnabled: true, createdBy: 'qa' });
  const s = ctx.security.issueSessionFor(ctx, id);
  return { id, role, token: s.token, user: { id, role, name: `QA ${role} ${n}` } };
}

/** Shared keep-alive agent: many logical clients share a bounded pool of TCP connections (like a real edge proxy). */
export const httpAgent = new http.Agent({ keepAlive: true, maxSockets: 128, keepAliveMsecs: 10_000 });

/** Low-level HTTP request with the shared keep-alive agent. Resolves { status, text, headers, buf }. */
export function httpRequest(base, method, p, { headers = {}, body = null, timeoutMs = 120_000 } = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(base + p);
    const req = http.request({ host: u.hostname, port: u.port, path: u.pathname + u.search, method, headers, agent: httpAgent, timeout: timeoutMs }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const buf = Buffer.concat(chunks);
        resolve({ status: res.statusCode, buf, text: buf.toString('utf8'), headers: { get: (k) => res.headers[String(k).toLowerCase()] ?? null, raw: res.headers } });
      });
      res.on('error', reject);
    });
    req.on('timeout', () => req.destroy(new Error('client timeout')));
    req.on('error', reject);
    if (body != null) req.write(body);
    req.end();
  });
}

/** JSON API client: returns { status, body, headers, text }. raw:true → native fetch Response (SSE, PDFs). */
export function client(base, { token = null, headers: extra = {} } = {}) {
  return async function call(method, p, { body, headers = {}, raw = false } = {}) {
    const h = { ...extra, ...headers };
    if (token) h.authorization = `Bearer ${token}`;
    if (body !== undefined) h['content-type'] = 'application/json';
    const payload = body !== undefined ? JSON.stringify(body) : undefined;
    if (raw) return fetch(base + p, { method, headers: h, body: payload });
    const r = await httpRequest(base, method, p, { headers: h, body: payload ?? null });
    let parsed = null;
    try { parsed = r.text ? JSON.parse(r.text) : null; } catch { parsed = null; }
    return { status: r.status, body: parsed, text: r.text, headers: r.headers, buf: r.buf };
  };
}

/** Tokenize a test card through the real payments API. */
export async function cardToken(call, cardNumber = '4242424242424242', holder = 'QA Traveller') {
  const r = await call('POST', '/api/payments/tokenize', { body: { cardNumber, expMonth: 12, expYear: new Date().getUTCFullYear() + 3, cvc: '123', holder } });
  if (r.status !== 201) throw new Error(`tokenize failed ${r.status} ${r.text}`);
  return r.body.token;
}

/** Tokenize directly via the provider (no HTTP) — for high-volume tests. */
export async function directToken(ctx, userId, cardNumber = '4242424242424242') {
  const r = await ctx.payments.tokenize({ cardNumber, expMonth: 12, expYear: new Date().getUTCFullYear() + 3, cvc: '123', holder: 'QA Buyer', userId });
  return r.token;
}

/** Run async tasks with a concurrency limit. */
export async function pool(items, limit, fn) {
  const out = new Array(items.length);
  let i = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (i < items.length) { const k = i++; out[k] = await fn(items[k], k); }
  });
  await Promise.all(workers);
  return out;
}

export function isoDay(ms) { return new Date(ms).toISOString().slice(0, 10); }

/** Travellers for a product with passport data valid long enough for any cruise. */
export function travellers(n = 1, { passportPrefix = 'QA', licence = null } = {}) {
  return Array.from({ length: n }, (_, k) => ({
    type: 'adult', firstName: `Guest${k + 1}`, lastName: 'Qa', dob: '1985-05-0' + ((k % 9) + 1), nationality: 'AE',
    passportNumber: `${passportPrefix}${String(1000000 + k).slice(-7)}`, passportExpiry: '2035-12-31',
    ...(licence ? { licenceNumber: licence } : {}),
  }));
}

/** Count of every table's rows having `col` duplicates within `groupCols` (generic HAVING count>1 helper). */
export function dupCount(db, sql, ...args) {
  return db.get(`SELECT COUNT(*) AS n FROM (${sql})`, ...args).n;
}

// ---------------------------------------------------------------- metrics for the hard-rules report
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
export const METRICS_DIR = process.env.QA_METRICS_DIR || path.join(ROOT, 'tests', '.metrics');

/**
 * Record a measured result so scripts/loadtest/run-all.js can put numbers on the report page.
 * @param {string} rule e.g. 'rule1' @param {string} name short id @param {object} data
 */
export function recordMetric(rule, name, data) {
  try {
    fs.mkdirSync(METRICS_DIR, { recursive: true });
    fs.writeFileSync(path.join(METRICS_DIR, `${rule}.${name}.json`), JSON.stringify({ rule, name, at: new Date().toISOString(), ...data }, null, 2));
  } catch { /* metrics are best effort */ }
}
