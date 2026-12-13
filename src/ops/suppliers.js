// OWNED BY AGENT 9 (Operations) — mock supplier management: health, enable/disable, failure rate, delay, faults.
// Overrides are persisted in ops_suppliers and re-applied to the in-memory MockSupplier objects.
import { notFound, validation } from '../core/errors.js';

const FAULT_MODES = ['down', 'fail', 'slow', 'timeout'];

export function createSupplierAdmin() {
  const applied = new WeakSet();

  function registry(ctx) { return ctx.suppliers || { list: () => [], get: () => null }; }

  function rowOf(ctx, name) {
    try { return ctx.db.get('SELECT * FROM ops_suppliers WHERE name = ?', name); } catch { return null; }
  }

  function applyRow(s, r) {
    if (!r) return;
    s.overrides = s.overrides || {};
    if (r.failure_rate != null) s.overrides.failureRate = r.failure_rate;
    if (r.delay_min_ms != null) s.overrides.delayMinMs = r.delay_min_ms;
    if (r.delay_max_ms != null) s.overrides.delayMaxMs = r.delay_max_ms;
    if (!r.enabled) s.setFault({ mode: 'down' });
    else if (r.fault_json) { try { const f = JSON.parse(r.fault_json); if (f && f.mode !== 'fail') s.setFault(f); } catch { /* ignore */ } }
  }

  /** Apply persisted overrides to suppliers registered since the last call (products register at their own init). */
  function applyPersisted(ctx) {
    for (const s of registry(ctx).list()) {
      if (applied.has(s)) continue;
      applied.add(s);
      applyRow(s, rowOf(ctx, s.name));
    }
  }

  function health(st) {
    if (!st.up) return 'down';
    const f = st.fault;
    if (f && (f.mode === 'slow' || f.mode === 'timeout' || f.mode === 'fail')) return 'degraded';
    if (st.calls >= 10 && st.failureRate > 0.15) return 'degraded';
    if (st.avgMs > 2500) return 'degraded';
    return 'healthy';
  }

  function view(ctx, s) {
    const st = typeof s.stats === 'function' ? s.stats() : { name: s.name, product: s.product, up: true, calls: 0, failures: 0, failureRate: 0, avgMs: 0 };
    const r = rowOf(ctx, s.name);
    const ov = s.overrides || {};
    return {
      name: s.name, product: s.product, label: s.label || s.name, up: st.up, health: health(st), fault: st.fault || null,
      calls: st.calls, failures: st.failures, failureRate: st.failureRate, avgMs: st.avgMs, byOp: st.byOp || {},
      enabled: r ? !!r.enabled : !(st.fault && st.fault.mode === 'down'),
      settings: { failureRate: ov.failureRate ?? null, delayMinMs: ov.delayMinMs ?? null, delayMaxMs: ov.delayMaxMs ?? null },
    };
  }

  function list(ctx) {
    applyPersisted(ctx);
    const items = registry(ctx).list().map((s) => view(ctx, s)).sort((a, b) => a.product.localeCompare(b.product) || a.name.localeCompare(b.name));
    const calls = items.reduce((a, s) => a + s.calls, 0);
    const failures = items.reduce((a, s) => a + s.failures, 0);
    return { suppliers: items, totals: { suppliers: items.length, down: items.filter((s) => !s.up).length, calls, failures, failureRate: calls ? failures / calls : 0 } };
  }

  function persist(ctx, name, patch, actor) {
    const ex = rowOf(ctx, name) || { enabled: 1, failure_rate: null, delay_min_ms: null, delay_max_ms: null, fault_json: null };
    const r = { ...ex, ...patch };
    ctx.db.run(`INSERT INTO ops_suppliers (name, enabled, failure_rate, delay_min_ms, delay_max_ms, fault_json, updated_by, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT(name) DO UPDATE SET enabled = excluded.enabled, failure_rate = excluded.failure_rate, delay_min_ms = excluded.delay_min_ms,
                delay_max_ms = excluded.delay_max_ms, fault_json = excluded.fault_json, updated_by = excluded.updated_by, updated_at = excluded.updated_at`,
    name, r.enabled ? 1 : 0, r.failure_rate, r.delay_min_ms, r.delay_max_ms, r.fault_json, actor ?? null, ctx.now());
  }

  /**
   * Update one supplier.
   * body: { enabled?, failureRate? (0..1 or null), delayMinMs?, delayMaxMs?, fault?: {mode, ops?, count?, delayMs?, untilMs?} | null, action?: 'kill'|'revive'|'slow'|'clear' , delayMs? }
   */
  function update(ctx, name, body = {}, actor) {
    applyPersisted(ctx);
    const s = registry(ctx).get(name);
    if (!s) throw notFound('Supplier');
    s.overrides = s.overrides || {};
    const patch = {};
    const num = (v, lo, hi, label) => {
      if (v === null || v === '') return null;
      const n = Number(v);
      if (!Number.isFinite(n) || n < lo || n > hi) throw validation(`${label} must be between ${lo} and ${hi}`);
      return n;
    };
    let { enabled, fault } = body;
    switch (body.action) {
      case 'kill': enabled = false; break;
      case 'revive': enabled = true; fault = null; break;
      case 'slow': fault = { mode: 'slow', delayMs: num(body.delayMs ?? 3000, 0, 60000, 'delayMs') }; break;
      case 'clear': fault = null; break;
      case undefined: break;
      default: throw validation('action must be kill, revive, slow or clear');
    }
    if ('failureRate' in body) { const v = num(body.failureRate, 0, 1, 'failureRate'); s.overrides.failureRate = v ?? undefined; patch.failure_rate = v; }
    if ('delayMinMs' in body) { const v = num(body.delayMinMs, 0, 60000, 'delayMinMs'); s.overrides.delayMinMs = v ?? undefined; patch.delay_min_ms = v; }
    if ('delayMaxMs' in body) { const v = num(body.delayMaxMs, 0, 60000, 'delayMaxMs'); s.overrides.delayMaxMs = v ?? undefined; patch.delay_max_ms = v; }
    if (fault !== undefined) {
      if (fault === null) { s.clearFault(); patch.fault_json = null; } else {
        if (!FAULT_MODES.includes(fault.mode)) throw validation(`fault.mode must be one of ${FAULT_MODES.join(', ')}`);
        const f = { mode: fault.mode };
        if (Array.isArray(fault.ops) && fault.ops.length) f.ops = fault.ops.map(String);
        if (fault.count != null) f.count = Math.max(1, Math.trunc(Number(fault.count)) || 1);
        if (fault.delayMs != null) f.delayMs = num(fault.delayMs, 0, 60000, 'delayMs');
        if (fault.untilMs != null) f.untilMs = Number(fault.untilMs);
        s.setFault(f);
        patch.fault_json = f.mode === 'fail' ? null : JSON.stringify(f);
        if (f.mode === 'down') patch.enabled = 0;
      }
    }
    if (enabled !== undefined) {
      patch.enabled = enabled ? 1 : 0;
      if (enabled) { if (s.fault?.mode === 'down') s.clearFault(); } else s.setFault({ mode: 'down' });
    } else if (fault === null) patch.enabled = 1;
    persist(ctx, name, patch, actor);
    ctx.events?.publish?.('ops', 'supplier', { name, up: s.up });
    return view(ctx, s);
  }

  return { list, update, applyPersisted };
}
