// OWNED BY AGENT 2 — Screen 3a: hotel results (filters, sort price/rating/distance/stars, SVG map plot by lat/lng).
import { h, mount, money, fmtDate, pick } from '../ui.js';
import { t } from '../i18n.js';
import { navigate } from '../router.js';
import { search, partialBanner, resultsLayout, sortSelect, lazyList, checkGroup, rangeFilter, runSearch } from '../results.js';

export function hotelApiQuery(q) {
  const guests = Math.max(1, Number(q.adults || 2) + Number(q.children || 0));
  return { q: q.city, checkIn: q.checkIn, checkOut: q.checkOut, rooms: q.rooms || 1, guests, adults: q.adults, children: q.children };
}
export function nightsBetween(a, b) { return Math.max(1, Math.round((Date.parse(b) - Date.parse(a)) / 86400000)); }

export function normHotel(r) {
  const hotel = r.hotel || r;
  return {
    id: pick(r, 'hotelId', 'id') ?? hotel.id,
    name: hotel.name || r.name || '',
    stars: Number(pick(hotel, 'stars', 'starRating') ?? 0),
    rating: Number(pick(hotel, 'guestRating', 'rating', 'reviewScore') ?? 0) || null,
    lat: Number(pick(hotel, 'lat', 'latitude', 'location.lat', 'geo.lat')),
    lng: Number(pick(hotel, 'lng', 'lon', 'longitude', 'location.lng', 'geo.lng')),
    distanceKm: pick(r, 'distanceKm', 'distance') ?? pick(hotel, 'distanceKm'),
    landmark: pick(r, 'distanceFrom', 'nearLandmark', 'landmark') ?? null,
    priceMinor: pick(r, 'priceFromMinor', 'fromTotalMinor', 'totalMinor', 'fromPriceMinor', 'priceMinor', 'minTotalMinor', 'cheapest.totalMinor', 'price.totalMinor'),
    perNightMinor: pick(r, 'perNightMinor', 'fromPerNightMinor', 'cheapest.perNightMinor'),
    photo: (pick(hotel, 'photos') || [])[0]?.url || (pick(hotel, 'photos') || [])[0] || pick(hotel, 'photo', 'image', 'imageUrl'),
    area: pick(hotel, 'area', 'district', 'address', 'neighbourhood'),
    city: pick(hotel, 'cityName', 'city'),
    freeCancellation: !!pick(r, 'hasFreeCancellation', 'freeCancellation', 'cheapest.freeCancellation', 'cancellation.freeCancellation'),
    boards: pick(r, 'boards') || pick(hotel, 'boards') || [],
    roomsLeft: pick(r, 'roomsLeft', 'remaining'),
    raw: r,
  };
}

export function stars(n) { return n ? h('span', { class: 'stars', 'aria-label': t('hotels.starsN', { n }) }, '★'.repeat(n)) : null; }

/** SVG plot of hotels by lat/lng (no external map tiles). */
function mapPlot(list, onPick) {
  const pts = list.filter((x) => Number.isFinite(x.lat) && Number.isFinite(x.lng));
  if (pts.length < 2) return null;
  const W = 600, H = 300, pad = 24;
  const minLat = Math.min(...pts.map((p) => p.lat)), maxLat = Math.max(...pts.map((p) => p.lat));
  const minLng = Math.min(...pts.map((p) => p.lng)), maxLng = Math.max(...pts.map((p) => p.lng));
  const sx = (lng) => pad + ((lng - minLng) / ((maxLng - minLng) || 1)) * (W - 2 * pad);
  const sy = (lat) => H - pad - ((lat - minLat) / ((maxLat - minLat) || 1)) * (H - 2 * pad);
  const NS = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(NS, 'svg');
  svg.setAttribute('viewBox', `0 0 ${W} ${H}`);
  svg.setAttribute('class', 'hotel-map');
  svg.setAttribute('role', 'group');
  svg.setAttribute('aria-label', t('hotels.mapLabel'));
  const bg = document.createElementNS(NS, 'rect');
  Object.entries({ x: 0, y: 0, width: W, height: H, rx: 10, class: 'map-bg' }).forEach(([k, v]) => bg.setAttribute(k, v));
  svg.appendChild(bg);
  for (let i = 1; i < 4; i++) {
    const l = document.createElementNS(NS, 'line');
    Object.entries({ x1: 0, x2: W, y1: (H / 4) * i, y2: (H / 4) * i, class: 'map-grid' }).forEach(([k, v]) => l.setAttribute(k, v));
    svg.appendChild(l);
  }
  for (const p of pts) {
    const a = document.createElementNS(NS, 'a');
    a.setAttribute('href', '#');
    a.setAttribute('aria-label', `${p.name}, ${p.priceMinor != null ? money(p.priceMinor) : ''}`);
    a.addEventListener('click', (e) => { e.preventDefault(); onPick(p); });
    const c = document.createElementNS(NS, 'circle');
    Object.entries({ cx: sx(p.lng), cy: sy(p.lat), r: 9, class: 'map-pin' }).forEach(([k, v]) => c.setAttribute(k, v));
    const title = document.createElementNS(NS, 'title');
    title.textContent = `${p.name} · ${p.priceMinor != null ? money(p.priceMinor) : ''}`;
    c.appendChild(title);
    a.appendChild(c);
    svg.appendChild(a);
  }
  return h('figure', { class: 'card map-card' }, svg, h('figcaption', { class: 'small muted' }, t('hotels.mapCaption', { n: pts.length })));
}

export default async function hotelsView(el, { query }) {
  const q = { ...query };
  if (!q.city || !q.checkIn || !q.checkOut) { navigate('/', { tab: 'hotels' }); return; }
  const nights = nightsBetween(q.checkIn, q.checkOut);
  const state = { sort: 'price', stars: new Set(), minRating: 0, maxPrice: null, freeCancel: false, showMap: false };

  await runSearch(el, async () => {
    const res = await search('hotels', hotelApiQuery(q));
    const all = res.results.map(normHotel).filter((x) => x.id != null);
    const prices = all.map((x) => x.priceMinor).filter((p) => p != null);
    const maxP = prices.length ? Math.max(...prices) : 0, minP = prices.length ? Math.min(...prices) : 0;
    state.maxPrice = maxP;
    const listBox = h('div');
    const mapBox = h('div');

    const detailQuery = { checkIn: q.checkIn, checkOut: q.checkOut, rooms: q.rooms || 1, adults: q.adults || 2, children: q.children || 0, city: q.city };
    function filtered() {
      let list = all.filter((x) => (!state.stars.size || state.stars.has(String(x.stars))) && (!state.minRating || (x.rating || 0) >= state.minRating)
        && (state.maxPrice == null || x.priceMinor == null || x.priceMinor <= state.maxPrice) && (!state.freeCancel || x.freeCancellation));
      const by = {
        price: (a, b) => (a.priceMinor ?? 1e15) - (b.priceMinor ?? 1e15),
        rating: (a, b) => (b.rating || 0) - (a.rating || 0),
        distance: (a, b) => (a.distanceKm ?? 1e9) - (b.distanceKm ?? 1e9),
        stars: (a, b) => b.stars - a.stars || (a.priceMinor ?? 0) - (b.priceMinor ?? 0),
      }[state.sort];
      return [...list].sort(by);
    }
    function apply() {
      const list = filtered();
      mount(listBox, lazyList(list, card, { emptyText: all.length ? t('results.noneFiltered') : t('hotels.none') }));
      mount(mapBox, state.showMap ? mapPlot(list, (p) => {
        const target = listBox.querySelector(`[data-hotel="${CSS.escape(String(p.id))}"]`);
        if (target) { target.scrollIntoView({ block: 'center' }); target.querySelector('a')?.focus(); } else navigate('/hotels/' + encodeURIComponent(p.id), detailQuery);
      }) : null);
    }
    function card(x) {
      const href = '#/hotels/' + encodeURIComponent(x.id) + '?' + new URLSearchParams(detailQuery);
      return h('article', { class: 'card result-card hotel-card', dataset: { hotel: String(x.id) } },
        x.photo ? h('img', { class: 'hotel-photo', src: x.photo, alt: '', loading: 'lazy', width: '160', height: '110' }) : h('div', { class: 'hotel-photo placeholder', 'aria-hidden': 'true' }, '🏨'),
        h('div', { class: 'result-main' },
          h('h2', { class: 'h3' }, h('a', { href }, x.name)),
          h('div', { class: 'row small' }, stars(x.stars), x.rating ? h('span', { class: 'chip' }, t('hotels.guestRating', { r: x.rating })) : null),
          h('div', { class: 'small muted' }, [x.area, x.distanceKm != null ? t('hotels.distanceFrom', { km: Number(x.distanceKm).toFixed(1), place: x.landmark || '' }) : null].filter(Boolean).join(' · ')),
          x.freeCancellation ? h('div', { class: 'small ok-text' }, t('hotels.freeCancelAvail')) : null,
          x.roomsLeft != null && x.roomsLeft <= 3 ? h('div', { class: 'small warn-text' }, t('hotels.roomsLeft', { n: x.roomsLeft })) : null),
        h('div', { class: 'result-side' },
          h('div', null, h('span', { class: 'small muted' }, t('results.from') + ' '), h('span', { class: 'price' }, money(x.priceMinor))),
          h('div', { class: 'small muted' }, t('hotels.totalNights', { n: nights })),
          h('a', { class: 'btn btn-primary', href }, t('hotels.chooseRoom'))));
    }
    const mapToggle = h('button', { class: 'btn btn-secondary btn-sm', type: 'button', 'aria-pressed': 'false',
      onclick: () => { state.showMap = !state.showMap; mapToggle.setAttribute('aria-pressed', String(state.showMap)); mapToggle.textContent = state.showMap ? t('hotels.hideMap') : t('hotels.showMap'); apply(); } }, t('hotels.showMap'));
    const freeCb = h('input', { type: 'checkbox', onchange: (e) => { state.freeCancel = e.target.checked; apply(); } });
    const filters = h('div', null,
      checkGroup(t('hotels.stars'), [5, 4, 3, 2].map((n) => [String(n), '★'.repeat(n)]), state.stars, apply),
      h('div', { class: 'field' }, h('label', { for: 'minrating' }, t('hotels.minRating')),
        h('select', { id: 'minrating', onchange: (e) => { state.minRating = Number(e.target.value); apply(); } },
          [[0, t('common.any')], [7, '7+'], [8, '8+'], [9, '9+']].map(([v, l]) => h('option', { value: v }, l)))),
      h('label', { class: 'check' }, freeCb, t('hotels.freeCancelOnly')),
      maxP > minP ? rangeFilter(t('results.maxPrice'), { min: minP, max: maxP, step: 100, value: maxP, format: (v) => money(v), onchange: (v) => { state.maxPrice = v; apply(); } }) : null);

    mount(el, resultsLayout({
      title: t('hotels.heading', { city: q.city }),
      subtitle: `${fmtDate(q.checkIn)} – ${fmtDate(q.checkOut)} · ${t('hotels.nightsN', { n: nights })} · ${t('hotels.roomsGuests', { rooms: q.rooms || 1, guests: Number(q.adults || 2) + Number(q.children || 0) })}`,
      extra: partialBanner(res),
      filters,
      toolbar: h('div', { class: 'row between' }, sortSelect([['price', 'sort.price'], ['rating', 'sort.rating'], ['distance', 'sort.distance'], ['stars', 'sort.stars']], state.sort, (v) => { state.sort = v; apply(); }), mapToggle),
      list: h('div', { class: 'stack' }, mapBox, listBox),
    }));
    apply();
  });
}
