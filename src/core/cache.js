// OWNED BY AGENT 1 — in-process TTL cache with stale-while-revalidate and request coalescing.

/**
 * @param {{maxEntries?:number, now?:()=>number}} [opts]
 * @returns {import('./contracts.js').Cache}
 */
export function createCache({ maxEntries = 20_000, now = Date.now } = {}) {
  /** @type {Map<string, {value:any, freshUntil:number, staleUntil:number}>} */
  const store = new Map();
  /** @type {Map<string, Promise<any>>} */
  const inflight = new Map();
  let hits = 0, misses = 0, staleHits = 0;

  function set(key, value, ttlMs = 60_000, staleMs = 0) {
    const t = now();
    if (store.has(key)) store.delete(key);
    store.set(key, { value, freshUntil: t + ttlMs, staleUntil: t + ttlMs + staleMs });
    while (store.size > maxEntries) store.delete(store.keys().next().value); // evict oldest (insertion order)
  }

  function get(key) {
    const e = store.get(key);
    if (!e) return undefined;
    if (now() > e.staleUntil) { store.delete(key); return undefined; }
    return now() <= e.freshUntil ? e.value : undefined;
  }

  function peek(key) {
    const e = store.get(key);
    if (!e || now() > e.staleUntil) return null;
    return { value: e.value, fresh: now() <= e.freshUntil };
  }

  function load(key, loader, ttlMs, staleMs) {
    let p = inflight.get(key);
    if (!p) {
      p = Promise.resolve()
        .then(loader)
        .then((v) => { set(key, v, ttlMs, staleMs); return v; })
        .finally(() => inflight.delete(key));
      inflight.set(key, p);
    }
    return p;
  }

  /**
   * Fresh → return. Stale → return stale immediately and refresh in background. Miss → load (coalesced).
   * @template T
   * @param {string} key @param {()=>Promise<T>|T} loader
   * @param {{ttlMs?:number, staleMs?:number}} [opts]
   * @returns {Promise<{value:T, cache:'hit'|'stale'|'miss'}>}
   */
  async function wrap(key, loader, { ttlMs = 60_000, staleMs = 300_000 } = {}) {
    const e = peek(key);
    if (e?.fresh) { hits++; return { value: e.value, cache: 'hit' }; }
    if (e) {
      staleHits++;
      load(key, loader, ttlMs, staleMs).catch(() => {}); // background revalidate
      return { value: e.value, cache: 'stale' };
    }
    misses++;
    return { value: await load(key, loader, ttlMs, staleMs), cache: 'miss' };
  }

  function del(key) { store.delete(key); }
  function delPrefix(prefix) { for (const k of store.keys()) if (k.startsWith(prefix)) store.delete(k); }
  function clear() { store.clear(); }
  function stats() { return { size: store.size, hits, misses, staleHits, inflight: inflight.size }; }

  return { get, set, peek, wrap, del, delPrefix, clear, stats };
}
