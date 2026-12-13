// OWNED BY AGENT 3 (Flights) — static reference data: airports, mock airlines, aircraft, fare families, routes.
// All money is AED minor units (fils). Times are epoch ms; airports carry a fixed UTC offset (no DST) used to
// build local departure times and to interpret "date" search parameters in the origin's local day.
import { WORLD_AIRPORTS } from './world.js';

/** @type {{code:string, name:string, city:string, country:string, tz:number, lat:number, lon:number}[]} tz = UTC offset in minutes */
const BASE_AIRPORTS = [
  { code: 'DXB', name: 'Dubai International', city: 'Dubai', country: 'AE', tz: 240, lat: 25.2532, lon: 55.3657 },
  { code: 'AUH', name: 'Zayed International', city: 'Abu Dhabi', country: 'AE', tz: 240, lat: 24.4330, lon: 54.6511 },
  { code: 'LHR', name: 'London Heathrow', city: 'London', country: 'GB', tz: 0, lat: 51.4700, lon: -0.4543 },
  { code: 'CDG', name: 'Paris Charles de Gaulle', city: 'Paris', country: 'FR', tz: 60, lat: 49.0097, lon: 2.5479 },
  { code: 'JFK', name: 'New York John F. Kennedy', city: 'New York', country: 'US', tz: -300, lat: 40.6413, lon: -73.7781 },
  { code: 'BOM', name: 'Mumbai Chhatrapati Shivaji Maharaj', city: 'Mumbai', country: 'IN', tz: 330, lat: 19.0896, lon: 72.8656 },
  { code: 'DEL', name: 'Delhi Indira Gandhi', city: 'Delhi', country: 'IN', tz: 330, lat: 28.5562, lon: 77.1000 },
  { code: 'IST', name: 'Istanbul Airport', city: 'Istanbul', country: 'TR', tz: 180, lat: 41.2753, lon: 28.7519 },
  { code: 'DOH', name: 'Doha Hamad International', city: 'Doha', country: 'QA', tz: 180, lat: 25.2731, lon: 51.6081 },
  { code: 'CAI', name: 'Cairo International', city: 'Cairo', country: 'EG', tz: 120, lat: 30.1219, lon: 31.4056 },
  { code: 'SIN', name: 'Singapore Changi', city: 'Singapore', country: 'SG', tz: 480, lat: 1.3644, lon: 103.9915 },
  { code: 'BKK', name: 'Bangkok Suvarnabhumi', city: 'Bangkok', country: 'TH', tz: 420, lat: 13.6900, lon: 100.7501 },
  { code: 'FRA', name: 'Frankfurt am Main', city: 'Frankfurt', country: 'DE', tz: 60, lat: 50.0379, lon: 8.5622 },
  { code: 'AMS', name: 'Amsterdam Schiphol', city: 'Amsterdam', country: 'NL', tz: 60, lat: 52.3105, lon: 4.7683 },
  { code: 'MAD', name: 'Madrid Barajas', city: 'Madrid', country: 'ES', tz: 60, lat: 40.4983, lon: -3.5676 },
  { code: 'RUH', name: 'Riyadh King Khalid International', city: 'Riyadh', country: 'SA', tz: 180, lat: 24.9576, lon: 46.6988 },
  { code: 'JED', name: 'Jeddah King Abdulaziz International', city: 'Jeddah', country: 'SA', tz: 180, lat: 21.6796, lon: 39.1565 },
  { code: 'KHI', name: 'Karachi Jinnah International', city: 'Karachi', country: 'PK', tz: 300, lat: 24.9065, lon: 67.1608 },
  { code: 'NBO', name: 'Nairobi Jomo Kenyatta International', city: 'Nairobi', country: 'KE', tz: 180, lat: -1.3192, lon: 36.9278 },
  { code: 'SYD', name: 'Sydney Kingsford Smith', city: 'Sydney', country: 'AU', tz: 660, lat: -33.9399, lon: 151.1753 },
];

/**
 * Fictional airlines. Each has its own MockSupplier instance (supplier name = `airline-<code>`).
 * ticketPrefix = 3-digit airline accounting code used as e-ticket prefix (13 digits total).
 */
export const AIRLINES = [
  { code: 'FA', name: 'Falcon Air', hub: 'DXB', ticketPrefix: '781', fleet: ['A320', 'B789', 'A359'], priceFactor: 1.08 },
  { code: 'GH', name: 'Gulf Horizon', hub: 'AUH', ticketPrefix: '642', fleet: ['B738', 'B789'], priceFactor: 1.0 },
  { code: 'AS', name: 'Atlas Skyways', hub: 'IST', ticketPrefix: '535', fleet: ['A320', 'A359'], priceFactor: 0.94 },
  { code: 'DZ', name: 'Desert Zephyr', hub: 'DXB', ticketPrefix: '417', fleet: ['B738', 'A320'], priceFactor: 0.82 },
  { code: 'MO', name: 'Monsoon Orient', hub: 'SIN', ticketPrefix: '368', fleet: ['A359', 'B789', 'A320'], priceFactor: 1.03 },
];

export const supplierNameFor = (airlineCode) => `airline-${airlineCode.toLowerCase()}`;

/**
 * Seat layouts. groups: seat letters split by aisles. Seat type precedence: exit_row > extra_legroom > standard.
 * Business seats are type 'standard' within cabin 'business'.
 */
export const AIRCRAFT = {
  A320: {
    name: 'Airbus A320',
    cabins: [{ cabin: 'economy', fromRow: 1, toRow: 30, groups: ['ABC', 'DEF'], exitRows: [11, 12], extraLegroomRows: [1, 2] }],
  },
  B738: {
    name: 'Boeing 737-800',
    cabins: [{ cabin: 'economy', fromRow: 1, toRow: 27, groups: ['ABC', 'DEF'], exitRows: [14, 15], extraLegroomRows: [1] }],
  },
  B789: {
    name: 'Boeing 787-9 Dreamliner',
    cabins: [
      { cabin: 'business', fromRow: 1, toRow: 7, groups: ['A', 'DG', 'K'], exitRows: [], extraLegroomRows: [] },
      { cabin: 'economy', fromRow: 20, toRow: 50, groups: ['ABC', 'DEF', 'GHK'], exitRows: [20, 35], extraLegroomRows: [21] },
    ],
  },
  A359: {
    name: 'Airbus A350-900',
    cabins: [
      { cabin: 'business', fromRow: 1, toRow: 8, groups: ['A', 'DG', 'K'], exitRows: [], extraLegroomRows: [] },
      { cabin: 'economy', fromRow: 20, toRow: 52, groups: ['ABC', 'DEF', 'GHK'], exitRows: [20, 38], extraLegroomRows: [21, 39] },
    ],
  },
};

export const CABINS = ['economy', 'business'];
export const CABIN_RANK = { economy: 1, business: 2 };
export const CABIN_FACTOR = { economy: 1, business: 3.6 };

/**
 * Fare families. Inclusions are what the front end shows; refund/change rules drive cancelItem.
 * refund: 'none' (only taxes back), 'fee' (price minus fee per passenger), 'full'.
 */
export const FARE_FAMILIES = {
  Basic: {
    rank: 1, factor: 1.0,
    inclusions: { cabinBagKg: 7, checkedBags: 0, checkedBagKg: 0, seatChoice: 'paid', changes: 'not_allowed', refund: 'none', miles: 50 },
    changeFeeMinor: null, refundFeeMinor: null,
    seatFeeMinor: { standard: 3500, extra_legroom: 9000, exit_row: 9000 },
  },
  Standard: {
    rank: 2, factor: 1.28,
    inclusions: { cabinBagKg: 7, checkedBags: 1, checkedBagKg: 25, seatChoice: 'standard_free', changes: 'fee', changeFeeAed: 150, refund: 'fee', refundFeeAed: 250, miles: 100 },
    changeFeeMinor: 15000, refundFeeMinor: 25000,
    seatFeeMinor: { standard: 0, extra_legroom: 9000, exit_row: 9000 },
  },
  Flex: {
    rank: 3, factor: 1.65,
    inclusions: { cabinBagKg: 7, checkedBags: 2, checkedBagKg: 32, seatChoice: 'all_free', changes: 'free', refund: 'full', miles: 150 },
    changeFeeMinor: 0, refundFeeMinor: 0,
    seatFeeMinor: { standard: 0, extra_legroom: 0, exit_row: 0 },
  },
};
export const FARE_NAMES = Object.keys(FARE_FAMILIES);
/** Portion of a fare that is government taxes (refundable even on Basic). */
export const TAX_SHARE = 0.18;

/**
 * Routes: [from, to, durationMin, baseEconomyBasicAED, dailyFrequencyByAirline]. Each route is seeded in both
 * directions. Frequencies = number of daily flights per airline code.
 */
const BASE_ROUTES = [
  ['DXB', 'LHR', 470, 1650, { FA: 3, GH: 1, DZ: 1 }],
  ['DXB', 'CDG', 440, 1580, { FA: 2, AS: 1 }],
  ['DXB', 'JFK', 845, 3150, { FA: 2, GH: 1 }],
  ['DXB', 'BOM', 185, 620, { FA: 2, DZ: 2, MO: 1 }],
  ['DXB', 'DEL', 210, 680, { FA: 2, DZ: 1 }],
  ['DXB', 'IST', 290, 980, { FA: 1, AS: 2 }],
  ['DXB', 'DOH', 70, 420, { FA: 2, DZ: 2 }],
  ['DXB', 'CAI', 230, 890, { FA: 1, DZ: 1 }],
  ['DXB', 'SIN', 440, 1720, { FA: 1, MO: 2 }],
  ['DXB', 'BKK', 380, 1390, { FA: 1, MO: 1 }],
  ['DXB', 'FRA', 400, 1540, { FA: 1, AS: 1 }],
  ['DXB', 'AMS', 425, 1560, { FA: 1, GH: 1 }],
  ['DXB', 'MAD', 470, 1610, { FA: 1 }],
  ['DXB', 'RUH', 115, 520, { FA: 1, DZ: 2 }],
  ['DXB', 'JED', 185, 640, { FA: 1, DZ: 1 }],
  ['DXB', 'KHI', 125, 560, { FA: 1, DZ: 1 }],
  ['DXB', 'NBO', 300, 1240, { FA: 1 }],
  ['DXB', 'SYD', 840, 3890, { FA: 1, MO: 1 }],
  ['AUH', 'LHR', 475, 1620, { GH: 2 }],
  ['AUH', 'BOM', 190, 600, { GH: 1 }],
  ['AUH', 'JFK', 850, 3090, { GH: 1 }],
  ['AUH', 'CDG', 450, 1560, { GH: 1 }],
  ['IST', 'LHR', 235, 820, { AS: 2 }],
  ['IST', 'FRA', 185, 640, { AS: 1 }],
  ['IST', 'JFK', 660, 2450, { AS: 1 }],
  ['LHR', 'JFK', 480, 2100, { GH: 1, AS: 1 }],
  ['CDG', 'JFK', 500, 2150, { AS: 1 }],
  ['SIN', 'SYD', 470, 1650, { MO: 2 }],
  ['SIN', 'BKK', 140, 480, { MO: 2 }],
  ['BOM', 'DEL', 130, 310, { MO: 1, DZ: 1 }],
  ['DOH', 'LHR', 420, 1500, { GH: 1 }],
];

/**
 * Codeshares: the marketing airline sells seats on the operating airline's flights under its own number.
 * [operatingAirline, from, to, marketingAirline]
 */
export const CODESHARES = [
  ['FA', 'DXB', 'LHR', 'GH'],
  ['FA', 'DXB', 'SIN', 'MO'],
  ['AS', 'DXB', 'IST', 'FA'],
  ['MO', 'DXB', 'BOM', 'FA'],
  ['GH', 'LHR', 'JFK', 'AS'],
];

/** Departure hours (local) cycled per route/airline to spread the schedule over the day. */
export const DEPARTURE_SLOTS = [2, 7, 9, 14, 16, 20, 22, 11, 5, 18];

// ------------------------------------------------------------------ worldwide network (generated)
// Every airport in WORLD_AIRPORTS is bookable: it flies to Dubai (the agency's home) and to its two nearest hubs;
// global super-hubs are meshed and regional hubs connect to their nearest super-hubs, so any two airports are joined
// non-stop or with one connection. Durations and base fares come from the great-circle distance. Hand-written
// BASE_ROUTES keep their flight numbers (generated routes are appended after them).

const baseCodes = new Set(BASE_AIRPORTS.map((a) => a.code));
/** @type {{code:string, name:string, city:string, country:string, tz:number, lat:number, lon:number}[]} */
export const AIRPORTS = [
  ...BASE_AIRPORTS,
  ...WORLD_AIRPORTS.filter((w) => !baseCodes.has(w[0])).map(([code, name, city, country, tz, lat, lon]) => ({ code, name, city, country, tz, lat, lon })),
];
const ROLE = new Map(WORLD_AIRPORTS.map((w) => [w[0], w[7] || '']));
export const SUPER_HUBS = AIRPORTS.filter((a) => ROLE.get(a.code) === 'S').map((a) => a.code);
export const HUB_CODES = AIRPORTS.filter((a) => ROLE.get(a.code) === 'S' || ROLE.get(a.code) === 'H').map((a) => a.code);

const byCode = new Map(AIRPORTS.map((a) => [a.code, a]));
export function distanceKm(a, b) {
  const A = byCode.get(a), B = byCode.get(b);
  const r = Math.PI / 180;
  const h = Math.sin(((B.lat - A.lat) * r) / 2) ** 2 + Math.cos(A.lat * r) * Math.cos(B.lat * r) * Math.sin(((B.lon - A.lon) * r) / 2) ** 2;
  return 2 * 6371 * Math.asin(Math.sqrt(h));
}

const REGION_AIRLINE = (() => {
  const ME = 'AE QA BH KW OM SA JO LB IQ IR IL'.split(' ');
  const SOUTH_ASIA = 'IN PK BD LK MV NP AF UZ KZ KG'.split(' ');
  const EAST = 'SG MY TH ID PH VN KH MM HK MO TW CN KR JP MN AU NZ FJ PF'.split(' ');
  const AFRICA = 'EG MA TN DZ SD ET KE UG RW TZ SO DJ NG GH SN CI ZA ZM ZW MU SC MG'.split(' ');
  return (code) => {
    const a = byCode.get(code);
    if (a.lon < -30) return 'GH';                 // the Americas
    if (ME.includes(a.country)) return 'FA';
    if (SOUTH_ASIA.includes(a.country)) return 'DZ';
    if (EAST.includes(a.country)) return 'MO';
    if (AFRICA.includes(a.country)) return 'FA';
    return 'AS';                                    // Europe, Turkey, Caucasus
  };
})();

function generateRoutes() {
  const have = new Set(BASE_ROUTES.flatMap(([f, t]) => [`${f}-${t}`, `${t}-${f}`]));
  const out = [];
  const add = (f, t) => {
    if (f === t || have.has(`${f}-${t}`)) return;
    have.add(`${f}-${t}`); have.add(`${t}-${f}`);
    const km = distanceKm(f, t);
    const dur = Math.round(km / 820 * 60 + 35);
    const aed = Math.round((250 + km * 0.25) / 10) * 10;
    // Airline: the one serving the far end's region (Dubai routes are flown by Falcon Air).
    const far = f === 'DXB' ? t : t === 'DXB' ? f : (distanceKm('DXB', f) > distanceKm('DXB', t) ? f : t);
    const airline = (f === 'DXB' || t === 'DXB') ? 'FA' : REGION_AIRLINE(far);
    out.push([f, t, dur, aed, { [airline]: 1 }]);
  };
  const nearest = (code, pool, n) => pool.filter((c) => c !== code).sort((x, y) => distanceKm(code, x) - distanceKm(code, y)).slice(0, n);
  // 1) super-hub mesh (skip the very longest sectors)
  for (let i = 0; i < SUPER_HUBS.length; i++) for (let j = i + 1; j < SUPER_HUBS.length; j++) {
    if (distanceKm(SUPER_HUBS[i], SUPER_HUBS[j]) <= 15500) add(SUPER_HUBS[i], SUPER_HUBS[j]);
  }
  // 2) regional hubs → nearest 3 super-hubs + Dubai; regional hubs within 3,500 km of each other
  const regional = HUB_CODES.filter((c) => !SUPER_HUBS.includes(c));
  for (const h of regional) {
    add('DXB', h);
    for (const s of nearest(h, SUPER_HUBS, 3)) add(h, s);
    for (const o of regional) if (o !== h && distanceKm(h, o) <= 3500) add(h, o);
  }
  // 3) every other airport → Dubai + its 2 nearest hubs
  for (const a of AIRPORTS) {
    if (HUB_CODES.includes(a.code)) continue;
    add('DXB', a.code);
    for (const h of nearest(a.code, HUB_CODES, 2)) add(a.code, h);
  }
  return out;
}

/**
 * Routes: [from, to, durationMin, baseEconomyBasicAED, dailyFrequencyByAirline]. Each route is seeded in both
 * directions. Frequencies = number of daily flights per airline code.
 */
export const ROUTES = [...BASE_ROUTES, ...generateRoutes()];
