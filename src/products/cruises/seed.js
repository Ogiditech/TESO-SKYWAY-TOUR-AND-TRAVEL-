// OWNED BY AGENT 6 (CRUISES) — deterministic seed: lines, ships + deck plans, ~14 months of sailings.
import { LINES, SHIPS, ROUTES, PORTS, DESTINATIONS, PER_NIGHT_AED, TIMES, seasonFactor, CATEGORIES } from './data.js';

const DAY = 86_400_000;

function mulberry32(a) {
  return function rnd() {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const hashStr = (s) => { let h = 2166136261; for (const ch of s) { h ^= ch.charCodeAt(0); h = Math.imul(h, 16777619); } return h >>> 0; };
const pad = (n) => String(n).padStart(2, '0');
const isoDate = (ms) => { const d = new Date(ms); return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`; };
const startOfDayUtc = (ms) => { const d = new Date(ms); return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()); };

/** Build cabin rows for a ship from a deck layout. */
export function buildCabins(shipId, layout) {
  const cabins = [];
  const minDeck = {};
  for (const d of layout) for (const [cat] of d.rows) minDeck[cat] = Math.min(minDeck[cat] ?? 99, d.deck);
  const short = shipId.replace(/^crz_ship_/, '');
  for (const d of layout) {
    const total = d.rows.reduce((a, r) => a + r[1], 0);
    let seq = 0;
    for (const [category, count, sizeM2, maxGuests, factor] of d.rows) {
      for (let i = 0; i < count; i++) {
        seq++;
        const third = Math.min(2, Math.floor(((seq - 1) / total) * 3));
        const position = ['fore', 'mid', 'aft'][third];
        const number = `${d.deck}${String(seq).padStart(3, '0')}`;
        const pf = factor * (1 + 0.015 * (d.deck - minDeck[category])) * (position === 'mid' ? 1.02 : 1);
        cabins.push({ id: `crzc_${short}_${number}`, ship_id: shipId, number, deck: d.deck, position, side: seq % 2 ? 'starboard' : 'port',
          category, size_m2: sizeM2, max_guests: maxGuests, price_factor: Math.round(pf * 10000) / 10000 });
      }
    }
  }
  return cabins;
}

export function insertShip(db, { id, lineId, name, built = 2020, tonnage = 90000, layout, scenario = 0 }) {
  db.run('INSERT INTO crz_ships (id, line_id, name, built, tonnage, decks_json, scenario) VALUES (?, ?, ?, ?, ?, ?, ?)',
    id, lineId, name, built, tonnage, JSON.stringify(layout.map((d) => ({ deck: d.deck, name: d.name }))), scenario);
  const cabins = buildCabins(id, layout);
  for (const c of cabins) {
    db.run(`INSERT INTO crz_cabins (id, ship_id, number, deck, position, side, category, size_m2, max_guests, price_factor) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      c.id, c.ship_id, c.number, c.deck, c.position, c.side, c.category, c.size_m2, c.max_guests, c.price_factor);
  }
  return cabins;
}

/** Day-by-day itinerary from a route template. */
export function buildItinerary(routeDays, day0, rnd = Math.random) {
  const last = routeDays.length - 1;
  return routeDays.map((code, i) => {
    const date = isoDate(day0 + i * DAY);
    if (i === 0) return { day: 1, date, port: PORTS[code].name, portCode: code, arrive: null, depart: TIMES.embarkDepart, embarkation: true };
    if (i === last) return { day: i + 1, date, port: PORTS[code].name, portCode: code, arrive: TIMES.disembarkArrive, depart: null, disembarkation: true };
    if (!code) return { day: i + 1, date, port: 'At sea', portCode: null, arrive: null, depart: null };
    const arr = 7 + Math.floor(rnd() * 3); const dep = 17 + Math.floor(rnd() * 4);
    return { day: i + 1, date, port: PORTS[code].name, portCode: code, arrive: `${pad(arr)}:00`, depart: `${pad(dep)}:00` };
  });
}

export function portTaxFor(itinerary) {
  const calls = itinerary.filter((d) => d.portCode && !d.embarkation && !d.disembarkation).length;
  return 9000 + calls * 4500;
}

/** Insert one sailing (+ its category fares). Returns the sailing row values. */
export function insertSailing(db, { id, line, shipId, routeCode, day0, rnd = Math.random, now = Date.now(), fareOverride = null }) {
  const route = ROUTES[routeCode];
  const nights = route.days.length - 1;
  const itinerary = buildItinerary(route.days, day0, rnd);
  const departAt = day0 + 17 * 3_600_000;
  const returnAt = day0 + nights * DAY + 7 * 3_600_000;
  const month = new Date(day0).getUTCMonth() + 1;
  db.run(`INSERT INTO crz_sailings (id, line_id, ship_id, route_code, route_name, destination, departure_port, depart_at, return_at, nights,
            port_tax_minor, itinerary_json, status, version, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'scheduled', 1, ?, ?)`,
    id, line.id, shipId, routeCode, route.name, route.destination, route.days[0], departAt, returnAt, nights,
    portTaxFor(itinerary), JSON.stringify(itinerary), now, now);
  const factor = DESTINATIONS[route.destination].factor * seasonFactor(route.destination, month) * (line.price_factor ?? line.factor ?? 1);
  for (const cat of CATEGORIES) {
    const fare = fareOverride?.[cat] ?? Math.round(PER_NIGHT_AED[cat] * nights * factor * (0.92 + rnd() * 0.16)) * 100;
    db.run('INSERT INTO crz_sailing_prices (sailing_id, category, fare_minor) VALUES (?, ?, ?)', id, cat, fare);
  }
  return { id, departAt, returnAt, nights, itinerary };
}

/** Idempotent seed. */
export function seed(ctx, { size } = {}) {
  const { db } = ctx;
  if (db.get('SELECT id FROM crz_sailings s WHERE EXISTS (SELECT 1 FROM crz_ships sh WHERE sh.id = s.ship_id AND sh.scenario = 0) LIMIT 1')) return { skipped: true };
  const now = typeof ctx.now === 'function' ? ctx.now() : Date.now();
  const horizonDays = size === 'small' ? 120 : 425; // ~14 months by default
  let sailings = 0;
  ctx.tx(() => {
    for (const l of LINES) {
      if (!db.get('SELECT id FROM crz_lines WHERE id = ?', l.id)) {
        db.run('INSERT INTO crz_lines (id, code, name, supplier, gratuity_minor, price_factor, color) VALUES (?, ?, ?, ?, ?, ?, ?)',
          l.id, l.code, l.name, l.supplier, l.gratuityAed * 100, l.factor, l.color);
      }
    }
    SHIPS.forEach((sh, idx) => {
      if (!db.get('SELECT id FROM crz_ships WHERE id = ?', sh.id)) insertShip(db, { ...sh, scenario: 0 });
      const line = db.get('SELECT * FROM crz_lines WHERE id = ?', sh.lineId);
      const rnd = mulberry32(hashStr(sh.id));
      const counters = sh.deployments.map(() => 0);
      let day0 = startOfDayUtc(now) + (5 + idx * 2) * DAY;
      const end = startOfDayUtc(now) + horizonDays * DAY;
      const short = sh.id.replace(/^crz_ship_/, '');
      while (day0 < end) {
        const month = new Date(day0).getUTCMonth() + 1;
        const di = sh.deployments.findIndex((d) => d.months.includes(month));
        if (di < 0) { day0 += DAY; continue; }
        const dep = sh.deployments[di];
        const routeCode = dep.routes[counters[di]++ % dep.routes.length];
        const id = `crzs_${short}_${isoDate(day0).replaceAll('-', '')}`;
        const r = insertSailing(db, { id, line, shipId: sh.id, routeCode, day0, rnd, now });
        sailings++;
        day0 += r.nights * DAY; // turnaround on disembarkation day
      }
    });
  });
  ctx.logger?.info?.('cruises seeded', { sailings });
  return { sailings };
}
