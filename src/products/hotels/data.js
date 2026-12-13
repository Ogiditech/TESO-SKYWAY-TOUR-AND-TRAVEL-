// OWNED BY AGENT 4 (Hotels) — static reference data: cities, landmarks, hotel chains (= mock suppliers),
// board types, rate plans and the deterministic hotel catalogue generator used by seed().
// All names are fictional. Coordinates of cities/landmarks are real so distances are meaningful.

/** Board types, ordered by rank (higher rank = better board). Supplements are per guest per night (AED minor). */
export const BOARDS = [
  { code: 'RO', rank: 0, label: 'Room only', labelAr: 'غرفة فقط' },
  { code: 'BB', rank: 1, label: 'Bed & breakfast', labelAr: 'مبيت وإفطار' },
  { code: 'HB', rank: 2, label: 'Half board', labelAr: 'نصف إقامة' },
  { code: 'AI', rank: 3, label: 'All inclusive', labelAr: 'شامل كليًا' },
];
export const BOARD_BY_CODE = Object.fromEntries(BOARDS.map((b) => [b.code, b]));

/** Rate plans. `flex` = free cancellation until N days before check-in; `nonref` = cheaper, no refund. */
export const RATE_PLANS = {
  flex: { code: 'flex', label: 'Free cancellation', labelAr: 'إلغاء مجاني', refundable: true },
  nonref: { code: 'nonref', label: 'Non-refundable', labelAr: 'غير قابل للاسترداد', refundable: false, discount: 0.12 },
};

/** Room type templates. `mult` multiplies the hotel's base nightly rate. */
export const ROOM_TEMPLATES = {
  standard: { code: 'standard', name: 'Standard Room', maxOccupancy: 2, bed: '1 queen bed or 2 twin beds', sizeSqm: 26, mult: 1.0, minStars: 2, cap: [18, 36] },
  deluxe: { code: 'deluxe', name: 'Deluxe Room', maxOccupancy: 3, bed: '1 king bed + sofa bed', sizeSqm: 34, mult: 1.35, minStars: 3, cap: [10, 20] },
  family: { code: 'family', name: 'Family Room', maxOccupancy: 4, bed: '2 double beds', sizeSqm: 42, mult: 1.6, minStars: 2, cap: [6, 12] },
  suite: { code: 'suite', name: 'Junior Suite', maxOccupancy: 3, bed: '1 king bed, separate living room', sizeSqm: 58, mult: 2.4, minStars: 4, cap: [3, 8] },
};

/** Hotel chains — each one is a mock supplier (see suppliers.js). */
export const CHAINS = [
  { key: 'meridia', supplier: 'meridia-lux-hotels', label: 'Meridia Lux Collection', brand: 'Meridia Lux', stars: [5, 5], rating: [8.8, 9.6], confPrefix: 'MLX', freeCancelDays: 3 },
  { key: 'azure', supplier: 'azure-crest-hotels', label: 'Azure Crest Hotels', brand: 'Azure Crest', stars: [4, 5], rating: [8.2, 9.1], confPrefix: 'ACH', freeCancelDays: 2 },
  { key: 'palmyra', supplier: 'palmyra-stays', label: 'Palmyra Stays', brand: 'Palmyra Stay', stars: [3, 4], rating: [7.6, 8.7], confPrefix: 'PLS', freeCancelDays: 2 },
  { key: 'nomad', supplier: 'nomad-inns', label: 'Nomad Inn & Suites', brand: 'Nomad Inn', stars: [2, 3], rating: [6.8, 8.1], confPrefix: 'NMD', freeCancelDays: 1 },
];
export const CHAIN_BY_SUPPLIER = Object.fromEntries(CHAINS.map((c) => [c.supplier, c]));

/** Typical nightly base rate (AED) by star rating, before city cost index. */
export const STAR_BASE_AED = { 2: 210, 3: 360, 4: 590, 5: 1050 };

/**
 * Cities. tzOffsetMin = standard UTC offset (used for check-in 15:00 / check-out 12:00 local times).
 * costIndex scales prices; peakMonths (1–12) add a seasonal uplift. Landmarks: [id, name, area, lat, lng].
 */
export const CITIES = [
  { code: 'DXB', name: 'Dubai', nameAr: 'دبي', country: 'United Arab Emirates', lat: 25.2048, lng: 55.2708, tzOffsetMin: 240, costIndex: 1.0, peakMonths: [11, 12, 1, 2, 3],
    landmarks: [['burj-khalifa', 'Burj Khalifa', 'Downtown', 25.1972, 55.2744], ['dubai-marina', 'Dubai Marina', 'Marina', 25.0805, 55.1403],
      ['palm-jumeirah', 'Palm Jumeirah', 'The Palm', 25.1124, 55.1390], ['gold-souk', 'Deira Gold Souk', 'Deira', 25.2697, 55.2962], ['dxb-airport', 'Dubai International Airport', 'Airport', 25.2532, 55.3657]] },
  { code: 'AUH', name: 'Abu Dhabi', nameAr: 'أبوظبي', country: 'United Arab Emirates', lat: 24.4539, lng: 54.3773, tzOffsetMin: 240, costIndex: 0.92, peakMonths: [11, 12, 1, 2, 3],
    landmarks: [['grand-mosque', 'Sheikh Zayed Grand Mosque', 'Grand Mosque', 24.4128, 54.4750], ['corniche-auh', 'Abu Dhabi Corniche', 'Corniche', 24.4764, 54.3226],
      ['yas-island', 'Yas Island', 'Yas', 24.4889, 54.6070], ['louvre-abu-dhabi', 'Louvre Abu Dhabi', 'Saadiyat', 24.5338, 54.3982]] },
  { code: 'LON', name: 'London', nameAr: 'لندن', country: 'United Kingdom', lat: 51.5074, lng: -0.1278, tzOffsetMin: 0, costIndex: 1.25, peakMonths: [6, 7, 8, 12],
    landmarks: [['big-ben', 'Big Ben', 'Westminster', 51.5007, -0.1246], ['tower-of-london', 'Tower of London', 'Tower Hill', 51.5081, -0.0759],
      ['hyde-park', 'Hyde Park', 'Kensington', 51.5073, -0.1657], ['heathrow', 'Heathrow Airport', 'Heathrow', 51.4700, -0.4543]] },
  { code: 'PAR', name: 'Paris', nameAr: 'باريس', country: 'France', lat: 48.8566, lng: 2.3522, tzOffsetMin: 60, costIndex: 1.2, peakMonths: [5, 6, 7, 8, 12],
    landmarks: [['eiffel-tower', 'Eiffel Tower', 'Champ de Mars', 48.8584, 2.2945], ['louvre-museum', 'Louvre Museum', 'Louvre', 48.8606, 2.3376],
      ['arc-de-triomphe', 'Arc de Triomphe', 'Champs-Élysées', 48.8738, 2.2950], ['sacre-coeur', 'Sacré-Cœur', 'Montmartre', 48.8867, 2.3431]] },
  { code: 'IST', name: 'Istanbul', nameAr: 'إسطنبول', country: 'Türkiye', lat: 41.0082, lng: 28.9784, tzOffsetMin: 180, costIndex: 0.7, peakMonths: [4, 5, 6, 9, 10],
    landmarks: [['hagia-sophia', 'Hagia Sophia', 'Sultanahmet', 41.0086, 28.9802], ['taksim-square', 'Taksim Square', 'Taksim', 41.0370, 28.9850],
      ['grand-bazaar', 'Grand Bazaar', 'Beyazıt', 41.0107, 28.9681], ['bosphorus', 'Bosphorus Waterfront', 'Beşiktaş', 41.0422, 29.0083]] },
  { code: 'DOH', name: 'Doha', nameAr: 'الدوحة', country: 'Qatar', lat: 25.2854, lng: 51.5310, tzOffsetMin: 180, costIndex: 0.95, peakMonths: [11, 12, 1, 2, 3],
    landmarks: [['museum-islamic-art', 'Museum of Islamic Art', 'Corniche', 25.2955, 51.5394], ['the-pearl', 'The Pearl-Qatar', 'The Pearl', 25.3714, 51.5509],
      ['souq-waqif', 'Souq Waqif', 'Old Doha', 25.2867, 51.5333], ['west-bay', 'West Bay', 'West Bay', 25.3211, 51.5306]] },
  { code: 'CAI', name: 'Cairo', nameAr: 'القاهرة', country: 'Egypt', lat: 30.0444, lng: 31.2357, tzOffsetMin: 120, costIndex: 0.55, peakMonths: [10, 11, 12, 1, 2, 3],
    landmarks: [['pyramids-giza', 'Pyramids of Giza', 'Giza', 29.9792, 31.1342], ['egyptian-museum', 'Egyptian Museum', 'Tahrir', 30.0478, 31.2336],
      ['zamalek', 'Zamalek', 'Zamalek', 30.0609, 31.2197], ['khan-el-khalili', 'Khan el-Khalili', 'Islamic Cairo', 30.0477, 31.2623]] },
  { code: 'BKK', name: 'Bangkok', nameAr: 'بانكوك', country: 'Thailand', lat: 13.7563, lng: 100.5018, tzOffsetMin: 420, costIndex: 0.6, peakMonths: [11, 12, 1, 2],
    landmarks: [['grand-palace', 'Grand Palace', 'Rattanakosin', 13.7500, 100.4913], ['sukhumvit', 'Sukhumvit', 'Sukhumvit', 13.7373, 100.5600],
      ['siam-paragon', 'Siam Paragon', 'Siam', 13.7462, 100.5347], ['chao-phraya', 'Chao Phraya Riverside', 'Riverside', 13.7230, 100.5130]] },
  { code: 'SIN', name: 'Singapore', nameAr: 'سنغافورة', country: 'Singapore', lat: 1.3521, lng: 103.8198, tzOffsetMin: 480, costIndex: 1.15, peakMonths: [6, 7, 12],
    landmarks: [['marina-bay-sands', 'Marina Bay Sands', 'Marina Bay', 1.2834, 103.8607], ['orchard-road', 'Orchard Road', 'Orchard', 1.3048, 103.8318],
      ['sentosa', 'Sentosa Island', 'Sentosa', 1.2494, 103.8303], ['changi-airport', 'Changi Airport', 'Changi', 1.3644, 103.9915]] },
  { code: 'NYC', name: 'New York', nameAr: 'نيويورك', country: 'United States', lat: 40.7128, lng: -74.0060, tzOffsetMin: -300, costIndex: 1.4, peakMonths: [6, 7, 9, 10, 12],
    landmarks: [['times-square', 'Times Square', 'Midtown', 40.7580, -73.9855], ['central-park', 'Central Park', 'Upper East Side', 40.7812, -73.9665],
      ['empire-state', 'Empire State Building', 'Murray Hill', 40.7484, -73.9857], ['wall-street', 'Wall Street', 'Financial District', 40.7060, -74.0088]] },
  { code: 'BOM', name: 'Mumbai', nameAr: 'مومباي', country: 'India', lat: 19.0760, lng: 72.8777, tzOffsetMin: 330, costIndex: 0.6, peakMonths: [11, 12, 1, 2],
    landmarks: [['gateway-of-india', 'Gateway of India', 'Colaba', 18.9220, 72.8347], ['marine-drive', 'Marine Drive', 'Churchgate', 18.9440, 72.8235],
      ['bandra', 'Bandra-Worli Sea Link', 'Bandra', 19.0544, 72.8402], ['juhu-beach', 'Juhu Beach', 'Juhu', 19.0988, 72.8267]] },
];
export const CITY_BY_CODE = Object.fromEntries(CITIES.map((c) => [c.code, c]));

const AMENITIES_BY_STARS = {
  2: ['Free Wi-Fi', '24-hour front desk', 'Air conditioning'],
  3: ['Free Wi-Fi', '24-hour front desk', 'Air conditioning', 'Restaurant', 'Fitness centre'],
  4: ['Free Wi-Fi', '24-hour front desk', 'Air conditioning', 'Restaurant', 'Fitness centre', 'Outdoor pool', 'Room service', 'Airport shuttle'],
  5: ['Free Wi-Fi', '24-hour concierge', 'Air conditioning', '3 restaurants', 'Spa', 'Infinity pool', 'Room service', 'Valet parking', 'Kids club', 'Butler service'],
};

/** Small deterministic PRNG (mulberry32) so the catalogue is identical on every machine. */
export function rng(seedStr) {
  let h = 1779033703 ^ seedStr.length;
  for (let i = 0; i < seedStr.length; i++) { h = Math.imul(h ^ seedStr.charCodeAt(i), 3432918353); h = (h << 13) | (h >>> 19); }
  let a = h >>> 0;
  return () => {
    a |= 0; a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const pick = (r, lo, hi) => lo + Math.floor(r() * (hi - lo + 1));

/** Build photo descriptors (front end renders them as gradient placeholders; no network needed). */
export function photosFor(name, area, stars, seedHue) {
  const kinds = [['exterior', `${name} exterior at dusk`], ['lobby', `${name} lobby`], ['room', 'Guest room with city view'],
    stars >= 4 ? ['pool', `${stars >= 5 ? 'Infinity' : 'Rooftop'} pool`] : ['breakfast', 'Breakfast area'], ['view', `View over ${area}`]];
  return kinds.map(([kind, alt], i) => ({ kind, alt, hue: (seedHue + i * 37) % 360 }));
}

/**
 * Generate the catalogue: 5 hotels per city (one near each of the first four landmarks + a second near the first).
 * @returns {{hotels:object[], roomTypes:object[], landmarks:object[]}}
 */
export function buildCatalogue() {
  const hotels = [];
  const roomTypes = [];
  const landmarks = [];
  CITIES.forEach((city, ci) => {
    for (const [id, name, area, lat, lng] of city.landmarks) landmarks.push({ id, name, area, city: city.code, lat, lng });
    const slots = [0, 1, 2, 3, 0];
    slots.forEach((lmIdx, k) => {
      const chain = CHAINS[(ci + k) % CHAINS.length];
      const [, lmName, area, lat, lng] = city.landmarks[lmIdx];
      const id = `htl-${city.code.toLowerCase()}-${k + 1}`;
      const r = rng(id);
      const stars = pick(r, chain.stars[0], chain.stars[1]);
      const name = k === 4 ? `${chain.brand} ${area} Residences ${city.name}` : `${chain.brand} ${area} ${city.name}`;
      // within ~0.3–1.6 km of the landmark
      const dist = 0.003 + r() * 0.012;
      const ang = r() * Math.PI * 2;
      const hLat = +(lat + Math.sin(ang) * dist).toFixed(5);
      const hLng = +(lng + (Math.cos(ang) * dist) / Math.max(0.2, Math.cos((lat * Math.PI) / 180))).toFixed(5);
      const rating = +(chain.rating[0] + r() * (chain.rating[1] - chain.rating[0])).toFixed(1);
      const base = Math.round((STAR_BASE_AED[stars] * city.costIndex * (0.9 + r() * 0.25)) / 5) * 5; // whole AED, multiple of 5
      hotels.push({
        id, supplier: chain.supplier, chain: chain.label, name, city: city.code, area, nearLandmark: lmName,
        address: `${pick(r, 1, 220)} ${area} Boulevard, ${city.name}, ${city.country}`,
        lat: hLat, lng: hLng, stars, guestRating: rating, reviewCount: pick(r, 120, 4800), tzOffsetMin: city.tzOffsetMin,
        freeCancelDays: chain.freeCancelDays,
        description: `${stars}-star ${chain.label} hotel in ${area}, a short walk from ${lmName}.`,
        amenities: AMENITIES_BY_STARS[stars], photos: photosFor(name, area, stars, Math.floor(r() * 360)),
        boards: stars >= 4 ? ['RO', 'BB', 'HB', 'AI'] : stars === 3 ? ['RO', 'BB', 'HB'] : ['RO', 'BB'],
      });
      for (const tpl of Object.values(ROOM_TEMPLATES)) {
        if (stars < tpl.minStars) continue;
        if (tpl.code === 'family' && stars === 5 && r() < 0.5) continue;
        roomTypes.push({
          id: `${id}-${tpl.code}`, hotelId: id, code: tpl.code, name: tpl.name, maxOccupancy: tpl.maxOccupancy, bed: tpl.bed,
          sizeSqm: tpl.sizeSqm + (stars - 3) * 4, baseRateMinor: Math.round(base * tpl.mult) * 100, capacity: pick(r, tpl.cap[0], tpl.cap[1]),
        });
      }
    });
  });
  return { hotels, roomTypes, landmarks };
}
