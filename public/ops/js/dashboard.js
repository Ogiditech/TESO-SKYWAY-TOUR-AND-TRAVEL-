// Screen 8 — Operations dashboard: KPIs, suppliers, markups, promo codes, simulate supplier cancellation (live).
import { api } from './api.js';
import { h, clear, aed, pct, num, dt, age, secs, pill, statusPill, toast, busy, field, debounce, productLabel } from './util.js';

const PRODUCTS = ['flights', 'hotels', 'cars', 'cruises'];
const TARGET_MS = 60_000;
const OPS = ['ops', 'admin'];
const PRICING_READ = ['ops', 'finance', 'admin'];

export function renderDashboard({ user, bus, main, setCleanup }) {
  const canManage = OPS.includes(user.role);
  const canPricing = PRICING_READ.includes(user.role);
  const timers = [];
  const offs = [];

  const kpiHost = h('div.kpis', { 'aria-live': 'polite', 'aria-busy': 'true' }, h('div.empty', 'Loading today’s figures…'));
  const byProductHost = h('div.bars');
  const kpiUpdated = h('span.small.muted');

  const sections = [
    h('div.card-head', h('h1', 'Operations dashboard'), kpiUpdated),
    h('section', { 'aria-label': 'Today’s key figures' }, kpiHost),
  ];

  const grid = h('div.grid.grid-2');
  grid.append(h('section.card', { 'aria-labelledby': 'bp-h' }, h('h2#bp-h', 'Bookings by product today'), byProductHost));

  // ---- simulate cancellation ----
  let sim = null;
  if (canManage) { sim = simulateCard(bus); grid.append(sim.el); } else grid.append(restrictedCard('Simulate supplier cancellation', 'Operations staff only.'));
  sections.push(grid);

  // ---- suppliers ----
  let sup = null;
  if (canManage) { sup = suppliersCard(); sections.push(sup.el); }

  // ---- pricing ----
  if (canPricing) {
    const pg = h('div.grid.grid-2');
    const mk = markupsCard(canManage); const pr = promosCard(canManage);
    pg.append(mk.el, pr.el);
    sections.push(pg);
  }
  clear(main, ...sections);

  async function loadKpis() {
    try {
      const s = await api('/api/ops/stats/today');
      renderKpis(s);
      kpiUpdated.textContent = `Updated ${new Date(s.generatedAt).toLocaleTimeString('en-GB')} · Dubai day`;
    } catch (e) {
      clear(kpiHost, h('div.empty', `Could not load figures: ${e.message}`));
    } finally { kpiHost.setAttribute('aria-busy', 'false'); }
  }
  function renderKpis(s) {
    const fr = s.suppliers?.failureRate ?? 0;
    const frLevel = fr > 0.15 ? 'red' : fr > 0.07 ? 'yellow' : 'green';
    const q = (s.queue?.openHelpRequests || 0) + (s.queue?.needsHuman || 0);
    clear(kpiHost,
      kpi('Bookings', num(s.bookings?.items), `${num(s.bookings?.trips)} trips`),
      kpi('Revenue', aed(s.revenueMinor), 'paid, incl. fees & VAT'),
      kpi('Margin', aed(s.marginMinor), `markup ${aed(s.margin?.markupMinor)} + fees ${aed(s.margin?.feesMinor)}${s.margin?.estimated ? ' (est.)' : ''}`, 'green'),
      kpi('Cancellations', num(s.cancellations), `${num(Object.values(s.disruptions || {}).reduce((a, b) => a + b, 0))} supplier disruptions`, s.cancellations ? 'yellow' : null),
      kpi('Refunds', num(s.refunds?.count), `${aed(s.refunds?.amountMinor)} · ${num(s.refunds?.openOffers)} offers open`, s.refunds?.openOffers ? 'yellow' : null),
      kpi('Supplier failure rate', pct(fr), `${num(s.suppliers?.failures)} / ${num(s.suppliers?.calls)} calls · ${s.suppliers?.down || 0} down`, frLevel),
      kpi('Needs a person', num(q), 'help queue', q ? 'red' : 'green'),
    );
    const rows = s.bookings?.byProduct || [];
    const max = Math.max(1, ...rows.map((r) => r.bookings));
    const all = PRODUCTS.map((p) => rows.find((r) => r.product === p) || { product: p, bookings: 0, revenueMinor: 0, marginMinor: 0 });
    for (const r of rows) if (!PRODUCTS.includes(r.product)) all.push(r);
    clear(byProductHost,
      ...all.map((r) => h('div.bar-row', h('span', productLabel(r.product)),
        h('div.bar', { role: 'img', 'aria-label': `${productLabel(r.product)}: ${r.bookings} bookings` }, h('span', { style: `width:${(r.bookings / max) * 100}%` })),
        h('span.small', `${r.bookings} · ${aed(r.revenueMinor)} · margin ${aed(r.marginMinor)}`))),
      s.payments ? h('p.small.muted', 'Payments summary: ', JSON.stringify(s.payments).slice(0, 200)) : null);
  }

  loadKpis();
  timers.push(setInterval(loadKpis, 20_000));
  const refreshKpisSoon = debounce(loadKpis, 1500);
  offs.push(bus.on((type) => {
    if (['disruption', 'disruption_outcome', 'booking', 'help_request', 'queue'].includes(type)) refreshKpisSoon();
    if (type === 'supplier') sup?.refreshSoon();
  }));

  setCleanup(() => { timers.forEach(clearInterval); offs.forEach((f) => f()); sim?.destroy(); sup?.destroy(); });
}

function kpi(label, value, sub, level) {
  return h(`div.kpi${level ? `.k-${level}` : ''}`, h('div.label', label), h('div.value', value), sub ? h('div.sub', sub) : null);
}
function restrictedCard(title, why) {
  return h('section.card', h('h2', title), h('p.restricted', `Restricted — ${why}`));
}

// =====================================================================================================
// Simulate supplier cancellation + live disruption panel
// =====================================================================================================
function simulateCard(bus) {
  const productSel = h('select', PRODUCTS.map((p) => h('option', { value: p }, productLabel(p))));
  const resSel = h('select', { disabled: true }, h('option', { value: '' }, 'Pick a product first'));
  const filterIn = h('input', { type: 'search', placeholder: 'Filter…' });
  const manual = h('textarea', { placeholder: '{"flightId": "..."}', 'aria-describedby': 'manual-hint' });
  const kindSel = h('select', h('option', { value: 'cancel' }, 'Cancel'), h('option', { value: 'change' }, 'Change'));
  const goBtn = h('button.btn.btn-danger', { type: 'button' }, 'Cancel with supplier');
  const resInfo = h('p.small.muted', { 'aria-live': 'polite' });
  const panelHost = h('div', { 'aria-live': 'polite', 'aria-atomic': 'false' });
  const recentHost = h('div');
  let resources = [];
  let live = null;

  async function loadResources() {
    clear(resSel, h('option', { value: '' }, 'Loading…')); resSel.disabled = true;
    try {
      const r = await api(`/api/ops/resources?product=${encodeURIComponent(productSel.value)}&limit=300${filterIn.value ? `&q=${encodeURIComponent(filterIn.value)}` : ''}`);
      resources = r.resources || [];
      clear(resSel, h('option', { value: '' }, resources.length ? `Choose (${resources.length})…` : 'No resources found'),
        ...resources.map((x, i) => h('option', { value: String(i) }, `${x.label}${x.startAt ? ` — ${dt(x.startAt)}` : ''} · ${x.booked} booked${x.capacity != null ? ` / ${x.capacity}` : ''}`)));
      resSel.disabled = !resources.length;
      resInfo.textContent = r.note || (resources.length ? 'Sorted by most bookings first.' : 'Use the manual resource field below if the product exposes no list yet.');
    } catch (e) {
      clear(resSel, h('option', { value: '' }, 'Could not load')); resInfo.textContent = e.message;
    }
  }
  productSel.addEventListener('change', () => { manual.value = ''; loadResources(); });
  filterIn.addEventListener('input', debounce(loadResources, 400));
  resSel.addEventListener('change', () => {
    const x = resources[Number(resSel.value)];
    manual.value = x ? JSON.stringify(x.resource) : '';
  });

  goBtn.addEventListener('click', () => busy(goBtn, async () => {
    let resource;
    try { resource = JSON.parse(manual.value || 'null'); } catch { throw new Error('Resource must be valid JSON'); }
    if (!resource || typeof resource !== 'object') throw new Error('Pick a resource first');
    const x = resources[Number(resSel.value)];
    const label = x ? x.label : JSON.stringify(resource);
    // eslint-disable-next-line no-alert
    if (!window.confirm(`Simulate supplier ${kindSel.value} of ${productLabel(productSel.value)} "${label}"? Affected travellers will be rebooked or offered refunds.`)) return;
    const r = await api('/api/ops/simulate-cancellation', { method: 'POST', body: { product: productSel.value, kind: kindSel.value, resource } });
    toast(`Disruption ${r.id} started`, 'success');
    watch(r.id, label);
    loadRecent();
  }));

  function watch(id, label) {
    live?.destroy();
    live = livePanel(id, label, bus);
    clear(panelHost, live.el);
  }

  async function loadRecent() {
    try {
      const r = await api('/api/ops/disruptions');
      const list = (r.disruptions || []).slice(0, 6);
      clear(recentHost, list.length ? h('div.table-wrap', h('table',
        h('thead', h('tr', h('th', 'Started'), h('th', 'Product'), h('th', 'Resource'), h('th', 'Status'), h('th.num', 'Affected'), h('th', h('span.visually-hidden', 'Actions')))),
        h('tbody', list.map((d) => h('tr', h('td', dt(d.createdAt)), h('td', productLabel(d.product)), h('td.small', JSON.stringify(d.resource)),
          h('td', statusPill(d.status)), h('td.num', d.affected ?? '—'),
          h('td', h('button.btn.btn-secondary.btn-sm', { type: 'button', onclick: () => watch(d.id, JSON.stringify(d.resource)) }, 'Watch'))))))) : h('p.empty', 'No disruptions yet.'));
    } catch { clear(recentHost); }
  }

  const el = h('section.card', { 'aria-labelledby': 'sim-h' },
    h('h2#sim-h', 'Simulate supplier cancellation'),
    h('div.row', field('Product', productSel), field('Kind', kindSel), field('Filter resources', filterIn)),
    h('div.row', h('div', { style: 'flex:1' }, field('Resource (flight / hotel / branch / sailing)', resSel))),
    resInfo,
    h('details', h('summary', 'Manual resource (advanced)'), field('Resource JSON sent to the product', manual), h('small#manual-hint.hint', 'Filled automatically when you pick a resource.')),
    h('div.row', { style: 'margin-top:10px' }, goBtn),
    panelHost,
    h('h3', 'Recent disruptions'), recentHost);
  loadResources();
  loadRecent();
  return { el, destroy: () => live?.destroy() };
}

/** Live view of one disruption: SSE outcomes + polling fallback of GET /api/ops/disruptions/:id. */
function livePanel(id, label, bus) {
  const statusEl = h('span');
  const elapsedEl = h('span.small.muted');
  const stats = { affected: h('b', '—'), processed: h('b', '0'), rebooked: h('b', '0'), refundOffered: h('b', '0'), needsHuman: h('b', '0'), latency: h('b', '—') };
  const latencyLabel = h('span');
  const bar = h('span', { style: 'width:0%' });
  const progress = h('div.progress', { role: 'progressbar', 'aria-valuemin': '0', 'aria-valuemax': '100', 'aria-valuenow': '0', 'aria-label': 'Travellers handled' }, bar);
  const feed = h('ul.feed', { 'aria-label': 'Outcomes as they arrive' });
  const announce = h('p.visually-hidden', { role: 'status', 'aria-live': 'polite' });
  const seen = new Set();
  let summary = null;
  let startedAt = null;
  let done = false;

  const el = h('div.live-panel', { role: 'region', 'aria-label': `Live disruption ${id}` },
    h('div.card-head', h('h3', { style: 'margin:0' }, `Live: ${label}`), h('span', statusEl, ' ', elapsedEl)),
    progress,
    h('div.live-stats',
      liveStat('Affected', stats.affected), liveStat('Handled', stats.processed), liveStat('Rebooked', stats.rebooked, 'green'),
      liveStat('Refund offered', stats.refundOffered, 'yellow'), liveStat('Needs human', stats.needsHuman, 'red'),
      h('div.live-stat', h('span.small', 'Max alert latency'), stats.latency, latencyLabel, h('span.small.muted', ` target ${TARGET_MS / 1000} s`))),
    announce, feed, h('p.small.muted', `Disruption id ${id}`));

  function level() {
    const s = summary?.stats || {};
    if (summary?.status === 'failed' || (s.maxNotifyLatencyMs ?? 0) > TARGET_MS) return 'red';
    if (summary?.status !== 'completed') return 'yellow';
    return s.needsHuman ? 'yellow' : 'green';
  }
  function latencyLevel(ms) { return ms == null ? 'grey' : ms <= TARGET_MS / 2 ? 'green' : ms <= TARGET_MS ? 'yellow' : 'red'; }

  function render() {
    if (!summary) return;
    const s = summary.stats || {};
    startedAt = summary.createdAt;
    stats.affected.textContent = s.affected ?? (summary.status === 'processing' ? '…' : '0');
    stats.processed.textContent = String(s.processed ?? 0);
    stats.rebooked.textContent = String(s.rebooked ?? 0);
    stats.refundOffered.textContent = String(s.refundOffered ?? 0);
    stats.needsHuman.textContent = String(s.needsHuman ?? 0);
    stats.latency.textContent = secs(s.maxNotifyLatencyMs);
    const ll = latencyLevel(s.maxNotifyLatencyMs);
    clear(latencyLabel, ' ', pill(ll === 'green' ? 'on target' : ll === 'yellow' ? 'close to limit' : ll === 'red' ? 'over 60 s' : 'waiting', ll));
    const p = s.affected ? Math.round(((s.processed || 0) / s.affected) * 100) : (summary.status === 'completed' ? 100 : 0);
    bar.style.width = `${p}%`; progress.setAttribute('aria-valuenow', String(p));
    clear(statusEl, statusPill(summary.status));
    el.className = `live-panel is-${level()}`;
    for (const o of summary.outcomes || []) addOutcome({ tripItemId: o.tripItemId, outcome: o.outcome, latencyMs: o.notifiedAt ? o.notifiedAt - summary.createdAt : null, tripRef: null });
    if (summary.status !== 'processing' && !done) {
      done = true;
      announce.textContent = `Disruption ${summary.status}. ${s.rebooked || 0} rebooked, ${s.refundOffered || 0} refund offered, ${s.needsHuman || 0} need a person. Max alert latency ${secs(s.maxNotifyLatencyMs)}.`;
      tick();
    }
  }
  function addOutcome(o) {
    if (seen.has(o.tripItemId)) return;
    seen.add(o.tripItemId);
    const lvl = o.outcome === 'rebooked' ? 'green' : o.outcome === 'refund_offered' ? 'yellow' : 'red';
    feed.prepend(h('li', pill(o.outcome.replace(/_/g, ' '), lvl), h('span', o.tripRef ? `Trip ${o.tripRef}` : `Item ${String(o.tripItemId).slice(-8)}`),
      h('span.small.muted', o.latencyMs != null ? `alert after ${secs(o.latencyMs)}` : '')));
  }
  async function refresh() {
    try { summary = await api(`/api/ops/disruptions/${encodeURIComponent(id)}`); render(); } catch (e) { statusEl.textContent = e.message; }
  }
  function tick() {
    if (!startedAt) return;
    const end = summary?.completedAt || Date.now();
    elapsedEl.textContent = `${secs(end - startedAt)} elapsed`;
  }
  const refreshSoon = debounce(refresh, 400);
  const off = bus.on((type, d) => {
    if (type === 'disruption_outcome' && d?.disruptionId === id) {
      addOutcome(d);
      if (summary) { // optimistic counters until the next refresh
        const s = summary.stats ||= {};
        s.processed = (s.processed || 0) + 1;
        const key = d.outcome === 'rebooked' ? 'rebooked' : d.outcome === 'refund_offered' ? 'refundOffered' : 'needsHuman';
        s[key] = (s[key] || 0) + 1;
        if (d.latencyMs != null) s.maxNotifyLatencyMs = Math.max(s.maxNotifyLatencyMs || 0, d.latencyMs);
        // keep seen ids in sync with outcomes list so render() does not double count
        stats.processed.textContent = String(s.processed); stats[key].textContent = String(s[key]);
        stats.latency.textContent = secs(s.maxNotifyLatencyMs);
      }
      refreshSoon();
    } else if (type === 'disruption' && d?.id === id) refresh();
  });
  // Polling fallback: fast when SSE is down, slow safety net when it is up.
  let last = 0;
  const poll = setInterval(() => {
    tick();
    if (done) return;
    const gap = bus.live ? 5000 : 1500;
    if (Date.now() - last >= gap) { last = Date.now(); refresh(); }
  }, 500);
  refresh();
  return { el, destroy() { off(); clearInterval(poll); } };
}
function liveStat(label, valueEl, level) {
  return h('div.live-stat', { style: level ? `border-left:4px solid var(--ops-${level})` : null }, h('span.small', label), valueEl);
}

// =====================================================================================================
// Suppliers
// =====================================================================================================
function suppliersCard() {
  const body = h('tbody');
  const totals = h('span.small.muted');
  const payEl = h('span');
  async function load() {
    try {
      const r = await api('/api/ops/suppliers');
      totals.textContent = `${r.totals.suppliers} suppliers · ${r.totals.down} down · failure rate ${pct(r.totals.failureRate)}`;
      clear(payEl, 'Payments: ', r.payments ? statusPill(r.payments.up ? 'up' : 'down') : pill('unknown'));
      if (!r.suppliers.length) { clear(body, h('tr', h('td', { colspan: '8' }, h('span.empty', 'No suppliers registered yet (product modules not loaded).')))); return; }
      clear(body, ...r.suppliers.map(row));
    } catch (e) { clear(body, h('tr', h('td', { colspan: '8' }, `Could not load suppliers: ${e.message}`))); }
  }
  function row(s) {
    const frIn = h('input', { type: 'number', min: '0', max: '100', step: '1', value: s.settings.failureRate != null ? String(Math.round(s.settings.failureRate * 100)) : '', placeholder: 'default', 'aria-label': `Failure rate % for ${s.label}` });
    const slowIn = h('input', { type: 'number', min: '0', max: '60000', step: '500', value: s.fault?.mode === 'slow' ? String(s.fault.delayMs ?? 3000) : '3000', 'aria-label': `Extra delay ms for ${s.label}` });
    const act = (body2, what) => (ev) => busy(ev.currentTarget, async () => {
      await api(`/api/ops/suppliers/${encodeURIComponent(s.name)}`, { method: 'PUT', body: body2() });
      toast(`${s.label}: ${what}`, 'success'); load();
    });
    const faultTxt = s.fault ? `${s.fault.mode}${s.fault.mode === 'slow' ? ` +${s.fault.delayMs ?? 3000} ms` : ''}${s.fault.ops ? ` (${s.fault.ops.join(',')})` : ''}` : '—';
    return h('tr',
      h('td', h('strong', s.label), h('div.small.muted', s.name)),
      h('td', productLabel(s.product)),
      h('td', statusPill(s.health)),
      h('td.num', `${s.avgMs} ms`),
      h('td.num', `${pct(s.failureRate)}`, h('div.small.muted', `${s.failures}/${s.calls}`)),
      h('td.small', faultTxt),
      h('td', h('div.actions',
        s.up ? h('button.btn.btn-danger.btn-sm', { type: 'button', onclick: act(() => ({ action: 'kill' }), 'killed') }, 'Kill')
          : h('button.btn.btn-sm', { type: 'button', onclick: act(() => ({ action: 'revive' }), 'revived') }, 'Revive'),
        h('span.row', { style: 'gap:4px;align-items:center' }, slowIn,
          h('button.btn.btn-secondary.btn-sm', { type: 'button', onclick: act(() => ({ action: 'slow', delayMs: Number(slowIn.value || 3000) }), 'slowed') }, 'Slow')),
        s.fault && s.fault.mode !== 'down' ? h('button.btn.btn-secondary.btn-sm', { type: 'button', onclick: act(() => ({ action: 'clear' }), 'fault cleared') }, 'Clear') : null)),
      h('td', h('span.row', { style: 'gap:4px;align-items:center' }, frIn, '%',
        h('button.btn.btn-secondary.btn-sm', { type: 'button', onclick: act(() => ({ failureRate: frIn.value === '' ? null : Number(frIn.value) / 100 }), 'failure rate set') }, 'Set'))));
  }
  const el = h('section.card', { 'aria-labelledby': 'sup-h', style: 'margin-top:16px' },
    h('div.card-head', h('h2#sup-h', 'Mock suppliers'), h('span', totals, ' · ', payEl), h('button.btn.btn-secondary.btn-sm', { type: 'button', onclick: () => load() }, 'Refresh')),
    h('div.table-wrap', h('table',
      h('thead', h('tr', h('th', 'Supplier'), h('th', 'Product'), h('th', 'Health'), h('th.num', 'Avg latency'), h('th.num', 'Failure %'), h('th', 'Fault'), h('th', 'Controls'), h('th', 'Random failure rate'))),
      body)));
  load();
  const t = setInterval(load, 10_000);
  return { el, refreshSoon: debounce(load, 500), destroy: () => clearInterval(t) };
}

// =====================================================================================================
// Markups
// =====================================================================================================
function markupsCard(canEdit) {
  const body = h('tbody');
  async function load() {
    try {
      const r = await api('/api/ops/markups');
      clear(body, ...(r.rules.length ? r.rules.map(row) : [h('tr', h('td', { colspan: '6' }, h('span.empty', 'No markup rules — prices have no markup.')))]));
    } catch (e) { clear(body, h('tr', h('td', { colspan: '6' }, e.message))); }
  }
  function save(rule, btn) {
    return busy(btn, async () => { await api('/api/ops/markups', { method: 'PUT', body: rule }); toast('Markup saved', 'success'); load(); });
  }
  function row(r) {
    const pIn = h('input', { type: 'number', min: '0', max: '100', step: '0.5', value: String(r.percent), disabled: !canEdit, 'aria-label': `Percent for ${r.product} ${r.scope} ${r.match}` });
    const fIn = h('input', { type: 'number', min: '0', step: '1', value: String((r.fixedMinor || 0) / 100), disabled: !canEdit, 'aria-label': `Fixed AED for ${r.product} ${r.scope} ${r.match}` });
    return h('tr',
      h('td', productLabel(r.product)), h('td', r.scope), h('td', r.match || h('span.muted', 'all')),
      h('td', pIn, ' %'), h('td', fIn),
      h('td', canEdit ? h('div.actions',
        h('button.btn.btn-sm', { type: 'button', onclick: (ev) => save({ product: r.product, scope: r.scope, match: r.match, percent: Number(pIn.value), fixedMinor: Math.round(Number(fIn.value || 0) * 100) }, ev.currentTarget) }, 'Save'),
        h('button.btn.btn-secondary.btn-sm', { type: 'button', onclick: (ev) => busy(ev.currentTarget, async () => { await api(`/api/ops/markups/${encodeURIComponent(r.id)}`, { method: 'DELETE' }); load(); }) }, 'Delete')) : null));
  }
  const addProd = h('select', PRODUCTS.map((p) => h('option', { value: p }, productLabel(p))));
  const addScope = h('select', ['default', 'route', 'destination', 'supplier'].map((s) => h('option', { value: s }, s)));
  const addMatch = h('input', { type: 'text', placeholder: 'e.g. DXB-LHR, DUBAI, supplier name' });
  const addPct = h('input', { type: 'number', min: '0', max: '100', step: '0.5', value: '8' });
  const addBtn = h('button.btn', { type: 'button' }, 'Add / update rule');
  addBtn.addEventListener('click', () => save({ product: addProd.value, scope: addScope.value, match: addMatch.value, percent: Number(addPct.value) }, addBtn));
  const el = h('section.card', { 'aria-labelledby': 'mk-h' },
    h('h2#mk-h', 'Markups'),
    h('p.small.muted', 'Most specific rule wins: route → destination → supplier → product default. Applied to every search result.'),
    h('div.table-wrap', h('table', h('thead', h('tr', h('th', 'Product'), h('th', 'Scope'), h('th', 'Match'), h('th', 'Percent'), h('th', 'Fixed AED'), h('th', h('span.visually-hidden', 'Actions')))), body)),
    canEdit ? h('div.row', { style: 'margin-top:12px' }, field('Product', addProd), field('Scope', addScope), field('Match', addMatch), field('Percent', addPct), addBtn) : h('p.small.muted', 'Read-only for your role.'));
  load();
  return { el };
}

// =====================================================================================================
// Promo codes
// =====================================================================================================
function promosCard(canEdit) {
  const body = h('tbody');
  const toDateInput = (ms) => (ms ? new Date(ms).toISOString().slice(0, 10) : '');
  async function load() {
    try {
      const r = await api('/api/ops/promos');
      clear(body, ...(r.promos.length ? r.promos.map(row) : [h('tr', h('td', { colspan: '7' }, h('span.empty', 'No promo codes.')))]));
    } catch (e) { clear(body, h('tr', h('td', { colspan: '7' }, e.message))); }
  }
  function row(p) {
    const now = Date.now();
    const state = !p.active ? ['inactive', 'grey'] : (p.validTo && now > p.validTo) ? ['expired', 'grey'] : (p.validFrom && now < p.validFrom) ? ['scheduled', 'yellow']
      : (p.usageLimit != null && p.usedCount >= p.usageLimit) ? ['used up', 'red'] : ['active', 'green'];
    return h('tr',
      h('td', h('strong', p.code), h('div.small.muted', p.label || '')),
      h('td', p.kind === 'percent' ? `${p.value}%` : aed(p.value), p.maxDiscountMinor ? h('div.small.muted', `max ${aed(p.maxDiscountMinor)}`) : null),
      h('td.small', p.products.length ? p.products.map(productLabel).join(', ') : 'All products', p.minSpendMinor ? h('div.muted', `min ${aed(p.minSpendMinor)}`) : null),
      h('td.small', `${toDateInput(p.validFrom) || '…'} → ${toDateInput(p.validTo) || '…'}`),
      h('td.num', `${p.usedCount}${p.usageLimit != null ? ` / ${p.usageLimit}` : ''}`),
      h('td', pill(state[0], state[1])),
      h('td', canEdit ? h('div.actions',
        h('button.btn.btn-secondary.btn-sm', { type: 'button', onclick: (ev) => busy(ev.currentTarget, async () => {
          await api(`/api/ops/promos/${encodeURIComponent(p.code)}`, { method: 'PUT', body: { active: !p.active } }); load();
        }) }, p.active ? 'Deactivate' : 'Activate'),
        h('button.btn.btn-secondary.btn-sm', { type: 'button', onclick: () => fill(p) }, 'Edit')) : null));
  }
  const f = {
    code: h('input', { type: 'text', placeholder: 'SUMMER15', maxlength: '32' }),
    kind: h('select', h('option', { value: 'percent' }, 'Percent'), h('option', { value: 'fixed' }, 'Fixed AED')),
    value: h('input', { type: 'number', min: '0', step: '0.5', value: '10' }),
    products: h('select', { multiple: true, size: '4' }, PRODUCTS.map((p) => h('option', { value: p }, productLabel(p)))),
    minSpend: h('input', { type: 'number', min: '0', step: '1', placeholder: '0' }),
    maxDisc: h('input', { type: 'number', min: '0', step: '1', placeholder: 'none' }),
    from: h('input', { type: 'date' }), to: h('input', { type: 'date' }),
    limit: h('input', { type: 'number', min: '0', step: '1', placeholder: 'unlimited' }),
    label: h('input', { type: 'text', placeholder: 'Shown to travellers' }),
  };
  let editing = null;
  const saveBtn = h('button.btn', { type: 'button' }, 'Create promo code');
  function fill(p) {
    editing = p.code;
    f.code.value = p.code; f.code.disabled = true; f.kind.value = p.kind;
    f.value.value = String(p.kind === 'fixed' ? p.value / 100 : p.value);
    for (const o of f.products.options) o.selected = p.products.includes(o.value);
    f.minSpend.value = p.minSpendMinor ? String(p.minSpendMinor / 100) : '';
    f.maxDisc.value = p.maxDiscountMinor ? String(p.maxDiscountMinor / 100) : '';
    f.from.value = toDateInput(p.validFrom); f.to.value = toDateInput(p.validTo);
    f.limit.value = p.usageLimit != null ? String(p.usageLimit) : '';
    f.label.value = p.label || '';
    saveBtn.textContent = `Save ${p.code}`;
    f.value.focus();
  }
  function reset() { editing = null; f.code.disabled = false; f.code.value = ''; saveBtn.textContent = 'Create promo code'; }
  saveBtn.addEventListener('click', () => busy(saveBtn, async () => {
    const money = (v) => (v === '' ? null : Math.round(Number(v) * 100));
    const body = {
      code: f.code.value.trim(), kind: f.kind.value,
      value: f.kind.value === 'fixed' ? Math.round(Number(f.value.value) * 100) : Number(f.value.value),
      products: [...f.products.selectedOptions].map((o) => o.value),
      minSpendMinor: money(f.minSpend.value) ?? 0, maxDiscountMinor: money(f.maxDisc.value),
      validFrom: f.from.value ? Date.parse(`${f.from.value}T00:00:00+04:00`) : null,
      validTo: f.to.value ? Date.parse(`${f.to.value}T23:59:59+04:00`) : null,
      usageLimit: f.limit.value === '' ? null : Number(f.limit.value), label: f.label.value || null,
    };
    if (editing) await api(`/api/ops/promos/${encodeURIComponent(editing)}`, { method: 'PUT', body });
    else await api('/api/ops/promos', { method: 'POST', body });
    toast(`Promo ${body.code || editing} saved`, 'success');
    reset(); load();
  }));
  const el = h('section.card', { 'aria-labelledby': 'pr-h' },
    h('h2#pr-h', 'Promo codes'),
    h('div.table-wrap', h('table', h('thead', h('tr', h('th', 'Code'), h('th', 'Discount'), h('th', 'Applies to'), h('th', 'Valid'), h('th.num', 'Used'), h('th', 'Status'), h('th', h('span.visually-hidden', 'Actions')))), body)),
    canEdit ? h('details', { style: 'margin-top:12px' }, h('summary', 'Create or edit a promo code'),
      h('div.row', { style: 'margin-top:8px' }, field('Code', f.code), field('Type', f.kind), field('Value (% or AED)', f.value), field('Label', f.label)),
      h('div.row', field('Products (none = all)', f.products), field('Min spend AED', f.minSpend), field('Max discount AED', f.maxDisc), field('Usage limit', f.limit)),
      h('div.row', field('Valid from', f.from), field('Valid to', f.to), saveBtn, h('button.btn.btn-secondary', { type: 'button', onclick: reset }, 'Reset'))) : h('p.small.muted', 'Read-only for your role.'));
  load();
  return { el };
}

export { age };
