// OWNED BY AGENT 9 (Operations) — resource pickers for "Simulate supplier cancellation".
// Product tables are owned by other agents and may not exist yet / may change shape, so everything here is
// read-only, schema-sniffing and wrapped in try/catch. A product plugin can override this entirely by exposing
// an optional `opsResources(ctx, { limit })` → [{ id, label, startAt, booked, capacity, supplier, resource }].

/** Per product: candidate tables, the resource key used in disruption `resource`, and the date columns we try. */
const SPECS = {
  flights: { tables: ['flt_flights'], key: 'flightId', label: ['flight_no', 'flight_number', 'number', 'code', 'airline_code', 'airline', 'origin', 'destination', 'from_code', 'to_code'] },
  hotels: { tables: ['htl_hotels'], key: 'hotelId', label: ['name', 'city', 'stars', 'chain'] },
  cars: { tables: ['car_branches'], key: 'branchId', label: ['name', 'code', 'company', 'company_id', 'city', 'kind', 'type'] },
  cruises: { tables: ['crz_sailings'], key: 'sailingId', label: ['name', 'code', 'ship', 'ship_id', 'line', 'departure_port', 'depart_port', 'destination', 'region'] },
};
const DATE_COLS = ['depart_at', 'departs_at', 'departure_at', 'dep_at', 'start_at', 'sail_at', 'sails_at', 'depart_date', 'departure_date', 'start_date', 'date', 'day'];
const CAP_COLS = ['capacity', 'seats', 'total_seats', 'cabins', 'rooms'];

function tableExists(db, name) {
  try { return !!db.get("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?", name); } catch { return false; }
}
function columns(db, name) {
  try { return db.all(`PRAGMA table_info(${name})`).map((c) => c.name); } catch { return []; }
}
function toMs(v) {
  if (v == null) return null;
  if (typeof v === 'number') return v > 1e11 ? v : (v > 1e9 ? v * 1000 : null);
  const n = Date.parse(String(v));
  return Number.isFinite(n) ? n : null;
}

/** Count active trip items per resource id, by scanning params/data values (product-agnostic). */
function bookedCounts(db, product, ids) {
  const counts = new Map();
  if (!ids.size) return counts;
  let rows = [];
  try {
    rows = db.all(`SELECT params_json, data_json FROM trip_items WHERE product = ? AND status NOT IN ('cancelled','refunded')`, product);
  } catch { return counts; }
  for (const r of rows) {
    const seen = new Set();
    for (const src of [r.params_json, r.data_json]) {
      let o; try { o = JSON.parse(src || '{}'); } catch { continue; }
      const stack = [[o, 0]];
      while (stack.length) {
        const [v, d] = stack.pop();
        if (v == null) continue;
        if (typeof v === 'object') { if (d < 3) for (const x of Object.values(v)) stack.push([x, d + 1]); continue; }
        const k = String(v);
        if (ids.has(k) && !seen.has(k)) { seen.add(k); counts.set(k, (counts.get(k) || 0) + 1); }
      }
    }
  }
  return counts;
}

export async function listResources(ctx, product, { limit = 200, q } = {}) {
  const plugin = ctx.products?.get?.(product);
  const lim = Math.min(500, Math.max(1, Number(limit) || 200));
  if (plugin && typeof plugin.opsResources === 'function') {
    try {
      const r = await plugin.opsResources(ctx, { limit: lim, q });
      if (Array.isArray(r)) return { product, source: 'plugin', resources: r.slice(0, lim) };
    } catch (e) { ctx.logger?.warn?.('opsResources failed', { product, error: e.message }); }
  }
  const spec = SPECS[product];
  if (!spec) return { product, source: 'none', resources: [] };
  const db = ctx.db;
  const table = spec.tables.find((t) => tableExists(db, t));
  if (!table) return { product, source: 'none', resources: [], note: `${spec.tables[0]} not available yet` };
  try {
    const cols = columns(db, table);
    const idCol = cols.includes('id') ? 'id' : cols[0];
    const dateCol = DATE_COLS.find((c) => cols.includes(c)) || null;
    const capCol = CAP_COLS.find((c) => cols.includes(c)) || null;
    const labelCols = spec.label.filter((c) => cols.includes(c));
    const rows = db.all(`SELECT * FROM ${table} ${dateCol ? `ORDER BY ${dateCol}` : ''} LIMIT 5000`);
    const now = ctx.now();
    let list = rows.map((r) => ({ r, startAt: dateCol ? toMs(r[dateCol]) : null }))
      .filter((x) => x.startAt == null || x.startAt >= now - 86_400_000);
    if (q) { const s = String(q).toLowerCase(); list = list.filter((x) => JSON.stringify(x.r).toLowerCase().includes(s)); }
    list = list.slice(0, lim);
    const ids = new Set(list.map((x) => String(x.r[idCol])));
    const counts = bookedCounts(db, product, ids);
    const resources = list.map(({ r, startAt }) => {
      const id = r[idCol];
      const label = labelCols.map((c) => r[c]).filter((v) => v != null && v !== '').join(' · ') || String(id);
      return { id, label, startAt, capacity: capCol ? r[capCol] : null, booked: counts.get(String(id)) || 0, supplier: r.supplier ?? r.airline ?? r.company ?? r.line ?? null,
        resource: { [spec.key]: id } };
    });
    resources.sort((a, b) => b.booked - a.booked || (a.startAt ?? 0) - (b.startAt ?? 0));
    return { product, source: table, resources };
  } catch (e) {
    return { product, source: 'error', resources: [], note: 'Could not read product tables' };
  }
}
