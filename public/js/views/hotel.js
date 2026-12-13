// OWNED BY AGENT 2 — Screen 3b: hotel room picker (room type × board × rate plan, cancellation rule, total for stay).
import { h, mount, money, fmtDate, fmtDateTime, pick, errorCard, spinnerCard } from '../ui.js';
import { get } from '../api.js';
import { t, getLang } from '../i18n.js';
import { addToBasket } from '../basket.js';
import { stars, nightsBetween, hotelApiQuery } from './hotels.js';
import { store } from '../store.js';

const BOARD_KEYS = { RO: 'board.RO', BB: 'board.BB', HB: 'board.HB', FB: 'board.FB', AI: 'board.AI' };

function normOption(o, room) {
  const canc = o.cancellation || o.cancel || {};
  const cobj = typeof canc === 'object' ? canc : {};
  return {
    optionId: pick(o, 'optionId', 'offerId', 'id', 'rateId'),
    board: typeof o.board === 'object' ? o.board.code : (o.board || o.boardCode || 'RO'),
    boardLabel: typeof o.board === 'object' ? (getLang() === 'ar' ? o.board.labelAr : o.board.label) : (getLang() === 'ar' ? null : o.boardLabel || null),
    ratePlan: typeof o.ratePlan === 'object' ? o.ratePlan.code : (o.ratePlan || o.rate || o.plan || 'flex'),
    totalMinor: pick(o, 'totalMinor', 'priceMinor', 'sellMinor', 'price.totalMinor'),
    perNightMinor: pick(o, 'perNightMinor', 'avgNightMinor'),
    freeCancellation: !!(o.freeCancellation ?? cobj.freeCancellation ?? o.refundable),
    freeCancelUntil: o.freeCancelUntil ?? cobj.freeCancelUntil ?? null,
    freeCancelDate: o.freeCancelDate ?? cobj.freeCancelDate ?? null,
    cancelText: (typeof canc === 'string' ? (getLang() === 'ar' ? o.cancellationAr || canc : canc) : (getLang() === 'ar' ? canc.textAr : canc.text)) || null,
    holdParams: o.holdParams || null,
    ratePlanLabel: o.ratePlanLabel || null,
    remaining: pick(o, 'remaining') ?? room.remaining,
  };
}

export default async function hotelView(el, { params, query }) {
  const q = { ...query };
  const nights = q.checkIn && q.checkOut ? nightsBetween(q.checkIn, q.checkOut) : 1;
  mount(el, spinnerCard());
  let data;
  try { data = await get('/api/hotels/' + encodeURIComponent(params.id), hotelApiQuery(q), { timeoutMs: 15000 }); } catch (e) { mount(el, errorCard(e, () => hotelView(el, { params, query }))); return; }
  const hotel = data?.hotel || data || {};
  const roomsRaw = data?.rooms || data?.roomTypes || hotel.rooms || hotel.roomTypes || [];
  if (!q.checkIn && data?.stay) Object.assign(q, { checkIn: data.stay.checkIn, checkOut: data.stay.checkOut });
  const rooms = roomsRaw.map((r) => {
    const room = {
      id: pick(r, 'roomTypeId', 'id', 'code'), name: (getLang() === 'ar' && r.nameAr) || r.name || r.label || '', maxOccupancy: pick(r, 'maxOccupancy', 'maxGuests', 'occupancy'),
      sizeM2: pick(r, 'sizeSqm', 'sizeM2', 'size'), bed: pick(r, 'bed', 'beds', 'bedType'), remaining: pick(r, 'remaining', 'available', 'roomsLeft'),
      fits: r.fits !== false, available: r.available !== false, unavailableReason: r.unavailableReason || null, photo: (r.photos || [])[0]?.url || (r.photos || [])[0] || r.photo,
    };
    room.options = (r.options || r.rates || r.offers || []).map((o) => normOption(o, room)).filter((o) => o.totalMinor != null)
      .sort((a, b) => a.totalMinor - b.totalMinor);
    return room;
  });
  const sel = { roomId: null, option: null };
  const summary = h('div', { class: 'card sticky-summary', 'aria-live': 'polite' });
  const addBtn = h('button', { class: 'btn btn-primary btn-block', type: 'button', disabled: true }, t('basket.add'));
  addBtn.addEventListener('click', () => {
    if (!sel.option) return;
    const guests = Math.max(1, Number(q.adults || 2) + Number(q.children || 0));
    addToBasket('hotels', sel.option.holdParams || {
      hotelId: hotel.hotelId ?? hotel.id ?? params.id, roomTypeId: sel.roomId, board: sel.option.board, ratePlan: sel.option.ratePlan, optionId: sel.option.optionId,
      checkIn: q.checkIn, checkOut: q.checkOut, rooms: Number(q.rooms || 1), guests, adults: Number(q.adults || 2), children: Number(q.children || 0),
    }, { button: addBtn, linkedToItemId: store.scratch.linkHotelTo || undefined, linkHint: { kind: 'hotel', city: hotel.cityName || q.city, cityCode: hotel.city, checkIn: sel.option.holdParams?.checkIn || q.checkIn } });
  });

  function renderSummary() {
    if (!sel.option) { mount(summary, h('p', { class: 'muted' }, t('hotel.pickRoom')), addBtn); addBtn.disabled = true; return; }
    const room = rooms.find((r) => r.id === sel.roomId);
    addBtn.disabled = false;
    mount(summary,
      h('h2', { class: 'h3' }, t('hotel.yourChoice')),
      h('p', null, h('strong', null, room?.name), ' · ', boardName(sel.option)),
      cancelLine(sel.option),
      h('p', null, t('hotel.totalFor', { n: nights, rooms: q.rooms || 1 }), ' ', h('span', { class: 'price' }, money(sel.option.totalMinor))),
      addBtn);
  }

  const photos = (hotel.photos || []).slice(0, 4).map((p) => (typeof p === 'string' ? p : p.url)).filter(Boolean);
  mount(el,
    h('nav', { class: 'small' }, h('a', { href: '#/hotels?' + new URLSearchParams(q) }, '← ' + t('hotel.backToResults'))),
    h('div', { class: 'card' },
      h('h1', null, hotel.name || t('hotel.title')),
      h('div', { class: 'row small' }, stars(Number(hotel.stars || 0)), hotel.guestRating || hotel.rating ? h('span', { class: 'chip' }, t('hotels.guestRating', { r: hotel.guestRating || hotel.rating })) : null,
        hotel.address ? h('span', { class: 'muted' }, hotel.address) : null),
      photos.length ? h('div', { class: 'photo-row' }, photos.map((src) => h('img', { src, alt: '', loading: 'lazy', width: '200', height: '130' }))) : null,
      hotel.description ? h('p', { class: 'small' }, hotel.description) : null,
      q.checkIn ? h('p', { class: 'small muted' }, `${fmtDate(q.checkIn)} – ${fmtDate(q.checkOut)} · ${t('hotels.nightsN', { n: nights })} · ${t('hotels.roomsGuests', { rooms: q.rooms || 1, guests: Number(q.adults || 2) + Number(q.children || 0) })}`) : null),
    h('div', { class: 'picker-layout' },
      h('section', { class: 'stack', 'aria-label': t('hotel.rooms') },
        rooms.length ? rooms.map(roomCard) : h('div', { class: 'card empty' }, t('hotel.noRooms'))),
      summary));
  renderSummary();

  function roomCard(room) {
    const name = 'room-opt';
    return h('fieldset', { class: 'card room-card' + (room.fits ? '' : ' disabled') },
      h('legend', null, h('span', { class: 'h3' }, room.name)),
      h('div', { class: 'small muted' }, [room.maxOccupancy ? t('hotel.maxGuests', { n: room.maxOccupancy }) : null, room.sizeM2 ? t('hotel.size', { m: room.sizeM2 }) : null, room.bed].filter(Boolean).join(' · ')),
      room.remaining != null && room.remaining <= 3 ? h('div', { class: 'small warn-text' }, room.remaining > 0 ? t('hotels.roomsLeft', { n: room.remaining }) : t('hotel.soldOut')) : null,
      !room.fits ? h('div', { class: 'small error-text' }, t('hotel.tooSmall')) : !room.available ? h('div', { class: 'small error-text' }, t('hotel.soldOut')) : null,
      room.options.length ? h('table', { class: 'rate-table' },
        h('thead', null, h('tr', null, h('th', { scope: 'col' }, t('hotel.board')), h('th', { scope: 'col' }, t('hotel.cancellation')), h('th', { scope: 'col', class: 'text-end' }, t('hotel.totalStay')))),
        h('tbody', null, room.options.map((o, i) => {
          const id = `opt-${room.id}-${i}`;
          const disabled = !room.fits || !room.available || room.remaining === 0 || o.remaining === 0;
          return h('tr', null,
            h('td', null, h('label', { class: 'check', for: id }, h('input', { type: 'radio', name, id, disabled, onchange: () => { sel.roomId = room.id; sel.option = o; renderSummary(); } }), boardName(o))),
            h('td', null, cancelLine(o)),
            h('td', { class: 'text-end' }, h('strong', null, money(o.totalMinor)), o.perNightMinor ? h('div', { class: 'small muted' }, t('hotel.perNight', { p: money(o.perNightMinor) })) : null));
        }))) : h('p', { class: 'muted small' }, t('hotel.noRates')));
  }
}

function boardName(o) { return o.boardLabel || t(BOARD_KEYS[o.board] || 'board.RO'); }
export function cancelLine(o) {
  if (o.freeCancellation) {
    const until = o.freeCancelUntil ? fmtDateTime(o.freeCancelUntil) : o.freeCancelDate ? fmtDate(o.freeCancelDate) : null;
    return h('span', { class: 'status status-ok' }, until ? t('hotel.freeCancelUntil', { date: until }) : t('hotel.freeCancel'));
  }
  return h('span', { class: 'status status-bad' }, t('hotel.nonRefundable'));
}
