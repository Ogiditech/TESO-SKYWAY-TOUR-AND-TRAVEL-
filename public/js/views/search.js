// OWNED BY AGENT 2 — Screen 1: search hub (Flights, Hotels, Cars, Cruises, Flight+Hotel) + recent searches.
import { h, mount, field, select, isoDay, addDays, fmtDate } from '../ui.js';
import { get, listOf } from '../api.js';
import { store } from '../store.js';
import { t } from '../i18n.js';
import { navigate } from '../router.js';

const TABS = ['flights', 'hotels', 'cars', 'cruises', 'package'];
const today = () => isoDay(new Date());

let airportsCache = null;
async function airportList() {
  if (airportsCache) return airportsCache;
  try { airportsCache = listOf(await get('/api/flights/airports', null, { timeoutMs: 4000 }), 'airports'); } catch { airportsCache = []; }
  return airportsCache;
}

function dl(id, values) {
  return h('datalist', { id }, values.map((v) => h('option', { value: v.value }, v.label)));
}

export function go(product, q) {
  const path = '/' + product;
  store.addRecent({ product, query: q, hash: path + '?' + new URLSearchParams(q) });
  navigate(path, q);
}

function num(name, value, min, max) { return h('input', { type: 'number', name, value: String(value), min: String(min), max: String(max), inputmode: 'numeric' }); }
function data(form) { return Object.fromEntries(new FormData(form).entries()); }

function flightForm(pkg = false) {
  const d0 = addDays(today(), 14);
  const tripType = select('tripType', [['return', t('search.return')], ['oneway', t('search.oneway')], ['multicity', t('search.multicity')]], pkg ? 'return' : 'return', pkg ? { disabled: true } : {});
  const leg2 = h('div', { class: 'grid grid-3 leg2', hidden: true },
    field(t('search.from2'), h('input', { name: 'from2', list: 'airports-dl', autocomplete: 'off', placeholder: 'LHR' })),
    field(t('search.to2'), h('input', { name: 'to2', list: 'airports-dl', autocomplete: 'off', placeholder: 'DXB' })),
    field(t('search.date2'), h('input', { type: 'date', name: 'date2', min: today(), value: addDays(d0, 3) })));
  const ret = field(pkg ? t('search.checkOutReturn') : t('search.returnDate'), h('input', { type: 'date', name: 'returnDate', min: today(), value: addDays(d0, 5), required: pkg }));
  tripType.addEventListener('change', () => { ret.hidden = tripType.value !== 'return'; leg2.hidden = tripType.value !== 'multicity'; });
  const form = h('form', {
    class: 'search-form',
    onsubmit: (e) => {
      e.preventDefault();
      const q = data(form);
      q.from = (q.from || '').trim().toUpperCase(); q.to = (q.to || '').trim().toUpperCase();
      if (pkg) q.tripType = 'return';
      if (q.tripType !== 'return') delete q.returnDate;
      if (q.tripType !== 'multicity') { delete q.from2; delete q.to2; delete q.date2; }
      go(pkg ? 'package' : 'flights', q);
    },
  },
  h('div', { class: 'grid grid-3' },
    field(t('search.tripType'), tripType),
    field(t('search.from'), h('input', { name: 'from', list: 'airports-dl', required: true, autocomplete: 'off', placeholder: 'DXB', value: 'DXB' })),
    field(t('search.to'), h('input', { name: 'to', list: 'airports-dl', required: true, autocomplete: 'off', placeholder: 'LHR', value: '' }))),
  h('div', { class: 'grid grid-3' },
    field(t('search.departDate'), h('input', { type: 'date', name: 'date', min: today(), value: d0, required: true })),
    ret,
    field(t('search.cabin'), select('cabin', [['economy', t('cabin.economy')], ['business', t('cabin.business')]], 'economy'))),
  leg2,
  h('div', { class: 'grid grid-3' },
    field(t('search.adults'), num('adults', 1, 1, 9)),
    field(t('search.children'), num('children', 0, 0, 8)),
    field(t('search.infants'), num('infants', 0, 0, 4))),
  pkg ? field(t('search.rooms'), num('rooms', 1, 1, 5)) : null,
  h('button', { class: 'btn btn-primary btn-block', type: 'submit' }, pkg ? t('search.searchPackage') : t('search.searchFlights')),
  h('datalist', { id: 'airports-dl' }));
  airportList().then((list) => {
    const old = form.querySelector('#airports-dl');
    if (old && list.length) old.replaceWith(dl('airports-dl', list.map((a) => ({ value: a.code || a.iata || a.id, label: [a.city, a.name].filter(Boolean).join(' — ') }))));
  });
  return form;
}

function hotelForm() {
  const d0 = addDays(today(), 14);
  const form = h('form', { class: 'search-form', onsubmit: (e) => { e.preventDefault(); go('hotels', data(form)); } },
    field(t('search.destination'), h('input', { name: 'city', required: true, placeholder: t('search.cityOrLandmark'), autocomplete: 'off', value: 'Dubai' })),
    h('div', { class: 'grid grid-2' },
      field(t('search.checkIn'), h('input', { type: 'date', name: 'checkIn', min: today(), value: d0, required: true })),
      field(t('search.checkOut'), h('input', { type: 'date', name: 'checkOut', min: today(), value: addDays(d0, 3), required: true }))),
    h('div', { class: 'grid grid-3' },
      field(t('search.rooms'), num('rooms', 1, 1, 5)),
      field(t('search.adults'), num('adults', 2, 1, 10)),
      field(t('search.children'), num('children', 0, 0, 8))),
    h('button', { class: 'btn btn-primary btn-block', type: 'submit' }, t('search.searchHotels')));
  return form;
}

function carForm() {
  const d0 = addDays(today(), 14);
  const same = h('input', { type: 'checkbox', name: 'sameDropoff', checked: true });
  const drop = field(t('search.dropoff'), h('input', { name: 'dropoff', placeholder: t('search.carLocation'), autocomplete: 'off' }));
  drop.hidden = true;
  same.addEventListener('change', () => { drop.hidden = same.checked; });
  const form = h('form', {
    class: 'search-form',
    onsubmit: (e) => {
      e.preventDefault();
      const q = data(form);
      if (same.checked || !q.dropoff) q.dropoff = q.pickup;
      delete q.sameDropoff;
      go('cars', q);
    },
  },
  field(t('search.pickup'), h('input', { name: 'pickup', required: true, placeholder: t('search.carLocation'), autocomplete: 'off', value: 'DXB' })),
  h('label', { class: 'check' }, same, t('search.sameDropoff')),
  drop,
  h('div', { class: 'grid grid-2' },
    field(t('search.pickupDate'), h('input', { type: 'date', name: 'pickupDate', min: today(), value: d0, required: true })),
    field(t('search.pickupTime'), h('input', { type: 'time', name: 'pickupTime', value: '10:00', required: true }))),
  h('div', { class: 'grid grid-2' },
    field(t('search.dropoffDate'), h('input', { type: 'date', name: 'dropoffDate', min: today(), value: addDays(d0, 4), required: true })),
    field(t('search.dropoffTime'), h('input', { type: 'time', name: 'dropoffTime', value: '10:00', required: true }))),
  field(t('search.driverAge'), num('driverAge', 30, 21, 85), t('search.driverAgeHint')),
  h('button', { class: 'btn btn-primary btn-block', type: 'submit' }, t('search.searchCars')));
  return form;
}

function cruiseForm() {
  const months = [];
  const d = new Date(); d.setDate(1);
  for (let i = 0; i < 18; i++) { const m = new Date(d.getFullYear(), d.getMonth() + i, 1); months.push([isoDay(m).slice(0, 7), fmtDate(m, { month: 'long', year: 'numeric' })]); }
  const form = h('form', {
    class: 'search-form',
    onsubmit: (e) => { e.preventDefault(); const q = data(form); for (const k of Object.keys(q)) if (!q[k]) delete q[k]; go('cruises', q); },
  },
  h('div', { class: 'grid grid-2' },
    field(t('search.cruiseDestination'), select('destination', [['', t('common.any')], ['arabian-gulf', t('dest.arabianGulf')], ['mediterranean', t('dest.mediterranean')], ['caribbean', t('dest.caribbean')], ['northern-europe', t('dest.northernEurope')], ['southeast-asia', t('dest.southeastAsia')]], '')),
    field(t('search.month'), select('month', [['', t('common.any')], ...months], ''))),
  h('div', { class: 'grid grid-3' },
    field(t('search.length'), select('length', [['', t('common.any')], ['3-5', t('cruise.len35')], ['6-9', t('cruise.len69')], ['10-14', t('cruise.len1014')], ['15-30', t('cruise.len15')]], '')),
    field(t('search.departurePort'), select('port', [['', t('search.anyPort')]], '', { 'data-opt': 'departurePorts' })),
    field(t('search.cruiseLine'), select('line', [['', t('common.any')]], '', { 'data-opt': 'lines' }))),
  field(t('search.guests'), num('guests', 2, 1, 8)),
  h('button', { class: 'btn btn-primary btn-block', type: 'submit' }, t('search.searchCruises')));
  cruiseOptions().then((o) => {
    for (const sel of form.querySelectorAll('select[data-opt]')) {
      for (const x of o[sel.dataset.opt] || []) sel.appendChild(h('option', { value: x.code }, x.name || x.code));
    }
  });
  return form;
}

let cruiseOpts = null;
async function cruiseOptions() {
  if (!cruiseOpts) { try { cruiseOpts = await get('/api/cruises/options', null, { timeoutMs: 4000 }); } catch { cruiseOpts = {}; } }
  return cruiseOpts;
}

const FORMS = { flights: () => flightForm(false), hotels: hotelForm, cars: carForm, cruises: cruiseForm, package: () => flightForm(true) };

export default function searchView(el, { query }) {
  let active = TABS.includes(query.tab) ? query.tab : (store.scratch.searchTab || 'flights');
  const panel = h('div', { class: 'card', role: 'tabpanel', id: 'search-panel', tabindex: '0' });
  const tabBtns = TABS.map((k) => h('button', {
    class: 'tab', role: 'tab', type: 'button', id: 'tab-' + k, 'aria-controls': 'search-panel',
    onclick: () => select_(k, true),
    onkeydown: (e) => {
      const i = TABS.indexOf(k);
      const dir = document.documentElement.dir === 'rtl' ? -1 : 1;
      if (e.key === 'ArrowRight') { e.preventDefault(); select_(TABS[(i + dir + TABS.length) % TABS.length], true); }
      if (e.key === 'ArrowLeft') { e.preventDefault(); select_(TABS[(i - dir + TABS.length) % TABS.length], true); }
      if (e.key === 'Home') { e.preventDefault(); select_(TABS[0], true); }
      if (e.key === 'End') { e.preventDefault(); select_(TABS[TABS.length - 1], true); }
    },
  }, t('tab.' + k)));
  function select_(k, focus) {
    active = k; store.scratch.searchTab = k;
    tabBtns.forEach((b, i) => { const on = TABS[i] === k; b.setAttribute('aria-selected', on ? 'true' : 'false'); b.tabIndex = on ? 0 : -1; if (on && focus) b.focus(); });
    panel.setAttribute('aria-labelledby', 'tab-' + k);
    mount(panel, h('h2', { class: 'sr-only' }, t('tab.' + k)), k === 'package' ? h('p', { class: 'small muted' }, t('search.packageHint')) : null, FORMS[k]());
  }

  const recent = store.recent();
  const recentBox = recent.length ? h('section', { class: 'card', 'aria-labelledby': 'recent-h' },
    h('div', { class: 'row between' }, h('h2', { id: 'recent-h' }, t('search.recent')),
      h('button', { class: 'btn btn-ghost btn-sm', type: 'button', onclick: (e) => { store.clearRecent(); e.target.closest('section').remove(); } }, t('common.clear'))),
    h('ul', { class: 'plain-list recent-list' }, recent.map((r) => h('li', null,
      h('a', { href: '#' + r.hash }, h('span', { class: 'chip' }, t('tab.' + r.product)), ' ', describe(r)))))) : null;

  mount(el,
    h('section', { class: 'hero' }, h('h1', null, t('search.heading')), h('p', null, t('search.sub'))),
    h('div', { class: 'tabs', role: 'tablist', 'aria-label': t('search.tabsLabel') }, tabBtns),
    panel, recentBox);
  select_(active, false);
}

function describe(r) {
  const q = r.query || {};
  switch (r.product) {
    case 'flights': case 'package': return `${q.from || ''} → ${q.to || ''} · ${fmtDate(q.date)}${q.returnDate ? ' – ' + fmtDate(q.returnDate) : ''}`;
    case 'hotels': return `${q.city || ''} · ${fmtDate(q.checkIn)} – ${fmtDate(q.checkOut)}`;
    case 'cars': return `${q.pickup || ''} · ${fmtDate(q.pickupDate)} – ${fmtDate(q.dropoffDate)}`;
    case 'cruises': return [q.destination ? t('dest.' + camel(q.destination)) : t('common.any'), q.month].filter(Boolean).join(' · ');
    default: return '';
  }
}
const camel = (s) => s.replace(/-(\w)/g, (_, c) => c.toUpperCase());
