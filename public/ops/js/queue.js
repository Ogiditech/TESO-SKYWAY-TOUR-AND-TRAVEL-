// Screen 9 — Help queue (live) + trip search + trip view (PII only via role-gated, audited endpoint) + book on behalf.
import { api } from './api.js';
import { h, clear, aed, dt, dateOnly, age, pill, statusPill, toast, busy, field, debounce, productLabel } from './util.js';

const SERVICE = ['consultant', 'ops', 'admin'];
const PRODUCTS = ['flights', 'hotels', 'cars', 'cruises'];

export function renderQueue({ user, bus, main, setCleanup }) {
  if (!SERVICE.includes(user.role)) {
    clear(main, h('h1', 'Help queue & trip search'), h('section.card', h('p.restricted', 'Restricted — the help queue and trip search are for consultants, operations staff and admins.')));
    setCleanup(() => {});
    return;
  }
  const timers = [];
  const offs = [];

  // ---------------- queue ----------------
  const qBody = h('tbody');
  const qCounts = h('span.small.muted', { 'aria-live': 'polite' });
  const showResolved = h('input', { type: 'checkbox' });
  let queueItems = [];
  let loadedAt = Date.now();
  async function loadQueue() {
    try {
      const r = await api(`/api/ops/queue${showResolved.checked ? '?all=1' : ''}`);
      queueItems = r.items; loadedAt = Date.now();
      qCounts.textContent = `${r.counts.open} open · ${r.counts.assigned} assigned`;
      renderQueueRows();
    } catch (e) { clear(qBody, h('tr', h('td', { colspan: '8' }, `Could not load queue: ${e.message}`))); }
  }
  function renderQueueRows() {
    if (!queueItems.length) { clear(qBody, h('tr', h('td', { colspan: '8' }, h('span.empty', 'Nothing needs a person right now.')))); return; }
    const drift = Date.now() - loadedAt;
    clear(qBody, ...queueItems.map((q) => {
      const ageMs = q.ageMs + drift;
      const ageLevel = q.status === 'resolved' ? 'grey' : ageMs > 30 * 60_000 ? 'red' : ageMs > 10 * 60_000 ? 'yellow' : 'green';
      return h('tr',
        h('td', pill(age(ageMs), ageLevel, `Waiting since ${dt(q.createdAt)}`)),
        h('td', q.tripRef ? h('button.btn-link', { type: 'button', onclick: () => openTrip(q.tripRef) }, q.tripRef) : h('span.muted', '—')),
        h('td', q.traveller || h('span.muted', '—')),
        h('td.small', q.itemTitle || '—', q.product ? h('div.muted', productLabel(q.product)) : null),
        h('td.small', q.reason, h('div.muted', q.source)),
        h('td', statusPill(q.status), q.itemStatus ? h('div', { style: 'margin-top:2px' }, statusPill(q.itemStatus)) : null),
        h('td.small', q.assignee || h('span.muted', 'unassigned'), q.note ? h('div.muted', q.note) : null),
        h('td', h('div.actions',
          q.status !== 'resolved' && q.status !== 'assigned' ? h('button.btn.btn-sm', { type: 'button', onclick: (ev) => act(ev, q, 'assign') }, 'Assign to me') : null,
          q.status !== 'resolved' ? h('button.btn.btn-secondary.btn-sm', { type: 'button', onclick: (ev) => act(ev, q, 'resolve') }, 'Resolve') : null,
          q.status === 'resolved' ? h('button.btn.btn-secondary.btn-sm', { type: 'button', onclick: (ev) => act(ev, q, 'reopen') }, 'Reopen') : null)));
    }));
  }
  function act(ev, q, action) {
    let note;
    if (action === 'resolve') {
      // eslint-disable-next-line no-alert
      note = window.prompt('Resolution note (what was done for the traveller)?', '');
      if (note === null) return;
    }
    busy(ev.currentTarget, async () => {
      await api(`/api/ops/queue/${encodeURIComponent(q.id)}/${action}`, { method: 'POST', body: note !== undefined ? { note } : {} });
      toast(action === 'assign' ? 'Assigned to you' : action === 'resolve' ? 'Resolved' : 'Reopened', 'success');
      loadQueue();
    });
  }
  showResolved.addEventListener('change', loadQueue);

  // ---------------- search ----------------
  const sq = h('input', { type: 'search', placeholder: 'Booking ref, traveller name, supplier ref…' });
  const sp = h('select', h('option', { value: '' }, 'Any product'), PRODUCTS.map((p) => h('option', { value: p }, productLabel(p))));
  const ss = h('input', { type: 'text', placeholder: 'Supplier name' });
  const sf = h('input', { type: 'date' });
  const st = h('input', { type: 'date' });
  const sstat = h('select', h('option', { value: '' }, 'Any status'), ['confirmed', 'rebooked', 'refund_offered', 'needs_human', 'cancelled', 'refunded'].map((s) => h('option', { value: s }, s.replace(/_/g, ' '))));
  const sBtn = h('button.btn', { type: 'submit' }, 'Search');
  const sBody = h('tbody');
  const sCount = h('span.small.muted', { 'aria-live': 'polite' });
  const searchForm = h('form.row', { role: 'search', 'aria-label': 'Trip search' },
    h('div', { style: 'flex:2;min-width:220px' }, field('Search', sq)), field('Product', sp), field('Supplier', ss), field('Travel/booking from', sf), field('to', st), field('Item status', sstat), sBtn);
  async function search() {
    const p = new URLSearchParams();
    if (sq.value.trim()) p.set('q', sq.value.trim());
    if (sp.value) p.set('product', sp.value);
    if (ss.value.trim()) p.set('supplier', ss.value.trim());
    if (sf.value) p.set('from', sf.value);
    if (st.value) p.set('to', st.value);
    if (sstat.value) p.set('status', sstat.value);
    try {
      const r = await api(`/api/ops/trips/search?${p}`);
      sCount.textContent = `${r.count} trip${r.count === 1 ? '' : 's'} found`;
      clear(sBody, ...(r.results.length ? r.results.map((t) => h('tr',
        h('td', h('button.btn-link', { type: 'button', onclick: () => openTrip(t.ref) }, t.ref)),
        h('td', t.leadTraveller || h('span.muted', '—'), t.travellers > 1 ? h('span.small.muted', ` +${t.travellers - 1}`) : null),
        h('td.small', t.products.map(productLabel).join(', ')),
        h('td.small', t.suppliers.join(', ') || '—'),
        h('td.small', dateOnly(t.startAt)),
        h('td.small', dt(t.createdAt)),
        h('td', h('span.actions', ...uniqueStatuses(t.items).map(statusPill))),
        h('td.num', aed(t.totalAedMinor)))) : [h('tr', h('td', { colspan: '8' }, h('span.empty', 'No trips match.')))]));
    } catch (e) { toast(e.message, 'error'); }
  }
  searchForm.addEventListener('submit', (ev) => { ev.preventDefault(); busy(sBtn, search); });

  // ---------------- book on behalf (standalone) ----------------
  const bobIn = h('input', { type: 'text', placeholder: 'traveller@example.com or user id' });
  const bobBtn = h('button.btn', { type: 'button' }, 'Book on behalf');
  const bobOut = h('div', { 'aria-live': 'polite' });
  bobBtn.addEventListener('click', () => busy(bobBtn, async () => {
    const v = bobIn.value.trim();
    if (!v) throw new Error('Enter the traveller’s email or user id');
    const r = await api('/api/ops/book-on-behalf', { method: 'POST', body: v.includes('@') ? { email: v } : { userId: v } });
    showBasket(bobOut, r);
  }));

  const detailHost = h('section.card.detail#trip-detail', { hidden: true, tabindex: '-1', 'aria-live': 'polite' });

  clear(main,
    h('h1', 'Help queue & trip search'),
    h('section.card', { 'aria-labelledby': 'q-h' },
      h('div.card-head', h('h2#q-h', 'Trips needing a person'), qCounts,
        h('label.small', showResolved, ' show resolved'),
        h('button.btn.btn-secondary.btn-sm', { type: 'button', onclick: () => loadQueue() }, 'Refresh')),
      h('div.table-wrap', h('table', { 'aria-describedby': 'q-h' },
        h('thead', h('tr', h('th', 'Waiting'), h('th', 'Trip'), h('th', 'Traveller'), h('th', 'Item'), h('th', 'Reason'), h('th', 'Status'), h('th', 'Assignee'), h('th', h('span.visually-hidden', 'Actions')))),
        qBody))),
    h('div.grid.grid-3', { style: 'margin-top:16px' },
      h('section.card.span-2', { 'aria-labelledby': 's-h' },
        h('div.card-head', h('h2#s-h', 'Search trips'), sCount), searchForm,
        h('div.table-wrap', { style: 'margin-top:12px' }, h('table',
          h('thead', h('tr', h('th', 'Ref'), h('th', 'Traveller'), h('th', 'Products'), h('th', 'Suppliers'), h('th', 'Travel'), h('th', 'Booked'), h('th', 'Status'), h('th.num', 'Total'))),
          sBody))),
      h('section.card', { 'aria-labelledby': 'b-h' }, h('h2#b-h', 'Book on a traveller’s behalf'),
        h('p.small.muted', 'Creates a basket owned by the traveller. Every on-behalf booking is audited.'),
        h('div.row', h('div', { style: 'flex:1' }, field('Traveller email or user id', bobIn)), bobBtn), bobOut)),
    detailHost);

  // ---------------- trip detail ----------------
  async function openTrip(ref) {
    detailHost.hidden = false;
    clear(detailHost, h('p.empty', `Loading trip ${ref}…`));
    detailHost.focus();
    let t;
    try { t = await api(`/api/ops/trips/${encodeURIComponent(ref)}`); } catch (e) { clear(detailHost, h('p.error', e.message)); return; }
    const piiHost = h('div');
    const bobHost = h('div', { 'aria-live': 'polite' });
    const showPii = h('button.btn.btn-secondary', { type: 'button' }, 'Show passport / licence details');
    showPii.addEventListener('click', () => busy(showPii, async () => {
      try {
        const r = await api(`/api/trips/${encodeURIComponent(t.ref)}/travellers`);
        const list = Array.isArray(r) ? r : (r.travellers || []);
        clear(piiHost, h('p.small.muted', 'This view was recorded in the audit log.'), h('div.table-wrap', h('table',
          h('thead', h('tr', h('th', '#'), h('th', 'Name'), h('th', 'Type'), h('th', 'Date of birth'), h('th', 'Nationality'), h('th', 'Passport'), h('th', 'Expiry'), h('th', 'Licence'))),
          h('tbody', list.map((p) => h('tr', h('td', p.idx + 1), h('td', [p.firstName, p.lastName].filter(Boolean).join(' ')), h('td', p.type), h('td', p.dob || '—'),
            h('td', p.nationality || '—'), h('td', p.passportNumber || '—'), h('td', p.passportExpiry || '—'), h('td', p.licenceNumber || '—')))))));
        showPii.hidden = true;
      } catch (e) {
        if (e.status === 403 || e.status === 401) clear(piiHost, h('p.restricted', { role: 'note' }, 'Restricted — your role is not allowed to see traveller documents.'));
        else throw e;
      }
    }));
    const bobTrip = h('button.btn', { type: 'button' }, 'Book on behalf of this traveller');
    bobTrip.addEventListener('click', () => busy(bobTrip, async () => {
      const r = await api('/api/ops/book-on-behalf', { method: 'POST', body: { tripRef: t.ref } });
      showBasket(bobHost, r);
    }));
    clear(detailHost,
      h('div.card-head', h('h2', `Trip ${t.ref}`), h('span', statusPill(t.status), ' ', h('span.small.muted', `booked ${dt(t.createdAt)} · ${aed(t.totalAedMinor)}`)),
        h('button.btn.btn-secondary.btn-sm', { type: 'button', onclick: () => { detailHost.hidden = true; } }, 'Close')),
      h('h3', 'Items'),
      h('div.table-wrap', h('table',
        h('thead', h('tr', h('th', 'Product'), h('th', 'Item'), h('th', 'Supplier'), h('th', 'Dates'), h('th', 'Status'), h('th.num', 'Paid'), h('th', 'Documents'), h('th', 'History'), h('th', h('span.visually-hidden', 'Actions')))),
        h('tbody', t.items.map((i) => h('tr',
          h('td', productLabel(i.product)), h('td', i.title), h('td.small', i.supplier || '—', i.supplierRef ? h('div.muted', i.supplierRef) : null),
          h('td.small', `${dt(i.startAt)} → ${dt(i.endAt)}`), h('td', statusPill(i.status)), h('td.num', aed(i.paidAedMinor)),
          h('td.small', (i.documents || []).map((d) => d.title || d.type).join(', ') || '—'),
          h('td.small', (i.history || []).slice(-3).map((x) => h('div', `${x.event || x.status || 'change'}${x.at ? ` · ${dt(x.at)}` : ''}`))),
          h('td', ['cancelled', 'refunded', 'cancelling'].includes(i.status) ? null : h('button.btn.btn-secondary.btn-sm', { type: 'button', onclick: (ev) => cancelItem(ev, t.ref, i) }, 'Cancel & refund'))))))),
      t.refundOffers?.length ? h('p.small', 'Refund offers: ', t.refundOffers.map((o) => h('span', statusPill(o.status), ` ${aed(o.amountAedMinor)} `))) : null,
      t.helpRequests?.length ? h('p.small', `Help requests: ${t.helpRequests.length} (${t.helpRequests.filter((x) => x.status !== 'resolved').length} open)`) : null,
      h('h3', 'Travellers'),
      h('ul', t.travellers.map((p) => h('li', `${[p.firstName, p.lastName].filter(Boolean).join(' ') || 'Traveller'} (${p.type})`,
        p.hasPassport ? h('span.small.muted', ' · passport on file') : null, p.hasLicence ? h('span.small.muted', ' · licence on file') : null))),
      showPii, piiHost,
      h('h3', 'Book on behalf'), bobTrip, bobHost);
  }
  function cancelItem(ev, ref, item) {
    // eslint-disable-next-line no-alert
    if (!window.confirm(`Cancel "${item.title}" for the traveller and refund per the supplier’s rules?`)) return;
    busy(ev.currentTarget, async () => {
      await api(`/api/trips/${encodeURIComponent(ref)}/items/${encodeURIComponent(item.id)}/cancel`, { method: 'POST', body: {} });
      toast('Item cancelled', 'success'); openTrip(ref); loadQueue();
    });
  }

  // ---------------- live updates ----------------
  loadQueue();
  search();
  const reload = debounce(loadQueue, 600);
  offs.push(bus.on((type) => { if (['help_request', 'queue', 'disruption_outcome', 'disruption'].includes(type)) reload(); }));
  timers.push(setInterval(() => (bus.live ? renderQueueRows() : loadQueue()), 15_000));
  setCleanup(() => { timers.forEach(clearInterval); offs.forEach((f) => f()); });
}

function uniqueStatuses(items) { return [...new Set(items.map((i) => i.status))]; }

function showBasket(host, r) {
  const copy = h('button.btn.btn-secondary.btn-sm', { type: 'button', onclick: async () => { try { await navigator.clipboard.writeText(r.basketId); toast('Basket id copied'); } catch { toast('Copy failed', 'error'); } } }, 'Copy id');
  clear(host, h('div.restricted', { style: 'border-style:solid;background:#F3FAF6;color:inherit' },
    h('p', h('strong', 'Basket created '), h('code', r.basketId), ' ', copy),
    h('p.small', `Owner: ${r.travellerName || r.travellerId}. ${r.howTo || ''}`)));
  toast('Basket created for the traveller', 'success');
}
