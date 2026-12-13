// OWNED BY AGENT 2 — Screen 5a: cruise results + price calendar (cheapest per month), filters, sort.
import { h, mount, money, fmtDate, pick } from '../ui.js';
import { get } from '../api.js';
import { t } from '../i18n.js';
import { navigate } from '../router.js';
import { search, partialBanner, resultsLayout, sortSelect, lazyList, checkGroup, rangeFilter, runSearch, calendarStrip } from '../results.js';

export function cruiseApiQuery(q) {
  return { destination: q.destination, month: q.month, length: q.length, port: q.port, line: q.line, guests: q.guests || 2 };
}
const CAT = ['inside', 'oceanview', 'balcony', 'suite'];

export function normCruise(r) {
  return {
    id: pick(r, 'sailingId', 'id'), raw: r,
    line: r.line?.name || r.line || '', lineCode: r.line?.code, ship: r.ship?.name || r.ship || '', route: r.route?.name || r.routeName || '',
    destination: r.destination?.name || r.destination || '', destCode: r.destination?.code, port: r.departurePort?.name || r.departurePort || '',
    departAt: r.departAt, returnAt: r.returnAt, nights: r.nights, ports: r.ports || [],
    priceMinor: pick(r, 'fromPriceMinor', 'priceMinor', 'totalMinor'), depositMinor: pick(r, 'depositFromMinor', 'depositMinor'),
    finalDueAt: r.finalDueAt, fullPaymentNow: r.fullPaymentNow, soldOut: !!r.soldOut, categories: r.categories || [],
  };
}

export default async function cruisesView(el, { query }) {
  const q = { ...query };
  const state = { sort: 'price', lines: new Set(), cats: new Set(), maxPrice: null };
  await runSearch(el, async () => {
    const calQ = { ...cruiseApiQuery(q) }; delete calQ.month;
    const [res, cal] = await Promise.all([search('cruises', cruiseApiQuery(q)), get('/api/cruises/calendar', calQ, { timeoutMs: 10000 }).catch(() => null)]);
    const all = res.results.map(normCruise).filter((c) => c.id);
    const prices = all.map((c) => c.priceMinor).filter((p) => p != null);
    const maxP = prices.length ? Math.max(...prices) : 0, minP = prices.length ? Math.min(...prices) : 0;
    state.maxPrice = maxP;
    const listBox = h('div');
    const lines = [...new Set(all.map((c) => c.line).filter(Boolean))].sort();
    const guests = Number(q.guests || 2);

    function apply() {
      let list = all.filter((c) => (!state.lines.size || state.lines.has(c.line)) && (state.maxPrice == null || c.priceMinor == null || c.priceMinor <= state.maxPrice)
        && (!state.cats.size || c.categories.some((x) => state.cats.has(x.category) && x.available)));
      const by = {
        price: (a, b) => (a.soldOut - b.soldOut) || (a.priceMinor ?? 1e15) - (b.priceMinor ?? 1e15),
        date: (a, b) => (a.departAt ?? 0) - (b.departAt ?? 0),
        length: (a, b) => (a.nights ?? 0) - (b.nights ?? 0),
      }[state.sort];
      list = [...list].sort(by);
      mount(listBox, lazyList(list, card, { emptyText: all.length ? t('results.noneFiltered') : t('cruises.none') }));
    }
    function card(c) {
      const href = '#/cruises/' + encodeURIComponent(c.id) + '?guests=' + guests;
      return h('article', { class: 'card result-card' },
        h('div', { class: 'result-main' },
          h('h2', { class: 'h3' }, h('a', { href }, c.route || c.destination)),
          h('div', { class: 'small muted' }, [c.line, c.ship].filter(Boolean).join(' · ')),
          h('div', { class: 'small' }, `${fmtDate(c.departAt)} – ${fmtDate(c.returnAt)} · ${t('cruises.nightsN', { n: c.nights })} · ${t('cruises.from', { port: c.port })}`),
          c.ports.length ? h('div', { class: 'small muted' }, t('cruises.ports') + ': ' + c.ports.map((p) => p.name || p.port || p).join(' · ')) : null,
          h('div', { class: 'row small cat-chips' }, c.categories.map((x) => h('span', { class: 'chip cat-' + x.category }, `${t('cat.' + x.category)} ${x.fromPriceMinor != null ? money(x.fromPriceMinor) : '✕'}`)))),
        h('div', { class: 'result-side' },
          c.soldOut ? h('span', { class: 'status status-bad' }, t('cruises.soldOut')) : h('div', null, h('span', { class: 'small muted' }, t('results.from') + ' '), h('span', { class: 'price' }, money(c.priceMinor))),
          h('div', { class: 'small muted' }, t('cruises.perCabin', { n: guests })),
          c.depositMinor != null && !c.fullPaymentNow ? h('div', { class: 'small' }, t('cruises.depositNow', { p: money(c.depositMinor) })) : null,
          c.finalDueAt ? h('div', { class: 'small muted' }, t('cruises.finalDue', { date: fmtDate(c.finalDueAt) })) : c.fullPaymentNow ? h('div', { class: 'small muted' }, t('cruises.fullNow')) : null,
          c.soldOut ? null : h('a', { class: 'btn btn-primary', href }, t('cruises.chooseCabin'))));
    }
    const months = (cal?.months || []).map((m) => ({ date: m.month, priceMinor: m.fromPriceMinor, label: fmtDate(m.month + '-01', { month: 'short' }), sublabel: m.month.slice(0, 4) }));
    const strip = months.length ? calendarStrip(months, q.month || '', (m) => navigate('/cruises', { ...q, month: m === q.month ? '' : m }), { label: t('cruises.calendar') }) : null;
    const filters = h('div', null,
      lines.length ? checkGroup(t('cruises.line'), lines.map((l) => [l, l]), state.lines, apply) : null,
      checkGroup(t('cruises.cabinType'), CAT.map((c) => [c, t('cat.' + c)]), state.cats, apply),
      maxP > minP ? rangeFilter(t('results.maxPrice'), { min: minP, max: maxP, step: 100, value: maxP, format: (v) => money(v), onchange: (v) => { state.maxPrice = v; apply(); } }) : null);
    mount(el, resultsLayout({
      title: t('cruises.heading'),
      subtitle: [q.destination ? t('dest.' + q.destination.replace(/-(\w)/g, (_, x) => x.toUpperCase())) : t('common.anyDest'), q.month ? fmtDate(q.month + '-01', { month: 'long', year: 'numeric' }) : null, t('cruises.guestsN', { n: guests })].filter(Boolean).join(' · '),
      extra: h('div', { class: 'stack' }, strip ? h('div', null, h('h2', { class: 'h3' }, t('cruises.calendar')), strip, q.month ? h('button', { class: 'btn btn-ghost btn-sm', type: 'button', onclick: () => navigate('/cruises', { ...q, month: '' }) }, t('cruises.allMonths')) : null) : null, partialBanner(res)),
      filters,
      toolbar: sortSelect([['price', 'sort.price'], ['date', 'sort.date'], ['length', 'sort.length']], state.sort, (v) => { state.sort = v; apply(); }),
      list: listBox,
    }));
    apply();
  });
}
