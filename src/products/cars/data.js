// OWNED BY AGENT 5 (Cars) — static reference data: fictional rental companies, branches, car groups, extras, fees.
// All money in AED minor units (fils).

/** Car groups, ordered by rank for upgrades: economy < compact < suv < luxury < van. */
export const GROUPS = [
  { code: 'economy', rank: 1, label: 'Economy', seats: 4, bags: 1, doors: 4, transmission: 'automatic', ac: true, baseDayMinor: 9500,
    models: ['Toyota Yaris', 'Nissan Sunny', 'Kia Picanto'] },
  { code: 'compact', rank: 2, label: 'Compact', seats: 5, bags: 2, doors: 4, transmission: 'automatic', ac: true, baseDayMinor: 12500,
    models: ['Volkswagen Golf', 'Toyota Corolla', 'Hyundai Elantra'] },
  { code: 'suv', rank: 3, label: 'SUV', seats: 5, bags: 3, doors: 5, transmission: 'automatic', ac: true, baseDayMinor: 21000,
    models: ['Toyota RAV4', 'Nissan X-Trail', 'Kia Sportage'] },
  { code: 'luxury', rank: 4, label: 'Luxury', seats: 5, bags: 3, doors: 4, transmission: 'automatic', ac: true, baseDayMinor: 45000,
    models: ['Mercedes-Benz E-Class', 'BMW 5 Series', 'Audi A6'] },
  { code: 'van', rank: 5, label: 'Van / People carrier', seats: 8, bags: 5, doors: 5, transmission: 'automatic', ac: true, baseDayMinor: 29000,
    models: ['Toyota Hiace', 'Mercedes-Benz Vito', 'Kia Carnival'] },
];
export const GROUP_BY_CODE = new Map(GROUPS.map((g) => [g.code, g]));

/** Extras, priced per rental day. `maxQty` per booking. */
export const EXTRAS = [
  { code: 'child_seat', label: 'Child seat', perDayMinor: 3500, maxQty: 3 },
  { code: 'extra_driver', label: 'Additional driver', perDayMinor: 4000, maxQty: 2 },
  { code: 'gps', label: 'GPS navigation', perDayMinor: 2500, maxQty: 1 },
  { code: 'full_insurance', label: 'Full insurance (zero excess)', perDayMinor: 6500, maxQty: 1 },
];
export const EXTRA_BY_CODE = new Map(EXTRAS.map((e) => [e.code, e]));

export const FEES = {
  youngDriverPerDayMinor: 4500,  // driver aged 21–24
  youngDriverMaxAge: 24,
  minDriverAge: 21,
  maxDriverAge: 85,
  oneWaySameCityMinor: 7500,     // drop-off at another branch in the same city
  oneWaySameCountryMinor: 30000, // drop-off in another city, same country
  // cross-border one-way rentals are not offered
};

export const WHAT_TO_BRING = ['Driving licence', 'Passport', 'The card used to pay'];

/** Fictional rental companies. `supplier` = MockSupplier name. */
export const COMPANIES = [
  { id: 'drs', code: 'DRS', name: 'Desert Rose Car Rental', supplier: 'cars.desertrose', rating: 4.5, priceFactor: 1.0, phone: '+971 4 555 0101' },
  { id: 'fld', code: 'FLD', name: 'Falcon Drive', supplier: 'cars.falcondrive', rating: 4.2, priceFactor: 0.92, phone: '+971 4 555 0202' },
  { id: 'osw', code: 'OSW', name: 'Oasis Wheels', supplier: 'cars.oasiswheels', rating: 4.0, priceFactor: 0.86, phone: '+971 2 555 0303' },
  { id: 'mah', code: 'MAH', name: 'Meridian Auto Hire', supplier: 'cars.meridian', rating: 4.7, priceFactor: 1.12, phone: '+44 20 5550 0404' },
];

/** Locations: airports (IATA code) and city locations. */
export const LOCATIONS = [
  { key: 'DXB', kind: 'airport', iata: 'DXB', city: 'Dubai', country: 'AE', name: 'Dubai International Airport', area: 'Terminal 1 & 3 arrivals hall' },
  { key: 'DWC', kind: 'airport', iata: 'DWC', city: 'Dubai', country: 'AE', name: 'Dubai World Central – Al Maktoum Airport', area: 'Arrivals, car rental desks' },
  { key: 'AUH', kind: 'airport', iata: 'AUH', city: 'Abu Dhabi', country: 'AE', name: 'Zayed International Airport', area: 'Terminal A arrivals' },
  { key: 'SHJ', kind: 'airport', iata: 'SHJ', city: 'Sharjah', country: 'AE', name: 'Sharjah International Airport', area: 'Arrivals hall' },
  { key: 'DOH', kind: 'airport', iata: 'DOH', city: 'Doha', country: 'QA', name: 'Hamad International Airport', area: 'Arrivals, car rental zone' },
  { key: 'LHR', kind: 'airport', iata: 'LHR', city: 'London', country: 'GB', name: 'London Heathrow Airport', area: 'Car rental village, Northern Perimeter Rd' },
  { key: 'CDG', kind: 'airport', iata: 'CDG', city: 'Paris', country: 'FR', name: 'Paris Charles de Gaulle Airport', area: 'Terminal 2, level 0' },
  { key: 'IST', kind: 'airport', iata: 'IST', city: 'Istanbul', country: 'TR', name: 'Istanbul Airport', area: 'Arrivals floor, car rental area' },
  { key: 'JFK', kind: 'airport', iata: 'JFK', city: 'New York', country: 'US', name: 'John F. Kennedy International Airport', area: 'Federal Circle station' },
  { key: 'DXB-MARINA', kind: 'city', iata: null, city: 'Dubai', country: 'AE', name: 'Dubai Marina', area: 'Marina Walk, Tower 3' },
  { key: 'DXB-DOWNTOWN', kind: 'city', iata: null, city: 'Dubai', country: 'AE', name: 'Downtown Dubai', area: 'Sheikh Mohammed bin Rashid Blvd' },
  { key: 'AUH-CORNICHE', kind: 'city', iata: null, city: 'Abu Dhabi', country: 'AE', name: 'Abu Dhabi Corniche', area: 'Corniche Rd West' },
  { key: 'DOH-WESTBAY', kind: 'city', iata: null, city: 'Doha', country: 'QA', name: 'Doha West Bay', area: 'Diplomatic St' },
  { key: 'LON-PADDINGTON', kind: 'city', iata: null, city: 'London', country: 'GB', name: 'London Paddington', area: 'Praed St' },
  { key: 'PAR-GARELYON', kind: 'city', iata: null, city: 'Paris', country: 'FR', name: 'Paris Gare de Lyon', area: 'Rue de Bercy' },
  { key: 'IST-TAKSIM', kind: 'city', iata: null, city: 'Istanbul', country: 'TR', name: 'Istanbul Taksim', area: 'Cumhuriyet Cd' },
  { key: 'NYC-MIDTOWN', kind: 'city', iata: null, city: 'New York', country: 'US', name: 'Manhattan Midtown', area: 'W 43rd St' },
];

/** Which company serves which location (every location has ≥2 companies so disruptions have alternatives). */
export const PRESENCE = {
  drs: ['DXB', 'DWC', 'AUH', 'SHJ', 'DOH', 'IST', 'DXB-MARINA', 'DXB-DOWNTOWN', 'AUH-CORNICHE', 'DOH-WESTBAY', 'IST-TAKSIM'],
  fld: ['DXB', 'AUH', 'SHJ', 'DOH', 'LHR', 'CDG', 'IST', 'DXB-MARINA', 'AUH-CORNICHE', 'LON-PADDINGTON', 'PAR-GARELYON'],
  osw: ['DXB', 'DWC', 'AUH', 'DOH', 'IST', 'JFK', 'DXB-DOWNTOWN', 'DOH-WESTBAY', 'IST-TAKSIM', 'NYC-MIDTOWN'],
  mah: ['DXB', 'LHR', 'CDG', 'JFK', 'DXB-MARINA', 'LON-PADDINGTON', 'PAR-GARELYON', 'NYC-MIDTOWN'],
};

/** Fleet size per group: airports carry more cars than city branches. */
export const FLEET = {
  airport: { economy: 12, compact: 10, suv: 8, luxury: 4, van: 3 },
  city: { economy: 6, compact: 5, suv: 3, luxury: 2, van: 1 },
};

export const OPENING_HOURS = { airport: '24 hours', city: '08:00–22:00' };
