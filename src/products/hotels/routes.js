// OWNED BY AGENT 4 (Hotels) — REST routes mounted at /api/hotels.
//   GET /api/hotels/destinations?q=      cities + landmarks (autocomplete)
//   GET /api/hotels/search               city | landmark | q, checkIn, checkOut, rooms, guests + filters & sort
//   GET /api/hotels/:hotelId             hotel details + room picker (room type × board × rate plan, total stay price)
import { notFound, validation } from '../../core/errors.js';
import { CITIES, CITY_BY_CODE, BOARDS, RATE_PLANS } from './data.js';
import { parseStay, sellPrice, cancellationInfo, boardLabel, distanceKm, safeJson } from './util.js';
import { getHotel, priceHotels, hotelBoards } from './store.js';
import { suppliers as ownSuppliers } from './suppliers.js';

const SORTS = new Set(['price', 'rating', 'distance', 'stars']);

function list(v) {
  if (v == null || v === '') return [];
  return (Array.isArray(v) ? v : String(v).split(',')).map((s) => String(s).trim()).filter(Boolean);
}
const truthy = (v) => v === true || v === '1' || v === 'true' || v === 'yes';
const intOrNull = (v) => (v == null || v === '' || !Number.isFinite(Number(v)) ? null : Math.round(Number(v)));

/** Resolve a destination: landmark (id or name) → its city; city (code or name); free text q tries both. */
export function resolveDestination(db, { city, landmark, q }) {
  const findLandmark = (s) => {
    if (!s) return null;
    const t = String(s).trim();
    return db.get('SELECT * FROM htl_landmarks WHERE id = ? OR LOWER(name) = LOWER(?)', t, t)
      || db.get(`SELECT * FROM htl_landmarks WHERE LOWER(name) LIKE LOWER(?) ORDER BY LENGTH(name) LIMIT 1`, `%${t}%`);
  };
  const findCity = (s) => {
    if (!s) return null;
    const t = String(s).trim().toLowerCase();
    return CITIES.find((c) => c.code.toLowerCase() === t || c.name.toLowerCase() === t || c.nameAr === s)
      || (t.length >= 3 ? CITIES.find((c) => c.name.toLowerCase().startsWith(t)) : null);
  };
  if (landmark) {
    const l = findLandmark(landmark);
    if (!l) throw notFound('Landmark');
    return { city: CITY_BY_CODE[l.city], origin: { type: 'landmark', id: l.id, name: l.name, lat: l.lat, lng: l.lng } };
  }
  const c = findCity(city) || (q ? findCity(q) : null);
  if (c) return { city: c, origin: { type: 'city', id: c.code, name: `${c.name} city centre`, lat: c.lat, lng: c.lng } };
  if (q) {
    const l = findLandmark(q);
    if (l) return { city: CITY_BY_CODE[l.city], origin: { type: 'landmark', id: l.id, name: l.name, lat: l.lat, lng: l.lng } };
  }
  if (city || q) throw notFound('Destination');
  throw validation('city or landmark is required');
}

function hotelCard(h, origin) {
  return {
    hotelId: h.id, name: h.name, chain: h.chain, supplier: h.supplier, city: h.city, area: h.area, address: h.address,
    lat: h.lat, lng: h.lng, stars: h.stars, guestRating: h.guest_rating, reviewCount: h.review_count,
    nearLandmark: h.near_landmark, amenities: safeJson(h.amenities_json, []), photos: safeJson(h.photos_json, []),
    boards: hotelBoards(h), distanceKm: origin ? distanceKm(origin.lat, origin.lng, h.lat, h.lng) : null, distanceFrom: origin?.name ?? null,
  };
}

function optionView(ctx, h, rt, stay, opt) {
  const totalMinor = sellPrice(ctx, opt.netMinor, { hotelId: h.id, city: h.city, stars: h.stars, supplier: h.supplier, nights: stay.nights.length });
  const cancel = cancellationInfo(opt.ratePlan, stay.checkIn, h);
  return {
    roomTypeId: rt.id, roomName: rt.name, board: opt.board, boardLabel: boardLabel(opt.board), ratePlan: opt.ratePlan,
    ratePlanLabel: RATE_PLANS[opt.ratePlan].label, freeCancellation: cancel.freeCancellation, freeCancelUntil: cancel.freeCancelUntil,
    cancellation: cancel.text, cancellationAr: cancel.textAr, totalMinor, perNightMinor: Math.round(totalMinor / stay.nights.length), currency: 'AED',
  };
}

export function mountRoutes(router, ctx) {
  const { db } = ctx;
  let limiter = null;
  try { limiter = typeof ctx.security?.rateLimit === 'function' ? ctx.security.rateLimit({ name: 'search' }) : null; } catch { limiter = null; }
  const searchMw = typeof limiter === 'function' ? [limiter] : [];

  router.get('/destinations', (req, res) => {
    const q = String(req.query.q ?? '').trim().toLowerCase();
    const cities = CITIES.filter((c) => !q || c.name.toLowerCase().includes(q) || c.code.toLowerCase() === q || c.country.toLowerCase().includes(q))
      .map((c) => ({ type: 'city', code: c.code, name: c.name, nameAr: c.nameAr, country: c.country, lat: c.lat, lng: c.lng }));
    const landmarks = (q
      ? db.all('SELECT * FROM htl_landmarks WHERE LOWER(name) LIKE ? OR LOWER(area) LIKE ? ORDER BY name LIMIT 30', `%${q}%`, `%${q}%`)
      : db.all('SELECT * FROM htl_landmarks ORDER BY city, name'))
      .map((l) => ({ type: 'landmark', id: l.id, name: l.name, area: l.area, city: l.city, cityName: CITY_BY_CODE[l.city]?.name, lat: l.lat, lng: l.lng }));
    res.json({ cities, landmarks, boards: BOARDS, ratePlans: Object.values(RATE_PLANS) });
  });

  router.get('/search', ...searchMw, async (req, res) => {
    const q = req.query;
    const nowMs = ctx.now();
    const stay = parseStay({ checkIn: q.checkIn, checkOut: q.checkOut, rooms: q.rooms ?? 1, guests: q.guests ?? q.adults ?? 2 }, nowMs);
    const { city, origin } = resolveDestination(db, { city: q.city, landmark: q.landmark, q: q.q });

    const sups = (ctx.suppliers?.byProduct?.('hotels')?.length ? ctx.suppliers.byProduct('hotels') : ownSuppliers);
    const query = { city: city.code, checkIn: stay.checkIn, checkOut: stay.checkOut, rooms: stay.rooms, guests: stay.guests };
    const key = `hotels:${city.code}:${stay.checkIn}:${stay.checkOut}:${stay.rooms}:${stay.guests}`;
    const merge = (all) => { const seen = new Map(); for (const o of all) if (o && !seen.has(o.hotelId)) seen.set(o.hotelId, o); return [...seen.values()]; };
    const fan = ctx.search?.fanOut
      ? await ctx.search.fanOut({ key, suppliers: sups, query, merge })
      : await (async () => {
        const failed = [];
        const got = await Promise.all(sups.map((s) => s.search(query).catch(() => { failed.push(s.name); return []; })));
        return { results: merge(got.flat()), partial: failed.length > 0, suppliersFailed: failed, cachedAt: nowMs, cache: 'none' };
      })();

    // filters
    const stars = list(q.stars).map(Number).filter((n) => n >= 1 && n <= 5);
    const minStars = intOrNull(q.minStars);
    const boards = list(q.board ?? q.boards).map((b) => b.toUpperCase());
    const freeOnly = truthy(q.freeCancellation);
    const minPrice = intOrNull(q.minPriceMinor ?? q.minPrice);
    const maxPrice = intOrNull(q.maxPriceMinor ?? q.maxPrice);
    const minRating = q.minRating != null && q.minRating !== '' ? Number(q.minRating) : null;
    const maxDistance = q.maxDistanceKm != null && q.maxDistanceKm !== '' ? Number(q.maxDistanceKm) : null;
    const sort = SORTS.has(String(q.sort)) ? String(q.sort) : (origin.type === 'landmark' ? 'distance' : 'price');
    const desc = q.order ? String(q.order).toLowerCase() === 'desc' : (sort === 'rating' || sort === 'stars');

    const ids = fan.results.map((o) => o.hotelId);
    const hotels = new Map((ids.length ? db.all(`SELECT * FROM htl_hotels WHERE id IN (${ids.map(() => '?').join(',')})`, ...ids) : []).map((h) => [h.id, h]));
    const rtNames = new Map((ids.length ? db.all(`SELECT id, name, max_occupancy FROM htl_room_types WHERE hotel_id IN (${ids.map(() => '?').join(',')})`, ...ids) : []).map((r) => [r.id, r]));

    let results = [];
    for (const offer of fan.results) {
      const h = hotels.get(offer.hotelId);
      if (!h || !h.active) continue;
      if (stars.length && !stars.includes(h.stars)) continue;
      if (minStars && h.stars < minStars) continue;
      if (minRating != null && (h.guest_rating ?? 0) < minRating) continue;
      const card = hotelCard(h, origin);
      if (maxDistance != null && card.distanceKm > maxDistance) continue;
      const opts = [];
      let roomsLeft = 0;
      for (const r of offer.rooms) {
        if (!r.fits || r.remaining < stay.rooms) continue;
        const rt = rtNames.get(r.roomTypeId) || { id: r.roomTypeId, name: r.roomTypeId };
        roomsLeft = Math.max(roomsLeft, r.remaining);
        for (const o of r.options) {
          if (boards.length && !boards.includes(o.board)) continue;
          if (freeOnly && o.ratePlan !== 'flex') continue;
          const v = { ...optionView(ctx, h, rt, stay, o), remaining: r.remaining };
          if (minPrice != null && v.totalMinor < minPrice) continue;
          if (maxPrice != null && v.totalMinor > maxPrice) continue;
          opts.push(v);
        }
      }
      if (!opts.length) continue;
      opts.sort((a, b) => a.totalMinor - b.totalMinor);
      results.push({
        ...card, nights: stay.nights.length, cheapest: opts[0], priceFromMinor: opts[0].totalMinor, currency: 'AED',
        hasFreeCancellation: opts.some((o) => o.freeCancellation), boardsAvailable: [...new Set(opts.map((o) => o.board))],
        roomsLeft, fewLeft: roomsLeft > 0 && roomsLeft <= 3,
      });
    }
    const key2 = { price: (r) => r.priceFromMinor, rating: (r) => r.guestRating ?? 0, distance: (r) => r.distanceKm ?? 0, stars: (r) => r.stars }[sort];
    results.sort((a, b) => (desc ? key2(b) - key2(a) : key2(a) - key2(b)) || a.priceFromMinor - b.priceFromMinor);
    const total = results.length;
    const limit = Math.min(Math.max(intOrNull(q.limit) ?? 50, 1), 100);
    const offset = Math.max(intOrNull(q.offset) ?? 0, 0);
    results = results.slice(offset, offset + limit);

    res.json({
      results, total, partial: fan.partial, suppliersFailed: fan.suppliersFailed, cachedAt: fan.cachedAt, cache: fan.cache, tookMs: fan.tookMs,
      query: { city: city.code, cityName: city.name, origin, checkIn: stay.checkIn, checkOut: stay.checkOut, nights: stay.nights.length,
        rooms: stay.rooms, guests: stay.guests, sort, order: desc ? 'desc' : 'asc' },
    });
  });

  router.get('/:hotelId', async (req, res) => {
    const h = getHotel(db, req.params.hotelId);
    if (!h || !h.active) throw notFound('Hotel');
    const city = CITY_BY_CODE[h.city];
    const base = {
      ...hotelCard(h, city ? { name: `${city.name} city centre`, lat: city.lat, lng: city.lng } : null),
      description: h.description, cityName: city?.name, country: city?.country,
      checkInFrom: '15:00', checkOutUntil: '12:00', freeCancelDays: h.free_cancel_days,
    };
    const roomTypes = db.all('SELECT * FROM htl_room_types WHERE hotel_id = ? ORDER BY base_rate_minor', h.id);
    if (!req.query.checkIn || !req.query.checkOut) {
      return res.json({ ...base, stay: null, rooms: roomTypes.map((rt) => ({ roomTypeId: rt.id, name: rt.name, code: rt.code, maxOccupancy: rt.max_occupancy, bed: rt.bed, sizeSqm: rt.size_sqm })) });
    }
    const stay = parseStay({ checkIn: req.query.checkIn, checkOut: req.query.checkOut, rooms: req.query.rooms ?? 1, guests: req.query.guests ?? 2 }, ctx.now());
    const [priced] = priceHotels(db, [h], stay, ctx.now()); // live stock, no cache: the room picker must be exact
    const rooms = priced.rooms.map(({ rt, remaining, fits, options }) => {
      const available = fits && remaining >= stay.rooms;
      return {
        roomTypeId: rt.id, name: rt.name, code: rt.code, maxOccupancy: rt.max_occupancy, bed: rt.bed, sizeSqm: rt.size_sqm,
        remaining, fits, available, fewLeft: available && remaining <= 3,
        unavailableReason: available ? null : (!fits ? `Sleeps ${rt.max_occupancy} per room` : 'Sold out for these dates'),
        options: options.map((o) => {
          const v = optionView(ctx, h, rt, stay, o);
          return { ...v, holdParams: { hotelId: h.id, roomTypeId: rt.id, board: o.board, ratePlan: o.ratePlan, checkIn: stay.checkIn, checkOut: stay.checkOut, rooms: stay.rooms, guests: stay.guests } };
        }),
      };
    });
    const avail = rooms.filter((r) => r.available).flatMap((r) => r.options);
    res.json({
      ...base,
      stay: { checkIn: stay.checkIn, checkOut: stay.checkOut, nights: stay.nights.length, rooms: stay.rooms, guests: stay.guests },
      priceFromMinor: avail.length ? Math.min(...avail.map((o) => o.totalMinor)) : null, currency: 'AED',
      rooms,
    });
  });
}
