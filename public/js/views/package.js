// OWNED BY AGENT 2 — Flight + Hotel package: searches both in parallel, pick one of each, combined price, adds both
// (hotel linked to the flight so date changes follow it).
import { h, mount, money, fmtDate } from '../ui.js';
import { get, listOf } from '../api.js';
import { t } from '../i18n.js';
import { navigate } from '../router.js';
import { search, partialBanner, runSearch } from '../results.js';
import { apiQuery, normFlight, segmentLine } from './flights.js';
import { hotelApiQuery, normHotel, stars, nightsBetween } from './hotels.js';
import { addToBasket } from '../basket.js';

export default async function packageView(el, { query }) {
  const q = { ...query };
  if (!q.from || !q.to || !q.date || !q.returnDate) { navigate('/', { tab: 'package' }); return; }
  await runSearch(el, async () => {
    let city = q.to;
    try {
      const ap = listOf(await get('/api/flights/airports', null, { timeoutMs: 4000 }), 'airports').find((a) => (a.code || a.iata) === q.to);
      if (ap?.city) city = ap.city;
    } catch { /* use code */ }
    const hq = { city, checkIn: q.date, checkOut: q.returnDate, rooms: q.rooms || 1, adults: q.adults || 1, children: q.children || 0 };
    const [fr, hr] = await Promise.allSettled([search('flights', apiQuery({ ...q, tripType: 'return' })), search('hotels', hotelApiQuery(hq))]);
    const flights = fr.status === 'fulfilled' ? fr.value.results.map(normFlight).filter((f) => f.priceMinor != null).sort((a, b) => a.priceMinor - b.priceMinor).slice(0, 8) : [];
    const hotels = hr.status === 'fulfilled' ? hr.value.results.map(normHotel).filter((x) => x.priceMinor != null).sort((a, b) => a.priceMinor - b.priceMinor).slice(0, 8) : [];
    const nights = nightsBetween(q.date, q.returnDate);
    const sel = { f: flights[0] || null, h: hotels[0] || null };
    const fareOf = (f) => f.fares.find((x) => x.name === 'Standard' && !x.soldOut) || f.fares.find((x) => !x.soldOut);
    const total = h('div', { class: 'card sticky-summary', 'aria-live': 'polite' });
    const addBtn = h('button', { class: 'btn btn-primary btn-block', type: 'button' }, t('package.addBoth'));
    addBtn.addEventListener('click', async () => {
      if (!sel.f || !sel.h) return;
      const fare = fareOf(sel.f);
      const passengers = Math.max(1, Number(q.adults || 1) + Number(q.children || 0));
      const flightItem = await addToBasket('flights', { ...(sel.f.holdParams || {}), flightIds: sel.f.holdParams?.flightIds || sel.f.segments.map((s) => s.flightId), fare: fare?.name || 'Standard', cabin: q.cabin || 'economy', passengers }, { button: addBtn });
      if (!flightItem) return;
      // Cheapest room option for the stay, linked to the flight.
      let detail = null;
      try { detail = await get('/api/hotels/' + encodeURIComponent(sel.h.id), hotelApiQuery(hq)); } catch { /* fall back to card */ }
      const opt = (detail?.rooms || []).filter((r) => r.available !== false).flatMap((r) => r.options || []).sort((a, b) => a.totalMinor - b.totalMinor)[0];
      const params = opt?.holdParams || sel.h.raw?.cheapest?.holdParams || { hotelId: sel.h.id, roomTypeId: sel.h.raw?.cheapest?.roomTypeId, board: sel.h.raw?.cheapest?.board, ratePlan: sel.h.raw?.cheapest?.ratePlan, checkIn: q.date, checkOut: q.returnDate, rooms: Number(q.rooms || 1), guests: passengers };
      const hotelItem = await addToBasket('hotels', params, { button: addBtn, linkedToItemId: flightItem.id, goToBasket: true });
      if (!hotelItem) navigate('/basket');
    });
    function renderTotal() {
      const fp = sel.f ? fareOf(sel.f)?.totalMinor ?? sel.f.priceMinor : null;
      const hp = sel.h?.priceMinor ?? null;
      addBtn.disabled = !(sel.f && sel.h);
      mount(total, h('h2', { class: 'h3' }, t('package.yourPackage')),
        h('table', { class: 'totals' }, h('tbody', null,
          h('tr', null, h('th', { scope: 'row' }, t('package.flight')), h('td', { class: 'text-end' }, money(fp))),
          h('tr', null, h('th', { scope: 'row' }, t('package.hotel', { n: nights })), h('td', { class: 'text-end' }, money(hp))),
          h('tr', { class: 'grand' }, h('th', { scope: 'row' }, t('package.combined')), h('td', { class: 'text-end' }, h('strong', null, fp != null && hp != null ? money(fp + hp) : '—'))))),
        h('p', { class: 'small muted' }, t('package.feesNote')), addBtn);
    }
    const radioList = (name, list, render, key) => h('ul', { class: 'plain-list stack' }, list.map((x, i) => {
      const id = `${name}-${i}`;
      return h('li', null, h('label', { class: 'card result-card pick-card', for: id },
        h('input', { type: 'radio', name, id, checked: sel[key] === x, onchange: () => { sel[key] = x; renderTotal(); } }), render(x)));
    }));
    mount(el,
      h('h1', null, t('package.heading', { from: q.from, to: city })),
      h('p', { class: 'muted small' }, `${fmtDate(q.date)} – ${fmtDate(q.returnDate)} · ${t('hotels.nightsN', { n: nights })}`),
      fr.status === 'fulfilled' ? partialBanner(fr.value) : null,
      h('div', { class: 'picker-layout' },
        h('div', { class: 'stack' },
          h('section', { 'aria-labelledby': 'pf-h' }, h('h2', { id: 'pf-h' }, t('package.chooseFlight')),
            flights.length ? radioList('pkg-f', flights, (f) => h('div', { class: 'grow' }, f.segments.map(segmentLine), h('div', { class: 'row between' }, h('span', { class: 'small muted' }, t('fare.' + (fareOf(f)?.name || 'standard').toLowerCase())), h('span', { class: 'price' }, money(fareOf(f)?.totalMinor ?? f.priceMinor)))), 'f')
              : h('div', { class: 'card empty' }, fr.status === 'rejected' ? t('error.unavailable') : t('flights.none'))),
          h('section', { 'aria-labelledby': 'ph-h' }, h('h2', { id: 'ph-h' }, t('package.chooseHotel')),
            hotels.length ? radioList('pkg-h', hotels, (x) => h('div', { class: 'grow' }, h('strong', null, x.name), h('div', { class: 'row small' }, stars(x.stars), x.rating ? h('span', { class: 'chip' }, t('hotels.guestRating', { r: x.rating })) : null),
              h('div', { class: 'row between' }, h('span', { class: 'small muted' }, x.raw?.cheapest?.boardLabel || ''), h('span', { class: 'price' }, money(x.priceMinor)))), 'h')
              : h('div', { class: 'card empty' }, hr.status === 'rejected' ? t('error.unavailable') : t('hotels.none')))),
        total));
    renderTotal();
  });
}
