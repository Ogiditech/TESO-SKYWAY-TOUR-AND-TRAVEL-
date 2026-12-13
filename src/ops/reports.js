// OWNED BY AGENT 9 (Operations) — read-only reporting over core tables: today's KPIs, help queue, trip search.
// Reads core tables only; writes go through core services or ops_ tables.

const DUBAI_OFFSET_MS = 4 * 3600_000;
const DAY = 86_400_000;

/** Start of "today" in Dubai time (UTC+4, no DST) as epoch ms. */
export function startOfDubaiDay(t) {
  return Math.floor((t + DUBAI_OFFSET_MS) / DAY) * DAY - DUBAI_OFFSET_MS;
}

const safeJson = (s, d) => { try { return s ? JSON.parse(s) : d; } catch { return d; } };

export function createReports(pricing) {
  function leadTravellers(ctx, tripIds) {
    const map = new Map();
    if (!tripIds.length) return map;
    const uniq = [...new Set(tripIds)];
    for (let i = 0; i < uniq.length; i += 400) {
      const chunk = uniq.slice(i, i + 400);
      const rows = ctx.db.all(`SELECT trip_id, first_name, last_name, idx FROM trip_travellers WHERE trip_id IN (${chunk.map(() => '?').join(',')}) ORDER BY idx`, ...chunk);
      for (const r of rows) if (!map.has(r.trip_id)) map.set(r.trip_id, [r.first_name, r.last_name].filter(Boolean).join(' ') || null);
    }
    return map;
  }

  // ---------------- KPIs ----------------
  async function statsToday(ctx, { since } = {}) {
    const now = ctx.now();
    const from = Number.isFinite(Number(since)) && since ? Number(since) : startOfDubaiDay(now);
    const db = ctx.db;
    const items = db.all('SELECT id, product, status, supplier, price_minor, fee_minor, vat_minor, paid_aed_minor, data_json, params_json FROM trip_items WHERE created_at >= ?', from);
    const byProduct = {};
    let revenue = 0; let fees = 0; let markup = 0; let vat = 0;
    for (const it of items) {
      const p = (byProduct[it.product] ||= { product: it.product, bookings: 0, revenueMinor: 0, marginMinor: 0 });
      const meta = { ...safeJson(it.params_json, {}), ...safeJson(it.data_json, {}), supplier: it.supplier };
      const mk = pricing.markupIncluded(ctx, { product: it.product, priceMinor: it.price_minor, meta });
      p.bookings++;
      const rev = it.paid_aed_minor || (it.price_minor + it.fee_minor + it.vat_minor);
      p.revenueMinor += rev; p.marginMinor += mk + it.fee_minor;
      revenue += rev; fees += it.fee_minor; markup += mk; vat += it.vat_minor;
    }
    const trips = db.get('SELECT COUNT(*) AS n FROM trips WHERE created_at >= ?', from).n;
    const cancelled = db.get(`SELECT COUNT(*) AS n FROM trip_items WHERE status IN ('cancelled','refunded') AND updated_at >= ?`, from).n;
    const refundsAccepted = db.get(`SELECT COUNT(*) AS n, COALESCE(SUM(amount_aed_minor),0) AS amt FROM refund_offers WHERE status = 'accepted' AND decided_at >= ?`, from);
    const refundsOffered = db.get(`SELECT COUNT(*) AS n FROM refund_offers WHERE status = 'offered'`).n;
    const disruptions = db.all('SELECT status, COUNT(*) AS n FROM disruptions WHERE created_at >= ? GROUP BY status', from);
    const openHelp = db.get(`SELECT COUNT(*) AS n FROM help_requests WHERE status <> 'resolved'`).n;
    const needsHuman = db.get(`SELECT COUNT(*) AS n FROM trip_items WHERE status = 'needs_human'`).n;

    const sup = ctx.suppliers?.stats ? ctx.suppliers.stats() : (ctx.suppliers?.list?.() || []).map((s) => s.stats());
    const calls = sup.reduce((a, s) => a + (s.calls || 0), 0);
    const failures = sup.reduce((a, s) => a + (s.failures || 0), 0);

    let payments = null;
    for (const fn of ['summary', 'stats', 'dailySummary']) {
      if (typeof ctx.payments?.[fn] === 'function') {
        try { payments = await ctx.payments[fn]({ since: from }); } catch { payments = null; }
        break;
      }
    }
    for (const p of Object.values(byProduct)) p.marginMinor = Math.round(p.marginMinor);
    return {
      since: from, generatedAt: now, currency: 'AED',
      bookings: { trips, items: items.length, byProduct: Object.values(byProduct).sort((a, b) => a.product.localeCompare(b.product)) },
      revenueMinor: revenue,
      marginMinor: markup + fees, margin: { markupMinor: markup, feesMinor: fees, vatCollectedMinor: vat, estimated: true },
      cancellations: cancelled,
      refunds: { count: refundsAccepted.n, amountMinor: refundsAccepted.amt, openOffers: refundsOffered },
      disruptions: Object.fromEntries(disruptions.map((d) => [d.status, d.n])),
      queue: { openHelpRequests: openHelp, needsHuman },
      suppliers: { count: sup.length, down: sup.filter((s) => s.up === false).length, calls, failures, failureRate: calls ? failures / calls : 0 },
      payments,
    };
  }

  // ---------------- help queue ----------------
  function queue(ctx, { includeResolved = false } = {}) {
    const db = ctx.db;
    const now = ctx.now();
    const state = new Map(db.all('SELECT * FROM ops_queue_state').map((r) => [r.key, r]));
    const help = db.all(`SELECT h.*, t.ref AS trip_ref, ti.title AS item_title, ti.product AS item_product, ti.status AS item_status
                         FROM help_requests h LEFT JOIN trips t ON t.id = h.trip_id LEFT JOIN trip_items ti ON ti.id = h.trip_item_id
                         ${includeResolved ? '' : "WHERE h.status <> 'resolved'"} ORDER BY h.created_at ASC LIMIT 500`);
    const coveredItems = new Set(help.filter((h) => h.trip_item_id).map((h) => h.trip_item_id));
    const items = db.all(`SELECT ti.id, ti.trip_id, ti.title, ti.product, ti.status, ti.supplier, ti.updated_at, t.ref AS trip_ref, t.user_id
                          FROM trip_items ti JOIN trips t ON t.id = ti.trip_id
                          WHERE ti.status IN ('needs_human','refund_offered') ORDER BY ti.updated_at ASC LIMIT 500`);
    const names = leadTravellers(ctx, [...help.map((h) => h.trip_id).filter(Boolean), ...items.map((i) => i.trip_id)]);
    const out = [];
    for (const h of help) {
      const key = `hlp:${h.id}`;
      const s = state.get(key);
      const status = s?.status === 'resolved' ? 'resolved' : (h.status === 'open' && s ? s.status : h.status);
      if (!includeResolved && status === 'resolved') continue;
      out.push({ id: key, kind: 'help_request', helpRequestId: h.id, tripRef: h.trip_ref, tripItemId: h.trip_item_id, itemTitle: h.item_title,
        product: h.item_product, itemStatus: h.item_status, traveller: names.get(h.trip_id) || null, reason: h.reason, source: h.source, status,
        assignee: s?.assignee_name || s?.assignee || h.assignee || null, note: s?.note ?? h.note ?? null, createdAt: h.created_at, ageMs: now - h.created_at });
    }
    for (const i of items) {
      if (coveredItems.has(i.id)) continue;
      const key = `itm:${i.id}`;
      const s = state.get(key);
      if (!includeResolved && s?.status === 'resolved') continue;
      out.push({ id: key, kind: i.status, tripRef: i.trip_ref, tripItemId: i.id, itemTitle: i.title, product: i.product, itemStatus: i.status,
        supplier: i.supplier, traveller: names.get(i.trip_id) || null,
        reason: i.status === 'refund_offered' ? 'Refund offered, traveller has not decided' : 'Automatic rebooking failed — needs a person',
        source: 'disruption', status: s?.status || 'open', assignee: s?.assignee_name || s?.assignee || null, note: s?.note ?? null,
        createdAt: i.updated_at, ageMs: now - i.updated_at });
    }
    out.sort((a, b) => (a.status === 'resolved') - (b.status === 'resolved') || a.createdAt - b.createdAt);
    return { items: out, counts: { open: out.filter((x) => x.status === 'open').length, assigned: out.filter((x) => x.status === 'assigned').length, total: out.length } };
  }

  // ---------------- trip search ----------------
  function searchTrips(ctx, { q, product, supplier, from, to, status, limit = 50 } = {}) {
    const db = ctx.db;
    const where = [];
    const params = [];
    const query = String(q || '').trim();
    if (query) {
      const like = `%${query.replace(/[%_]/g, '')}%`;
      where.push(`(t.ref = ? OR t.ref LIKE ? OR EXISTS (SELECT 1 FROM trip_travellers tt WHERE tt.trip_id = t.id AND (tt.first_name || ' ' || tt.last_name LIKE ? OR tt.last_name LIKE ?))
                   OR EXISTS (SELECT 1 FROM trip_items x WHERE x.trip_id = t.id AND (x.supplier_ref LIKE ? OR x.title LIKE ?)))`);
      params.push(query.toUpperCase(), like.toUpperCase(), like, like, like, like);
    }
    const itemConds = [];
    if (product) { itemConds.push('i.product = ?'); params.push(String(product)); }
    if (supplier) { itemConds.push('i.supplier LIKE ?'); params.push(`%${String(supplier)}%`); }
    const toMs = (v, end) => { if (!v) return null; const n = /^\d+$/.test(String(v)) ? Number(v) : Date.parse(v); return Number.isFinite(n) ? n + (end && !/^\d+$/.test(String(v)) ? DAY - 1 : 0) : null; };
    const f = toMs(from, false); const tt = toMs(to, true);
    if (f != null || tt != null) {
      // date matches travel date (item start) or booking date
      const a = f ?? 0; const b = tt ?? 8.64e15;
      itemConds.push('((i.start_at BETWEEN ? AND ?) OR (t.created_at BETWEEN ? AND ?))'); params.push(a, b, a, b);
    }
    if (itemConds.length) where.push(`EXISTS (SELECT 1 FROM trip_items i WHERE i.trip_id = t.id AND ${itemConds.join(' AND ')})`);
    if (status) { where.push('EXISTS (SELECT 1 FROM trip_items s WHERE s.trip_id = t.id AND s.status = ?)'); params.push(String(status)); }
    const lim = Math.min(200, Math.max(1, Number(limit) || 50));
    const rows = db.all(`SELECT t.* FROM trips t ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY t.created_at DESC LIMIT ${lim}`, ...params);
    const names = leadTravellers(ctx, rows.map((r) => r.id));
    const results = rows.map((t) => {
      const its = db.all('SELECT id, product, status, supplier, title, start_at, end_at FROM trip_items WHERE trip_id = ? ORDER BY COALESCE(start_at, created_at)', t.id);
      const travellers = db.get('SELECT COUNT(*) AS n FROM trip_travellers WHERE trip_id = ?', t.id).n;
      return { ref: t.ref, status: t.status, userId: t.user_id, currency: t.currency, totalAedMinor: t.total_aed_minor, createdAt: t.created_at,
        leadTraveller: names.get(t.id) || null, travellers,
        products: [...new Set(its.map((i) => i.product))], suppliers: [...new Set(its.map((i) => i.supplier).filter(Boolean))],
        startAt: its.reduce((m, i) => (i.start_at && (!m || i.start_at < m) ? i.start_at : m), null),
        items: its.map((i) => ({ id: i.id, product: i.product, status: i.status, supplier: i.supplier, title: i.title, startAt: i.start_at, endAt: i.end_at })) };
    });
    return { results, count: results.length };
  }

  return { statsToday, queue, searchTrips };
}
