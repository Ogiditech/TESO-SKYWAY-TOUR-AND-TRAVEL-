// OWNED BY AGENT 2 — shared pieces for result screens: search call, partial banner, filter drawer, lazy list.
import { h, mount, errorCard, spinnerCard, fmtDate, money } from './ui.js';
import { get, listOf } from './api.js';
import { t } from './i18n.js';

/** Calls GET /api/<product>/search and normalises { results, partial, suppliersFailed, cachedAt }. */
export async function search(product, query, opts) {
  const data = await get(`/api/${product}/search`, query, { timeoutMs: 15000, ...opts });
  return {
    results: listOf(data, 'results', 'offers', 'flights', 'hotels', 'cars', 'cruises', 'sailings'),
    partial: !!data?.partial,
    suppliersFailed: data?.suppliersFailed || [],
    cachedAt: data?.cachedAt || null,
    raw: data,
  };
}

export function partialBanner(res) {
  if (!res?.partial && !(res?.suppliersFailed || []).length) return null;
  return h('div', { class: 'card card-warn small', role: 'status' }, t('results.partial', { n: (res.suppliersFailed || []).length || 1 }));
}

/** Layout: filters (collapsible on phones) + results column. */
export function resultsLayout({ title, subtitle, filters, toolbar, list, extra }) {
  const filtersId = 'filters-' + Math.random().toString(36).slice(2, 7);
  const toggle = h('button', { class: 'btn btn-secondary btn-sm filters-toggle', type: 'button', 'aria-expanded': 'false', 'aria-controls': filtersId,
    onclick: () => { const open = aside.classList.toggle('open'); toggle.setAttribute('aria-expanded', open ? 'true' : 'false'); } }, t('results.filters'));
  const aside = h('aside', { class: 'filters card', id: filtersId, 'aria-label': t('results.filters') }, filters);
  return h('div', { class: 'stack' },
    h('div', { class: 'row between' }, h('div', null, h('h1', null, title), subtitle ? h('p', { class: 'muted small' }, subtitle) : null), filters ? toggle : null),
    extra || null,
    h('div', { class: 'results-layout' }, filters ? aside : null, h('section', { class: 'results-col stack', 'aria-label': t('results.list') }, toolbar, list)));
}

/** Sort select. options: [[value, labelKey]] */
export function sortSelect(options, value, onchange) {
  const id = 'sort-' + Math.random().toString(36).slice(2, 7);
  return h('div', { class: 'row sort-row' },
    h('label', { for: id, class: 'small' }, t('results.sortBy')),
    h('select', { id, onchange: (e) => onchange(e.target.value), class: 'sort-select' },
      options.map(([v, k]) => h('option', { value: v, selected: v === value }, t(k)))));
}

/** Renders items lazily: first `page` cards, then a "show more" button. */
export function lazyList(items, renderItem, { page = 15, emptyText } = {}) {
  const ul = h('ul', { class: 'result-list plain-list' });
  const wrap = h('div', null, h('p', { class: 'sr-only', role: 'status' }, t('results.count', { n: items.length })), ul);
  let shown = 0;
  const more = h('button', { class: 'btn btn-secondary btn-block', type: 'button', onclick: () => { const firstNew = shown; next(); ul.children[firstNew]?.querySelector('a,button')?.focus(); } }, t('results.showMore'));
  function next() {
    const frag = document.createDocumentFragment();
    for (const it of items.slice(shown, shown + page)) frag.appendChild(h('li', null, renderItem(it)));
    shown = Math.min(items.length, shown + page);
    ul.appendChild(frag);
    if (shown >= items.length) more.remove(); else if (!more.isConnected) wrap.appendChild(more);
  }
  if (!items.length) { wrap.appendChild(h('div', { class: 'card empty' }, emptyText || t('results.none'))); return wrap; }
  next();
  return wrap;
}

/** Checkbox group filter. */
export function checkGroup(legend, values, selected, onchange) {
  return h('fieldset', null, h('legend', null, legend),
    values.map(([v, label]) => {
      const cb = h('input', { type: 'checkbox', value: v, checked: selected.has(v), onchange: () => { cb.checked ? selected.add(v) : selected.delete(v); onchange(); } });
      return h('label', { class: 'check' }, cb, label);
    }));
}

/** Range filter (max). */
export function rangeFilter(label, { min, max, step = 1, value, format = (v) => v, onchange }) {
  const id = 'rng-' + Math.random().toString(36).slice(2, 7);
  const out = h('output', { for: id, class: 'small' }, format(value));
  const input = h('input', { type: 'range', id, min: String(min), max: String(max), step: String(step), value: String(value),
    oninput: (e) => { out.textContent = format(Number(e.target.value)); }, onchange: (e) => onchange(Number(e.target.value)) });
  return h('div', { class: 'field' }, h('label', { for: id }, label), input, out);
}

/** Horizontal price calendar strip. days: [{date:'YYYY-MM-DD', priceMinor}] */
export function calendarStrip(days, selected, onPick, { label } = {}) {
  if (!days.length) return null;
  const min = Math.min(...days.filter((d) => d.priceMinor != null).map((d) => d.priceMinor));
  return h('nav', { class: 'cal-strip', 'aria-label': label || t('results.priceCalendar') },
    h('ul', { class: 'plain-list cal-list' }, days.map((d) => h('li', null,
      h('button', {
        type: 'button', class: 'cal-day' + (d.date === selected ? ' selected' : '') + (d.priceMinor === min ? ' cheapest' : ''),
        'aria-current': d.date === selected ? 'date' : null, disabled: d.priceMinor == null && !d.available,
        onclick: () => onPick(d.date),
        'aria-label': `${fmtDate(d.date, { weekday: 'long', day: 'numeric', month: 'long' })}: ${d.priceMinor != null ? t('results.from') + ' ' + money(d.priceMinor) : t('results.noFlights')}`,
      },
      h('span', { class: 'cal-dow' }, d.label || fmtDate(d.date, { weekday: 'short' })),
      h('span', { class: 'cal-date' }, d.sublabel || fmtDate(d.date, { day: 'numeric', month: 'short' })),
      h('span', { class: 'cal-price' }, d.priceMinor != null ? money(d.priceMinor).replace(/\.00(?=\D*$)/, '') : '—'))))));
}

export async function runSearch(el, fn) {
  mount(el, spinnerCard(t('results.searching')));
  try { await fn(); } catch (e) { mount(el, errorCard(e, () => runSearch(el, fn))); }
}
