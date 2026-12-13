// OWNED BY AGENT 10 (QA) — search query generators shared by the rule-3 test and the holiday-sale load test.
const DAY = 86_400_000;
const iso = (ms) => new Date(ms).toISOString().slice(0, 10);

export const FLIGHT_DESTS = ['LHR', 'CDG', 'IST', 'DOH', 'CAI', 'BKK', 'SIN', 'JFK', 'FRA', 'AUH'];
export const HOTEL_CITIES = ['DXB', 'LON', 'PAR', 'IST', 'DOH', 'CAI', 'BKK', 'SIN', 'NYC', 'AUH'];
export const CAR_LOCATIONS = ['DXB', 'AUH', 'LHR', 'CDG', 'IST'];
export const CRUISE_DESTS = ['arabian-gulf', 'mediterranean', 'northern-europe', 'caribbean', 'southeast-asia'];

/**
 * Build search path #i for a product. `spread` controls how many distinct queries exist per product (cache keys).
 * @param {'flights'|'hotels'|'cars'|'cruises'} product @param {number} i @param {{now?:number, spread?:number, offsetDays?:number}} [o]
 */
export function searchPath(product, i, { now = Date.now(), spread = 40, offsetDays = 0 } = {}) {
  const k = i % spread;
  const day = now + (5 + offsetDays + (k % 20)) * DAY;
  switch (product) {
    case 'flights': {
      const to = FLIGHT_DESTS[k % FLIGHT_DESTS.length];
      return `/api/flights/search?from=DXB&to=${to}&date=${iso(day)}&passengers=${1 + (k % 2)}`;
    }
    case 'hotels': {
      const city = HOTEL_CITIES[k % HOTEL_CITIES.length];
      return `/api/hotels/search?city=${city}&checkIn=${iso(day)}&checkOut=${iso(day + (2 + (k % 3)) * DAY)}&guests=2`;
    }
    case 'cars': {
      const loc = CAR_LOCATIONS[k % CAR_LOCATIONS.length];
      const pick = Date.parse(`${iso(day)}T10:00:00Z`);
      return `/api/cars/search?pickUp=${loc}&pickUpAt=${new Date(pick).toISOString()}&dropOffAt=${new Date(pick + (3 + (k % 4)) * DAY).toISOString()}&driverAge=35`;
    }
    case 'cruises': {
      const dest = CRUISE_DESTS[k % CRUISE_DESTS.length];
      const m = new Date(now + (30 + 30 * (k % 8) + offsetDays) * DAY);
      return `/api/cruises/search?destination=${dest}&month=${m.getUTCFullYear()}-${String(m.getUTCMonth() + 1).padStart(2, '0')}`;
    }
    default: throw new Error(`unknown product ${product}`);
  }
}

export const PRODUCTS = ['flights', 'hotels', 'cars', 'cruises'];

/** Percentile of a numeric array (nearest-rank). */
export function percentile(values, p) {
  if (!values.length) return null;
  const s = [...values].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.max(0, Math.ceil((p / 100) * s.length) - 1))];
}
