// OWNED BY AGENT 1 — deadline-bounded supplier fan-out for search (hard rule 3).
// Products call ctx.search.fanOut() from their search route so results are on screen < 3 s even when a
// supplier is slow or down: we answer at the deadline with whatever arrived, cache it, and keep late
// answers for the next request.

/**
 * @param {{cache:import('./contracts.js').Cache, config:import('./contracts.js').Config, logger:any}} deps
 */
export function createSearch({ cache, config, logger }) {
  /**
   * @param {object} o
   * @param {string} o.key cache key (include every query parameter that changes results)
   * @param {import('./supplierBase.js').MockSupplier[]} o.suppliers
   * @param {object} o.query passed to supplier.search(query)
   * @param {(all:any[])=>any[]} [o.merge] dedupe/sort merged offers (default: concat)
   * @param {number} [o.deadlineMs] @param {number} [o.ttlMs] @param {number} [o.staleMs]
   * @returns {Promise<{results:any[], partial:boolean, suppliersFailed:string[], cache:string, tookMs:number, cachedAt:number}>}
   */
  async function fanOut({ key, suppliers, query, merge = (a) => a, deadlineMs = config.search.deadlineMs, ttlMs = config.search.ttlMs, staleMs = config.search.staleMs }) {
    const started = Date.now();
    const loader = () => collect(suppliers, query, merge, deadlineMs, key, ttlMs, staleMs);
    const { value, cache: state } = await cache.wrap(`search:${key}`, loader, { ttlMs, staleMs });
    return { ...value, cache: state, tookMs: Date.now() - started };
  }

  async function collect(suppliers, query, merge, deadlineMs, key, ttlMs, staleMs) {
    const got = new Map();
    const failed = new Set();
    const calls = suppliers.map((s) =>
      s.search(query, { timeoutMs: Math.max(deadlineMs * 4, 10_000) })
        .then((r) => { got.set(s.name, Array.isArray(r) ? r : []); })
        .catch((e) => { failed.add(s.name); logger.debug('search supplier failed', { supplier: s.name, code: e.code }); }),
    );
    let timer;
    const deadline = new Promise((r) => { timer = setTimeout(r, deadlineMs); });
    await Promise.race([Promise.allSettled(calls), deadline]);
    clearTimeout(timer);

    const answered = new Set(got.keys());
    const pending = suppliers.filter((s) => !answered.has(s.name) && !failed.has(s.name)).map((s) => s.name);
    const build = () => ({
      results: merge([...got.values()].flat()),
      partial: got.size < suppliers.length,
      suppliersFailed: suppliers.map((s) => s.name).filter((n) => !got.has(n)),
      cachedAt: Date.now(),
    });
    const snapshot = build();
    if (pending.length) {
      // When late suppliers answer, refresh the cached entry so the next request has full results.
      Promise.allSettled(calls).then(() => {
        if (got.size > answered.size) cache.set(`search:${key}`, build(), ttlMs, staleMs);
      });
    }
    if (snapshot.partial) {
      // Partial results are cached briefly only, so missing suppliers get re-asked soon.
      setImmediate(() => cache.set(`search:${key}`, snapshot, Math.min(ttlMs, 5_000), staleMs));
    }
    return snapshot;
  }

  return { fanOut };
}
