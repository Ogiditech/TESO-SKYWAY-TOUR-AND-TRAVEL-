// OWNED BY AGENT 6 (CRUISES) — static reference data: fictional cruise lines, ships, deck templates, ports, routes.
// Everything here is fictional. Prices are AED (major units here; converted to minor units in pricing.js).

export const CATEGORIES = ['inside', 'oceanview', 'balcony', 'suite'];
export const CATEGORY_RANK = Object.freeze({ inside: 0, oceanview: 1, balcony: 2, suite: 3 });
export const CATEGORY_LABEL = Object.freeze({
  inside: { en: 'Inside', ar: 'داخلية' },
  oceanview: { en: 'Ocean view', ar: 'إطلالة على المحيط' },
  balcony: { en: 'Balcony', ar: 'شرفة' },
  suite: { en: 'Suite', ar: 'جناح' },
});

/** Base cabin fare per night per cabin (AED, up to 2 guests), before destination/season/line factors. */
export const PER_NIGHT_AED = Object.freeze({ inside: 380, oceanview: 520, balcony: 760, suite: 1450 });
/** Extra per night for each guest beyond 2 in the same cabin (AED). */
export const EXTRA_GUEST_PER_NIGHT_AED = 140;

export const DESTINATIONS = Object.freeze({
  'arabian-gulf': { code: 'arabian-gulf', name: 'Arabian Gulf', ar: 'الخليج العربي', factor: 1.0 },
  mediterranean: { code: 'mediterranean', name: 'Mediterranean', ar: 'البحر المتوسط', factor: 1.15 },
  'northern-europe': { code: 'northern-europe', name: 'Northern Europe', ar: 'شمال أوروبا', factor: 1.25 },
  caribbean: { code: 'caribbean', name: 'Caribbean', ar: 'الكاريبي', factor: 1.05 },
  'southeast-asia': { code: 'southeast-asia', name: 'Southeast Asia', ar: 'جنوب شرق آسيا', factor: 0.95 },
});

export const PORTS = Object.freeze({
  DXB: { name: 'Dubai', country: 'United Arab Emirates' },
  AUH: { name: 'Abu Dhabi', country: 'United Arab Emirates' },
  SIR: { name: 'Sir Bani Yas Island', country: 'United Arab Emirates' },
  DOH: { name: 'Doha', country: 'Qatar' },
  BAH: { name: 'Manama', country: 'Bahrain' },
  MCT: { name: 'Muscat', country: 'Oman' },
  KHS: { name: 'Khasab', country: 'Oman' },
  SLL: { name: 'Salalah', country: 'Oman' },
  BCN: { name: 'Barcelona', country: 'Spain' },
  PMI: { name: 'Palma de Mallorca', country: 'Spain' },
  MRS: { name: 'Marseille', country: 'France' },
  GOA: { name: 'Genoa', country: 'Italy' },
  LIV: { name: 'Livorno (Florence/Pisa)', country: 'Italy' },
  CIV: { name: 'Civitavecchia (Rome)', country: 'Italy' },
  NAP: { name: 'Naples', country: 'Italy' },
  VLT: { name: 'Valletta', country: 'Malta' },
  SOU: { name: 'Southampton', country: 'United Kingdom' },
  ZEE: { name: 'Zeebrugge (Bruges)', country: 'Belgium' },
  AMS: { name: 'Amsterdam', country: 'Netherlands' },
  HAM: { name: 'Hamburg', country: 'Germany' },
  CPH: { name: 'Copenhagen', country: 'Denmark' },
  OSL: { name: 'Oslo', country: 'Norway' },
  KRS: { name: 'Kristiansand', country: 'Norway' },
  BGO: { name: 'Bergen', country: 'Norway' },
  GEI: { name: 'Geiranger', country: 'Norway' },
  OLN: { name: 'Olden', country: 'Norway' },
  MIA: { name: 'Miami', country: 'United States' },
  NAS: { name: 'Nassau', country: 'Bahamas' },
  CCY: { name: 'Coral Cay (private island)', country: 'Bahamas' },
  CZM: { name: 'Cozumel', country: 'Mexico' },
  GCM: { name: 'George Town', country: 'Cayman Islands' },
  OCJ: { name: 'Ocho Rios', country: 'Jamaica' },
  SJU: { name: 'San Juan', country: 'Puerto Rico' },
  STT: { name: 'Charlotte Amalie', country: 'US Virgin Islands' },
  SXM: { name: 'Philipsburg', country: 'Sint Maarten' },
  SIN: { name: 'Singapore', country: 'Singapore' },
  PKG: { name: 'Port Klang (Kuala Lumpur)', country: 'Malaysia' },
  PEN: { name: 'Penang', country: 'Malaysia' },
  LGK: { name: 'Langkawi', country: 'Malaysia' },
  HKT: { name: 'Phuket', country: 'Thailand' },
  KOS: { name: 'Ko Samui', country: 'Thailand' },
  LCH: { name: 'Laem Chabang (Bangkok)', country: 'Thailand' },
  PMY: { name: 'Phu My (Ho Chi Minh City)', country: 'Vietnam' },
});

/** Departure ports offered in search (BRD). */
export const DEPARTURE_PORTS = ['DXB', 'AUH', 'DOH', 'BCN', 'SOU', 'MIA', 'SIN'];

// Route templates: `days` lists one entry per day, day 1 = embarkation, last = disembarkation, null = at sea.
// nights = days.length - 1. Alternates are spare ports used when a supplier changes an itinerary.
export const ROUTES = Object.freeze({
  AG3: { destination: 'arabian-gulf', name: 'Gulf Getaway', days: ['DXB', 'KHS', 'AUH', 'DXB'] },
  AG4: { destination: 'arabian-gulf', name: 'Desert Islands', days: ['AUH', 'SIR', 'DOH', null, 'AUH'] },
  AG7: { destination: 'arabian-gulf', name: 'Pearls of the Gulf', days: ['DXB', 'AUH', 'SIR', 'DOH', 'BAH', null, 'KHS', 'DXB'] },
  AG7Q: { destination: 'arabian-gulf', name: 'Arabian Nights', days: ['DOH', 'BAH', null, 'DXB', 'KHS', 'MCT', null, 'DOH'] },
  MED4: { destination: 'mediterranean', name: 'Balearic & Provence', days: ['BCN', 'PMI', 'MRS', null, 'BCN'] },
  MED7: { destination: 'mediterranean', name: 'Western Mediterranean', days: ['BCN', 'PMI', 'MRS', 'CIV', 'NAP', 'VLT', null, 'BCN'] },
  MED10: { destination: 'mediterranean', name: 'Grand Mediterranean', days: ['BCN', 'PMI', null, 'VLT', 'NAP', 'CIV', 'LIV', 'GOA', 'MRS', null, 'BCN'] },
  NEU3: { destination: 'northern-europe', name: 'Low Countries Short Break', days: ['SOU', 'ZEE', 'AMS', 'SOU'] },
  NEU7: { destination: 'northern-europe', name: 'Norwegian Fjords', days: ['SOU', null, 'GEI', 'OLN', 'BGO', null, 'ZEE', 'SOU'] },
  NEU14: { destination: 'northern-europe', name: 'Baltic & Fjords Explorer', days: ['SOU', 'ZEE', 'AMS', 'HAM', null, 'CPH', 'OSL', 'KRS', null, 'BGO', 'GEI', 'OLN', null, null, 'SOU'] },
  CAR4: { destination: 'caribbean', name: 'Bahamas Escape', days: ['MIA', 'NAS', 'CCY', null, 'MIA'] },
  CAR7W: { destination: 'caribbean', name: 'Western Caribbean', days: ['MIA', null, 'OCJ', 'GCM', 'CZM', null, 'NAS', 'MIA'] },
  CAR7E: { destination: 'caribbean', name: 'Eastern Caribbean', days: ['MIA', null, 'SJU', 'STT', 'SXM', null, 'NAS', 'MIA'] },
  SEA3: { destination: 'southeast-asia', name: 'Straits Sampler', days: ['SIN', 'PKG', null, 'SIN'] },
  SEA5: { destination: 'southeast-asia', name: 'Malaysian Islands', days: ['SIN', 'PKG', 'PEN', 'LGK', null, 'SIN'] },
  SEA7: { destination: 'southeast-asia', name: 'Gulf of Thailand & Vietnam', days: ['SIN', null, 'KOS', 'LCH', null, 'PMY', null, 'SIN'] },
  SEA10: { destination: 'southeast-asia', name: 'Andaman & Siam Discovery', days: ['SIN', 'PKG', 'PEN', 'LGK', 'HKT', null, null, 'KOS', 'LCH', null, 'SIN'] },
});

/** Spare ports per destination (used to build a changed itinerary). */
export const ALTERNATE_PORTS = Object.freeze({
  'arabian-gulf': ['MCT', 'SLL', 'BAH', 'SIR'],
  mediterranean: ['VLT', 'GOA', 'LIV', 'PMI'],
  'northern-europe': ['KRS', 'OSL', 'HAM', 'ZEE'],
  caribbean: ['CZM', 'NAS', 'SXM', 'GCM'],
  'southeast-asia': ['PEN', 'HKT', 'LGK', 'PKG'],
});

// Cruise lines = mock suppliers (one MockSupplier subclass instance each).
export const LINES = Object.freeze([
  { id: 'crz_line_acc', code: 'ACC', supplier: 'azure-crescent-cruises', name: 'Azure Crescent Cruises', gratuityAed: 55, factor: 1.0, color: '#1B6CA8' },
  { id: 'crz_line_msl', code: 'MSL', supplier: 'meridian-star-line', name: 'Meridian Star Line', gratuityAed: 62, factor: 1.12, color: '#6B3FA0' },
  { id: 'crz_line_chv', code: 'CHV', supplier: 'coral-horizon-voyages', name: 'Coral Horizon Voyages', gratuityAed: 58, factor: 0.96, color: '#E2725B' },
]);

// Deck layout templates. Each row: [category, count, sizeM2, maxGuests, priceFactor].
const LAYOUT_CLASSIC = [
  { deck: 4, name: 'Coral', rows: [['inside', 14, 13, 2, 1.0], ['oceanview', 8, 17, 3, 1.0]] },
  { deck: 5, name: 'Lagoon', rows: [['inside', 10, 14, 2, 1.02], ['oceanview', 10, 18, 4, 1.03]] },
  { deck: 6, name: 'Horizon', rows: [['balcony', 18, 21, 3, 1.0]] },
  { deck: 7, name: 'Vista', rows: [['balcony', 14, 22, 3, 1.04], ['balcony', 4, 26, 4, 1.12]] },
  { deck: 8, name: 'Sky', rows: [['balcony', 8, 22, 3, 1.08], ['suite', 6, 36, 4, 1.0]] },
  { deck: 9, name: 'Pinnacle', rows: [['suite', 4, 54, 6, 1.35]] },
];
const LAYOUT_COMPACT = [
  { deck: 3, name: 'Marina', rows: [['inside', 12, 12, 2, 1.0], ['oceanview', 6, 16, 2, 1.0]] },
  { deck: 4, name: 'Atlantic', rows: [['inside', 8, 13, 3, 1.03], ['oceanview', 8, 17, 3, 1.04]] },
  { deck: 5, name: 'Pacific', rows: [['balcony', 16, 20, 3, 1.0]] },
  { deck: 6, name: 'Aurora', rows: [['balcony', 12, 21, 3, 1.05], ['suite', 4, 34, 4, 1.0]] },
  { deck: 7, name: 'Zenith', rows: [['suite', 3, 48, 5, 1.3]] },
];

// Ships with seasonal deployments: in months listed in `months` the ship cycles through `routes`.
export const SHIPS = Object.freeze([
  { id: 'crz_ship_azure_pearl', lineId: 'crz_line_acc', name: 'Azure Pearl', built: 2019, tonnage: 118000, layout: LAYOUT_CLASSIC,
    deployments: [{ months: [11, 12, 1, 2, 3, 4], routes: ['AG7', 'AG3', 'AG4'] }, { months: [5, 6, 7, 8, 9, 10], routes: ['SEA7', 'SEA3', 'SEA5'] }] },
  { id: 'crz_ship_azure_falcon', lineId: 'crz_line_acc', name: 'Azure Falcon', built: 2022, tonnage: 96000, layout: LAYOUT_COMPACT,
    deployments: [{ months: [11, 12, 1, 2, 3], routes: ['AG7Q', 'AG4', 'AG3'] }, { months: [4, 5, 6, 7, 8, 9, 10], routes: ['MED7', 'MED4'] }] },
  { id: 'crz_ship_meridian_aurora', lineId: 'crz_line_msl', name: 'Meridian Aurora', built: 2018, tonnage: 132000, layout: LAYOUT_CLASSIC,
    deployments: [{ months: [4, 5, 6, 7, 8, 9, 10], routes: ['NEU7', 'NEU14', 'NEU3'] }, { months: [11, 12, 1, 2, 3], routes: ['CAR7E', 'CAR4'] }] },
  { id: 'crz_ship_meridian_vela', lineId: 'crz_line_msl', name: 'Meridian Vela', built: 2021, tonnage: 104000, layout: LAYOUT_CLASSIC,
    deployments: [{ months: [4, 5, 6, 7, 8, 9, 10], routes: ['MED10', 'MED7'] }, { months: [11, 12, 1, 2, 3], routes: ['AG7', 'AG7Q'] }] },
  { id: 'crz_ship_coral_majesty', lineId: 'crz_line_chv', name: 'Coral Majesty', built: 2020, tonnage: 142000, layout: LAYOUT_CLASSIC,
    deployments: [{ months: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12], routes: ['CAR7W', 'CAR4', 'CAR7E'] }] },
  { id: 'crz_ship_coral_lotus', lineId: 'crz_line_chv', name: 'Coral Lotus', built: 2017, tonnage: 88000, layout: LAYOUT_COMPACT,
    deployments: [{ months: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12], routes: ['SEA10', 'SEA5', 'SEA3'] }] },
]);

/** Season factor by month (1–12) and destination: busier months cost more. */
export function seasonFactor(destination, month) {
  const peak = {
    'arabian-gulf': [12, 1, 2, 3], mediterranean: [6, 7, 8], 'northern-europe': [6, 7, 8],
    caribbean: [12, 1, 2, 3], 'southeast-asia': [12, 1, 2],
  }[destination] || [];
  return peak.includes(month) ? 1.18 : 1.0;
}

/** Default arrive/depart times for itinerary days (local time strings). */
export const TIMES = Object.freeze({ embarkDepart: '17:00', portArrive: '08:00', portDepart: '18:00', disembarkArrive: '07:00' });
