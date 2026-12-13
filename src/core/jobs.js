// OWNED BY AGENT 1 — persistent background jobs with automatic retries + exponential backoff.
// Jobs survive restarts (SQLite table `jobs`). A crashed worker's jobs are re-claimed when their lease expires.
import { newId } from './ids.js';

/**
 * @param {{db:any, tx:Function, logger:any, config:any, now?:()=>number}} deps
 * @returns {import('./contracts.js').Jobs}
 */
export function createJobs({ db, tx, logger, config, now = Date.now }) {
  /** @type {Map<string, {handler:Function, onDead?:Function, leaseMs:number}>} */
  const handlers = new Map();
  const timers = new Set();
  let ctx = null;
  let running = 0;
  let pollTimer = null;
  let stopped = true;
  const idleWaiters = [];
  const { pollMs, concurrency, baseBackoffMs } = config.jobs;

  /**
   * Register a handler. Types must be namespaced: 'core.*', 'flights.*', 'payments.*', ...
   * @param {string} type
   * @param {(ctx:any, payload:any, job:any)=>Promise<any>} handler
   * @param {{onDead?:(ctx:any,payload:any,job:any,err:Error)=>Promise<void>|void, leaseMs?:number}} [opts]
   */
  function register(type, handler, opts = {}) {
    if (handlers.has(type)) throw new Error(`Job handler already registered: ${type}`);
    handlers.set(type, { handler, onDead: opts.onDead, leaseMs: opts.leaseMs ?? 60_000 });
  }

  /**
   * Enqueue a job. With dedupeKey, enqueuing twice returns the existing job id.
   * @param {string} type @param {object} [payload]
   * @param {{delayMs?:number, runAt?:number, maxAttempts?:number, dedupeKey?:string}} [opts]
   * @returns {string} job id
   */
  function enqueue(type, payload = {}, { delayMs = 0, runAt, maxAttempts = 5, dedupeKey = null } = {}) {
    const t = now();
    const id = newId('job');
    const res = db.run(
      `INSERT INTO jobs (id, type, payload_json, status, attempts, max_attempts, run_at, dedupe_key, created_at, updated_at)
       VALUES (?, ?, ?, 'queued', 0, ?, ?, ?, ?, ?) ON CONFLICT(dedupe_key) DO NOTHING`,
      id, type, JSON.stringify(payload), maxAttempts, runAt ?? t + delayMs, dedupeKey, t, t,
    );
    if (res.changes === 0 && dedupeKey) return db.get('SELECT id FROM jobs WHERE dedupe_key = ?', dedupeKey).id;
    kick();
    return id;
  }

  function claim(limit) {
    if (limit <= 0) return [];
    const t = now();
    return tx(() => {
      const rows = db.all(
        `SELECT * FROM jobs WHERE (status = 'queued' AND run_at <= ?) OR (status = 'running' AND locked_until < ?)
         ORDER BY run_at LIMIT ?`, t, t, limit);
      const claimed = [];
      for (const r of rows) {
        const lease = handlers.get(r.type)?.leaseMs ?? 60_000;
        const u = db.run(
          `UPDATE jobs SET status = 'running', attempts = attempts + 1, locked_until = ?, updated_at = ?
           WHERE id = ? AND (status = 'queued' OR (status = 'running' AND locked_until < ?))`, t + lease, t, r.id, t);
        if (u.changes === 1) claimed.push({ ...r, attempts: r.attempts + 1, payload: JSON.parse(r.payload_json) });
      }
      return claimed;
    });
  }

  async function execute(job) {
    const h = handlers.get(job.type);
    try {
      if (!h) throw new Error(`No handler for job type ${job.type}`);
      await h.handler(ctx, job.payload, job);
      db.run(`UPDATE jobs SET status = 'done', locked_until = NULL, last_error = NULL, updated_at = ? WHERE id = ?`, now(), job.id);
    } catch (err) {
      const msg = String(err?.code ? `${err.code}: ${err.message}` : err?.message || err).slice(0, 500);
      if (job.attempts >= job.max_attempts) {
        db.run(`UPDATE jobs SET status = 'dead', locked_until = NULL, last_error = ?, updated_at = ? WHERE id = ?`, msg, now(), job.id);
        logger.error('job dead', { jobId: job.id, type: job.type, attempts: job.attempts, error: msg });
        if (h?.onDead) {
          try { await h.onDead(ctx, job.payload, job, err); } catch (e) { logger.error('job onDead failed', { jobId: job.id, error: e.message }); }
        }
      } else {
        const backoff = Math.round(baseBackoffMs * 2 ** (job.attempts - 1) * (0.8 + Math.random() * 0.4));
        db.run(`UPDATE jobs SET status = 'queued', locked_until = NULL, run_at = ?, last_error = ?, updated_at = ? WHERE id = ?`,
          now() + backoff, msg, now(), job.id);
        logger.warn('job retry scheduled', { jobId: job.id, type: job.type, attempts: job.attempts, backoffMs: backoff, error: msg });
        setTimeout(kick, backoff + 5).unref?.();
      }
    }
  }

  let ticking = false;
  async function tick() {
    if (ticking) return;
    ticking = true;
    try {
      const batch = claim(concurrency - running);
      for (const job of batch) {
        running++;
        execute(job).finally(() => { running--; kick(); notifyIdle(); });
      }
    } catch (e) {
      if (!stopped) logger.error('job tick failed', { error: e.message });
    } finally {
      ticking = false;
      notifyIdle();
    }
  }

  // Re-check 'stopped' when the deferred tick actually runs: close() may have stopped the worker and closed the DB in between.
  function kick() { if (!stopped) setImmediate(() => { if (!stopped) tick(); }); }

  function pendingCount() {
    return db.get(`SELECT COUNT(*) AS n FROM jobs WHERE status IN ('queued','running') AND run_at <= ?`, now() + 60_000).n;
  }

  function notifyIdle() {
    if (running > 0) return;
    while (idleWaiters.length) {
      const w = idleWaiters[0];
      if (pendingCount() === 0) { idleWaiters.shift(); w(); } else break;
    }
  }

  /** Wait until no job is queued/running (due within 60 s). For tests and graceful shutdown. */
  async function drain({ timeoutMs = 30_000 } = {}) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (running === 0 && pendingCount() === 0) return true;
      if (stopped) await tick();
      await new Promise((r) => setTimeout(r, 20));
    }
    return false;
  }

  function start(context) {
    ctx = context;
    if (!stopped) return;
    stopped = false;
    pollTimer = setInterval(tick, pollMs);
    pollTimer.unref?.();
    kick();
  }

  async function stop() {
    stopped = true;
    if (pollTimer) clearInterval(pollTimer);
    for (const t of timers) clearInterval(t);
    timers.clear();
    const deadline = Date.now() + 5_000;
    while (running > 0 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 20));
  }

  /**
   * In-process recurring task (not persisted): sweeps, recovery, reminders.
   * @param {string} name @param {number} intervalMs @param {(ctx:any)=>Promise<void>|void} fn
   */
  function every(name, intervalMs, fn) {
    let busy = false;
    const t = setInterval(async () => {
      if (busy || stopped) return;
      busy = true;
      try { await fn(ctx); } catch (e) { logger.error('recurring task failed', { task: name, error: e.message }); } finally { busy = false; }
    }, intervalMs);
    t.unref?.();
    timers.add(t);
    return () => { clearInterval(t); timers.delete(t); };
  }

  function stats() {
    const rows = db.all('SELECT status, COUNT(*) AS n FROM jobs GROUP BY status');
    return Object.fromEntries(rows.map((r) => [r.status, r.n]));
  }

  /** Use a ctx before start() (lets drain() run jobs when workers are disabled in tests). */
  function bind(context) { ctx = context; }

  return { register, enqueue, start, stop, drain, every, stats, bind, tick, get: (id) => db.get('SELECT * FROM jobs WHERE id = ?', id) };
}
