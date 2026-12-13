// OWNED BY AGENT 10 (QA) — scenario builders shared by the load-test server and demos (run inside the server process).
import { newId } from '../../src/core/ids.js';
import * as SecService from '../../src/security/service.js';

export const DAY = 86_400_000;
export const STOCK = { flights: 50, hotels: 20, cars: 10, cruises: 5 };
const DUMMY_HASH = 'scrypt$qa$not-a-real-password-hash';

/** Create a user with a real session (sec_users + sec_sessions). */
export async function makeUser(ctx, role = 'traveller', tag = 'lt') {
  const id = `usr_${tag}_${role}_${newId('u').slice(2)}`;
  await SecService.createUser(ctx, { id, email: `${id}@qa.tesoskyway.test`, name: `Load ${role}`, role, passwordHash: DUMMY_HASH, totpEnabled: true, createdBy: 'qa-loadtest' });
  return { id, role, token: ctx.security.issueSessionFor(ctx, id).token };
}

/** Holiday-sale stock: the last 50 seats, 20 rooms (multi-night), 10 cars (overlapping days), 5 cabins + buyer list. */
export async function holidaySale(ctx, buyers = 1000, split = { flights: 0.4, hotels: 0.25, cars: 0.2, cruises: 0.15 }) {
  const p = ctx.products;
  const flightId = p.get('flights').testkit.createScenarioFlight(ctx, { seats: STOCK.flights });
  const hotel = p.get('hotels').testkit.createScenarioHotel(ctx, { rooms: STOCK.hotels, city: 'LON' });
  const branch = p.get('cars').testkit.createScenarioBranch(ctx, { cars: STOCK.cars, group: 'economy' });
  const sailing = p.get('cruises').testkit.createScenarioSailing(ctx, { cabins: STOCK.cruises });
  const base = ctx.now() + 10 * DAY;
  const counts = Object.fromEntries(Object.entries(split).map(([k, f]) => [k, Math.round(buyers * f)]));
  counts.flights += buyers - Object.values(counts).reduce((a, b) => a + b, 0);
  const list = [];
  for (const [product, n] of Object.entries(counts)) {
    for (let k = 0; k < n; k++) {
      let params, pax = 1;
      if (product === 'flights') params = { flightIds: [flightId], fare: 'Standard', passengers: 1 };
      if (product === 'hotels') params = hotel.params({ checkIn: new Date(Date.parse(hotel.firstNight) + (7 + (k % 3)) * DAY).toISOString().slice(0, 10), nights: 2 + (k % 3) });
      if (product === 'cars') {
        const pick = base + (k % 4) * DAY;
        params = { branchId: branch.branchId, group: 'economy', pickUpAt: new Date(pick).toISOString(), dropOffAt: new Date(pick + (2 + (k % 3)) * DAY).toISOString(), driverAge: 35 };
      }
      if (product === 'cruises') { params = { sailingId: sailing.sailingId, cabinId: sailing.cabinIds[k % STOCK.cruises], guests: 2 }; pax = 2; }
      list.push({ product, params, pax });
    }
  }
  // users + sessions + card tokens, 50 at a time (the test gateway has 40–200 ms latency per call)
  for (let i = 0; i < list.length; i += 50) {
    await Promise.all(list.slice(i, i + 50).map(async (b) => {
      const u = await makeUser(ctx, 'traveller', 'sale');
      b.userId = u.id; b.session = u.token;
      b.card = (await ctx.payments.tokenize({ cardNumber: '4242424242424242', expMonth: 12, expYear: new Date().getUTCFullYear() + 3, cvc: '123', holder: 'Sale Buyer', userId: u.id })).token;
    }));
  }
  return { flightId, hotel: { hotelId: hotel.hotelId, roomTypeId: hotel.roomTypeId }, branchId: branch.branchId, sailingId: sailing.sailingId, buyers: list };
}

/** Inventory + money proof after the sale (hard rules 1 and 2). */
export function saleProof(ctx, sc) {
  const p = ctx.products;
  const db = ctx.db;
  const f = p.get('flights').testkit.soldCounts(ctx, sc.flightId);
  const nights = p.get('hotels').testkit.soldCounts(ctx, sc.hotel.roomTypeId);
  const days = p.get('cars').testkit.soldCounts(ctx, sc.branchId, 'economy');
  const c = p.get('cruises').testkit.soldCounts(ctx, sc.sailingId);
  const seatDup = db.get(`SELECT COUNT(*) n FROM (SELECT seat FROM flt_seat_holds WHERE flight_id = ? AND status = 'sold' GROUP BY seat HAVING COUNT(*) > 1)`, sc.flightId).n;
  const cabinDup = db.get(`SELECT COUNT(*) n FROM (SELECT cabin_id FROM crz_cabin_holds WHERE sailing_id = ? AND status = 'sold' GROUP BY cabin_id HAVING COUNT(*) > 1)`, sc.sailingId).n;
  const doubleCharges = db.get(`SELECT COUNT(*) n FROM (SELECT checkout_id FROM pay_gw_txns WHERE type = 'capture' AND status = 'succeeded' AND checkout_id IS NOT NULL GROUP BY checkout_id HAVING COUNT(*) > 1)`).n;
  const chargedWithoutBooking = db.get(`SELECT COUNT(*) n FROM checkouts c WHERE c.status = 'failed' AND EXISTS (SELECT 1 FROM pay_gw_txns t WHERE t.checkout_id = c.id AND t.type = 'capture' AND t.status = 'succeeded')
                                         AND NOT EXISTS (SELECT 1 FROM pay_gw_txns r JOIN pay_gw_txns cap ON cap.id = r.parent_id WHERE cap.checkout_id = c.id AND r.type = 'refund' AND r.status = 'succeeded')`).n;
  const completedNoCharge = db.get(`SELECT COUNT(*) n FROM checkouts c WHERE c.status = 'completed' AND c.amount_minor > 0 AND NOT EXISTS (SELECT 1 FROM pay_gw_txns t WHERE t.checkout_id = c.id AND t.type = 'capture' AND t.status = 'succeeded')`).n;
  const oversold = {
    flights: f.oversold ? 1 : 0, flightDuplicates: f.duplicates + seatDup,
    hotelNights: nights.filter((n) => n.oversold).length,
    carDays: days.filter((d) => d.oversold).length,
    cruises: c.sold > c.capacity ? 1 : 0, cabinDuplicates: c.duplicates + cabinDup,
  };
  return {
    stock: STOCK,
    sold: { flights: f.sold, hotelsMaxPerNight: Math.max(0, ...nights.map((n) => n.sold)), carsMaxPerDay: Math.max(0, ...days.map((d) => d.sold)), cruises: c.sold },
    oversold, oversoldTotal: Object.values(oversold).reduce((a, b) => a + b, 0),
    doubleCharges, chargedWithoutBooking, completedNoCharge,
    checkouts: Object.fromEntries(db.all('SELECT status, COUNT(*) n FROM checkouts GROUP BY status').map((r) => [r.status, r.n])),
  };
}

function quietRoute(ctx) {
  const dests = ctx.db.all(`SELECT code FROM flt_airports WHERE code <> 'DXB' ORDER BY code`).map((r) => r.code);
  for (let d = 7; d < 60; d += 3) {
    const dep = ctx.now() + d * DAY + 3 * 3_600_000;
    for (const to of dests) {
      const n = ctx.db.get(`SELECT COUNT(*) n FROM flt_flights WHERE origin = 'DXB' AND dest = ? AND depart_at BETWEEN ? AND ?`, to, dep - 26 * 3_600_000, dep + 49 * 3_600_000).n;
      if (n === 0 && !usedQuiet.has(to)) { usedQuiet.add(to); return { to, dep }; }
    }
  }
  // Worldwide network: every airport has a daily Dubai service, so quieten one window in this isolated scenario
  // server's database (regular flights → cancelled) to keep the rebooking target deterministic.
  const dep = ctx.now() + 7 * DAY + 3 * 3_600_000;
  const to = dests.find((c) => !usedQuiet.has(c));
  if (!to) throw new Error('no quiet route');
  usedQuiet.add(to);
  ctx.db.run(`UPDATE flt_flights SET status = 'cancelled' WHERE origin = 'DXB' AND dest = ? AND depart_at BETWEEN ? AND ?`, to, dep - 26 * 3_600_000, dep + 49 * 3_600_000);
  return { to, dep };
}
const usedQuiet = new Set();

async function bookIntoTrip(ctx, product, tripId, userId, params, travellers) {
  const plugin = ctx.products.get(product);
  const hold = await plugin.holdItem(ctx, { basketId: null, userId, params, expiresAt: ctx.now() + 15 * 60_000 });
  const item = { id: newId('bit'), product, holdRef: hold.holdRef, supplier: hold.supplier, params, meta: hold.meta || {}, summary: hold.summary || {},
    title: hold.title, startAt: hold.startAt, endAt: hold.endAt, priceMinor: hold.priceMinor, feeMinor: 0, vatMinor: 0 };
  const conf = await plugin.confirmItem(ctx, { item, travellers, checkoutId: null });
  item.supplierRef = conf.supplierRef;
  return ctx.trips.addItemFromBasket(tripId, item, { chargeId: null, paidAedMinor: hold.priceMinor, documents: conf.documents, data: conf.data });
}

/**
 * A full flight (default 180 passengers in families) where every booking's trip also has a linked hotel and car,
 * plus an empty next-day flight on the same route for rebooking.
 */
export async function fullFlight(ctx, { passengers = 180, pattern = [4, 2, 1, 3, 5, 2] } = {}) {
  const p = ctx.products;
  const { to, dep } = quietRoute(ctx);
  const flightId = p.get('flights').testkit.createScenarioFlight(ctx, { seats: passengers, from: 'DXB', to, departAt: dep, airline: 'FA' });
  const nextFlightId = p.get('flights').testkit.createScenarioFlight(ctx, { seats: Math.max(200, passengers + 20), from: 'DXB', to, departAt: dep + DAY, airline: 'FA' });
  const sizes = [];
  for (let left = passengers, k = 0; left > 0; k++) { const n = Math.min(pattern[k % pattern.length], left); sizes.push(n); left -= n; }
  const users = [];
  for (let i = 0; i < sizes.length; i++) users.push(await makeUser(ctx, 'traveller', 'ff'));
  const bookings = await p.get('flights').testkit.fillFlight(ctx, flightId, sizes.length, { passengers: sizes, userId: (i) => users[i].id, createTrips: true });
  const hotel = p.get('hotels').testkit.createScenarioHotel(ctx, { rooms: sizes.length + 5, city: 'LON', maxOccupancy: 4 });
  const branch = p.get('cars').testkit.createScenarioBranch(ctx, { cars: sizes.length + 5, group: 'van' });
  const arrive = ctx.db.get('SELECT arrive_at FROM flt_flights WHERE id = ?', flightId).arrive_at;
  const checkIn = new Date(arrive).toISOString().slice(0, 10);
  const linked = [];
  for (const [i, b] of bookings.entries()) {
    const tv = Array.from({ length: b.passengers }, (_, k) => ({ firstName: `Pax${k + 1}`, lastName: `Family${i + 1}` }));
    const hotelItem = await bookIntoTrip(ctx, 'hotels', b.tripId, b.userId, hotel.params({ checkIn, nights: 4, guests: Math.min(4, b.passengers) }), tv);
    const carItem = await bookIntoTrip(ctx, 'cars', b.tripId, b.userId,
      { branchId: branch.branchId, group: 'van', pickUpAt: new Date(arrive + 45 * 60_000).toISOString(), dropOffAt: new Date(arrive + 45 * 60_000 + 4 * DAY).toISOString(), driverAge: 40 }, tv);
    ctx.trips.link(b.tripItemId, hotelItem);
    ctx.trips.link(b.tripItemId, carItem);
    const snap = (id) => ctx.db.get('SELECT start_at FROM trip_items WHERE id = ?', id).start_at;
    linked.push({ tripItemId: b.tripItemId, hotelItem, carItem, userId: b.userId, passengers: b.passengers, before: { flight: snap(b.tripItemId), hotel: snap(hotelItem), car: snap(carItem) } });
  }
  return { flightId, nextFlightId, to, passengers, bookings: linked.length, linked };
}

/** After the disruption: which linked hotels/cars followed their rebooked flight. */
export function verifyShift(ctx, ff) {
  let shifted = 0, expected = 0, mismatched = 0, travellersAlerted = 0;
  for (const l of ff.linked) {
    const now = (id) => ctx.db.get('SELECT start_at, status FROM trip_items WHERE id = ?', id);
    const fl = now(l.tripItemId), h = now(l.hotelItem), c = now(l.carItem);
    const delta = fl.start_at - l.before.flight;
    if (fl.status === 'rebooked' && delta) {
      expected++;
      const okH = h.start_at - l.before.hotel === Math.round(delta / DAY) * DAY;
      const okC = c.start_at - l.before.car === delta;
      if (okH && okC) shifted++; else mismatched++;
    }
    if (ctx.db.get(`SELECT 1 FROM notifications WHERE user_id = ? AND kind LIKE 'disruption.%'`, l.userId)) travellersAlerted++;
  }
  return { linkedExpected: expected, linkedShifted: shifted, linkedMismatched: mismatched, travellersAlerted, travellers: ff.linked.length };
}
