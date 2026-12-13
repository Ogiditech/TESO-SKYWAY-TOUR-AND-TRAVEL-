// OWNED BY AGENT 3 (Flights) — REST routes mounted at /api/flights.
import { searchFlights, priceCalendar, flightDetails, seatMap } from './search.js';
import { FARE_FAMILIES, AIRCRAFT } from './data.js';
import { airports, airlines } from './common.js';

export function routes(router, ctx) {
  const limiter = typeof ctx.security?.rateLimit === 'function'
    ? safe(() => ctx.security.rateLimit({ name: 'search', windowMs: 60_000, max: 600 }))
    : null;
  const lim = limiter ? [limiter] : [];

  router.get('/search', ...lim, async (req, res) => {
    res.json(await searchFlights(ctx, req.query));
  });

  router.get('/calendar', ...lim, async (req, res) => {
    res.json(await priceCalendar(ctx, req.query));
  });

  // All bookable airports worldwide; ?q= filters by code, city, airport name or country (autocomplete).
  router.get('/airports', (req, res) => {
    res.set('Cache-Control', 'public, max-age=3600');
    const norm = (x) => String(x ?? '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
    const q = norm(req.query.q).trim();
    let list = [...airports(ctx).values()].sort((a, b) => a.city.localeCompare(b.city) || a.code.localeCompare(b.code));
    if (q) {
      list = list.filter((a) => norm(a.code) === q || norm(a.city).includes(q) || norm(a.name).includes(q) || norm(a.country) === q)
        .sort((a, b) => Number(norm(b.code) === q) - Number(norm(a.code) === q) || Number(norm(b.city).startsWith(q)) - Number(norm(a.city).startsWith(q)));
    }
    res.json({ count: list.length, results: list.slice(0, Number(req.query.limit) || 500).map((a) => ({ code: a.code, name: a.name, city: a.city, country: a.country, tzOffsetMin: a.tz_offset_min, lat: a.lat, lon: a.lon })) });
  });

  router.get('/airlines', (_req, res) => {
    res.json({ results: [...airlines(ctx).values()].map((a) => ({ code: a.code, name: a.name, hub: a.hub, supplier: a.supplier })) });
  });

  router.get('/fares', (_req, res) => {
    res.json({ results: Object.entries(FARE_FAMILIES).map(([fare, f]) => ({ fare, rank: f.rank, inclusions: f.inclusions, seatFeeMinor: f.seatFeeMinor })),
      aircraft: Object.fromEntries(Object.entries(AIRCRAFT).map(([k, v]) => [k, v.name])) });
  });

  router.get('/:flightId/seatmap', (req, res) => {
    res.json(seatMap(ctx, req.params.flightId, req.query));
  });

  router.get('/:flightId', (req, res) => {
    res.json(flightDetails(ctx, req.params.flightId, req.query));
  });
}

function safe(fn) { try { return fn(); } catch { return null; } }
