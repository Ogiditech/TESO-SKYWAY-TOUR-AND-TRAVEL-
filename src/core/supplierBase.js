// OWNED BY AGENT 1 — base class for every mock supplier (airlines, hotel chains, car companies, cruise lines).
// Products subclass MockSupplier and implement _search/_hold/_confirm/_cancel. See ARCHITECTURE.md §8.
import { SupplierError, Codes } from './errors.js';

/** Global simulation settings; app.js sets them from config, tests may change them at runtime. */
export const supplierSettings = {
  delayMinMs: Number(process.env.SUPPLIER_DELAY_MIN_MS ?? 0),
  delayMaxMs: Number(process.env.SUPPLIER_DELAY_MAX_MS ?? 3000),
  failureRate: Number(process.env.SUPPLIER_FAILURE_RATE ?? 0.05),
  timeoutMs: Number(process.env.SUPPLIER_TIMEOUT_MS ?? 8000),
  random: Math.random,
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * @typedef {object} FaultSpec
 * @property {'down'|'fail'|'slow'|'timeout'} mode  down=every call fails; fail=next `count` calls fail;
 *           slow=adds delayMs; timeout=never answers (caller timeout fires)
 * @property {string[]} [ops]   limit to ops, e.g. ['confirm']; default all
 * @property {number} [count]   for mode 'fail' (default 1)
 * @property {number} [delayMs] for mode 'slow'
 * @property {number} [untilMs] epoch ms after which the fault clears itself
 */

export class MockSupplier {
  /**
   * @param {{name:string, product:string, label?:string, delayMinMs?:number, delayMaxMs?:number, failureRate?:number}} opts
   *   per-supplier overrides of the global simulation settings (optional)
   */
  constructor({ name, product, label, delayMinMs, delayMaxMs, failureRate }) {
    if (!name || !product) throw new Error('MockSupplier needs name and product');
    this.name = name;
    this.product = product;
    this.label = label || name;
    this.overrides = { delayMinMs, delayMaxMs, failureRate };
    /** @type {FaultSpec|null} */
    this.fault = null;
    this._stats = { calls: 0, failures: 0, totalMs: 0, byOp: {} };
    this.ctx = null; // set by registry.register
  }

  // ---- public API (do not override) --------------------------------------------------------------
  /** @param {object} query @param {{timeoutMs?:number}} [opts] @returns {Promise<any[]>} */
  search(query, opts) { return this._call('search', () => this._search(query), opts); }
  /** @param {object} item @returns {Promise<{supplierHoldRef:string}>} */
  hold(item, opts) { return this._call('hold', () => this._hold(item), opts); }
  /** Idempotent per holdRef. @param {string} holdRef @returns {Promise<{supplierRef:string}>} */
  confirm(holdRef, opts) { return this._call('confirm', () => this._confirm(holdRef), opts); }
  /** Idempotent. @param {string} ref @returns {Promise<{cancelled:boolean}>} */
  cancel(ref, opts) { return this._call('cancel', () => this._cancel(ref), opts); }

  // ---- to implement in subclasses -----------------------------------------------------------------
  async _search(_query) { return []; }
  async _hold(item) { return { supplierHoldRef: `${this.name}-H-${item?.holdRef ?? Date.now()}` }; }
  async _confirm(holdRef) { return { supplierRef: `${this.name}-C-${holdRef}` }; }
  async _cancel(_ref) { return { cancelled: true }; }

  // ---- fault injection ----------------------------------------------------------------------------
  /** @param {FaultSpec} spec */
  setFault(spec) { this.fault = spec ? { count: 1, ...spec } : null; return this; }
  clearFault() { this.fault = null; return this; }
  kill() { return this.setFault({ mode: 'down' }); }
  revive() { return this.clearFault(); }
  get up() { return !(this.fault && this.fault.mode === 'down' && this._faultActive('any')); }

  stats() {
    const s = this._stats;
    return { name: this.name, product: this.product, label: this.label, up: this.up, fault: this.fault, calls: s.calls, failures: s.failures,
      failureRate: s.calls ? s.failures / s.calls : 0, avgMs: s.calls ? Math.round(s.totalMs / s.calls) : 0, byOp: s.byOp };
  }

  /** Supplier-originated cancel/change → disruption pipeline. */
  async reportDisruption(ctx, { kind, resource, details }) {
    const c = ctx || this.ctx;
    return c.disruptions.report({ product: this.product, kind, resource, details, reportedBy: `supplier:${this.name}` });
  }

  // ---- internals ----------------------------------------------------------------------------------
  _setting(k) { return this.overrides[k] ?? supplierSettings[k]; }

  _faultActive(op) {
    const f = this.fault;
    if (!f) return false;
    if (f.untilMs && Date.now() > f.untilMs) { this.fault = null; return false; }
    return op === 'any' || !f.ops || f.ops.includes(op);
  }

  async _call(op, fn, { timeoutMs } = {}) {
    const started = Date.now();
    const s = this._stats;
    s.calls++;
    const bo = (s.byOp[op] ||= { calls: 0, failures: 0 });
    bo.calls++;
    const timeout = timeoutMs ?? this._setting('timeoutMs');
    try {
      const work = (async () => {
        const min = this._setting('delayMinMs');
        const max = Math.max(min, this._setting('delayMaxMs'));
        let delay = min + supplierSettings.random() * (max - min);
        if (this._faultActive(op)) {
          const f = this.fault;
          if (f.mode === 'slow') delay += f.delayMs ?? 3000;
          if (f.mode === 'timeout') await new Promise(() => {}); // never resolves; caller timeout wins
          if (f.mode === 'down') { if (delay) await sleep(Math.min(delay, 50)); throw new SupplierError(this.name, op, 'Supplier is down', { transient: true }); }
          if (f.mode === 'fail') {
            if (--f.count <= 0) this.fault = null;
            if (delay) await sleep(delay);
            throw new SupplierError(this.name, op, 'Injected failure', { transient: true });
          }
        }
        if (delay > 0) await sleep(delay);
        if (supplierSettings.random() < this._setting('failureRate')) {
          throw new SupplierError(this.name, op, 'Random supplier failure', { transient: true });
        }
        return fn();
      })();
      return await withTimeout(work, timeout, () => new SupplierError(this.name, op, 'Supplier timeout', { transient: true, code: Codes.SUPPLIER_TIMEOUT }));
    } catch (e) {
      s.failures++; bo.failures++;
      throw e;
    } finally {
      s.totalMs += Date.now() - started;
    }
  }
}

function withTimeout(p, ms, mkErr) {
  if (!ms || ms <= 0 || !Number.isFinite(ms)) return p;
  let t;
  return Promise.race([p, new Promise((_, rej) => { t = setTimeout(() => rej(mkErr()), ms); t.unref?.(); })]).finally(() => clearTimeout(t));
}

/** Registry of all suppliers (ctx.suppliers). */
export function createSupplierRegistry() {
  /** @type {Map<string, MockSupplier>} */
  const map = new Map();
  let ctxRef = null;
  return {
    bind(ctx) { ctxRef = ctx; for (const s of map.values()) s.ctx = ctx; },
    /** @param {MockSupplier} s */
    register(s) {
      if (!(s instanceof MockSupplier)) throw new Error('Suppliers must extend MockSupplier');
      if (map.has(s.name) && map.get(s.name) !== s) throw new Error(`Duplicate supplier name ${s.name}`);
      s.ctx = ctxRef;
      map.set(s.name, s);
      return s;
    },
    get(name) { return map.get(name) || null; },
    list() { return [...map.values()]; },
    byProduct(product) { return [...map.values()].filter((s) => s.product === product); },
    killAll() { for (const s of map.values()) s.kill(); },
    reviveAll() { for (const s of map.values()) s.revive(); },
    stats() { return [...map.values()].map((s) => s.stats()); },
  };
}
