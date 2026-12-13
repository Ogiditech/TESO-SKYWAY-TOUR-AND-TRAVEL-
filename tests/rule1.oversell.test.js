// OWNED BY AGENT 10 (QA) — HARD RULE 1: never sell the same seat / room-night / car / cabin twice, never more than stock,
// even when 1,000 people buy at the same second. Real modules, real HTTP basket + checkout, real payments provider.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { bootApp, makeUser, client, directToken, travellers, recordMetric, REAL, DAY, pool } from './helpers/app.js';

const STOCK = { flights: 50, hotels: 20, cars: 10, cruises: 5 };

/**
 * Build the scenario: last 50 seats, 20 rooms, 10 cars, 5 cabins, and `buyers` users split over products.
 * Returns a list of buyer descriptors with their basket params.
 */
async function scenario(A, buyers, split = { flights: 0.4, hotels: 0.25, cars: 0.2, cruises: 0.15 }) {
  const { ctx, plugins } = A;
  const flightId = plugins.flights.testkit.createScenarioFlight(ctx, { seats: STOCK.flights });
  const hotel = plugins.hotels.testkit.createScenarioHotel(ctx, { rooms: STOCK.hotels, city: 'LON' });
  const branch = plugins.cars.testkit.createScenarioBranch(ctx, { cars: STOCK.cars, group: 'economy' });
  const sailing = plugins.cruises.testkit.createScenarioSailing(ctx, { cabins: STOCK.cruises });
  const base = ctx.now() + 10 * DAY;
  const list = [];
  const counts = Object.fromEntries(Object.entries(split).map(([k, f]) => [k, Math.round(buyers * f)]));
  counts.flights += buyers - Object.values(counts).reduce((a, b) => a + b, 0);
  for (const [product, n] of Object.entries(counts)) {
    for (let k = 0; k < n; k++) {
      let params, pax = 1;
      if (product === 'flights') params = { flightIds: [flightId], fare: 'Standard', passengers: 1 };
      if (product === 'hotels') params = hotel.params({ checkIn: new Date(Date.parse(hotel.firstNight) + (7 + (k % 3)) * DAY).toISOString().slice(0, 10), nights: 2 + (k % 3) });
      if (product === 'cars') {
        const pick = base + (k % 4) * DAY;
        params = { branchId: branch.branchId, group: 'economy', pickUpAt: new Date(pick).toISOString(), dropOffAt: new Date(pick + (2 + (k % 3)) * DAY).toISOString(), driverAge: 35 };
      }
      if (product === 'cruises') { params = plugins.cruises.testkit.holdParams(sailing.sailingId, sailing.cabinIds[k % STOCK.cruises], 2); pax = 2; }
      list.push({ product, params, pax });
    }
  }
  // users + sessions + card tokens (prepared before the sale starts)
  await pool(list, 50, async (b) => {
    b.u = await makeUser(ctx, 'traveller', 'r1');
    b.token = await directToken(ctx, b.u.id);
  });
  return { flightId, hotel, branch, sailing, list };
}

/** One buyer: create basket → add item → checkout. Returns outcome. */
async function buy(base, b, i) {
  const call = client(base, { token: b.u.token });
  try {
    const bk = await call('POST', '/api/baskets', { body: { currency: 'AED' } });
    if (bk.status !== 201) return { ...b, stage: 'basket', status: bk.status };
    const add = await call('POST', `/api/baskets/${bk.body.id}/items`, { body: { product: b.product, params: b.params, clientRequestId: `r1-${i}` } });
    if (add.status !== 201) return { ...b, stage: 'hold', status: add.status, code: add.body?.error?.code };
    const co = await call('POST', `/api/baskets/${bk.body.id}/checkout`, {
      headers: { 'Idempotency-Key': `r1-checkout-${i}-${b.u.id}` },
      body: { paymentToken: b.token, travellers: travellers(b.pax, { licence: b.product === 'cars' ? 'QADL0001' : null }), onPartialFailure: 'release_all' },
    });
    return { ...b, stage: 'checkout', status: co.status, checkout: co.body, basketId: bk.body.id };
  } catch (e) {
    return { ...b, stage: 'network', error: `${e.message}:${e.cause?.code || e.cause?.message || ''}` };
  }
}

/** Every inventory proof for one scenario. Returns the measured numbers. */
function proveNoOversell(A, sc, results) {
  const { ctx, plugins, pay } = A;
  const db = ctx.db;
  const out = {};
  // ---- flights
  const f = plugins.flights.testkit.soldCounts(ctx, sc.flightId);
  assert.equal(f.duplicates, 0, 'no flight seat held/sold twice');
  assert.equal(f.oversold, false, 'flight not oversold');
  assert.ok(f.sold <= STOCK.flights, `flight sold ${f.sold} <= ${STOCK.flights}`);
  const seatDup = db.get(`SELECT COUNT(*) n FROM (SELECT seat FROM flt_seat_holds WHERE flight_id = ? AND status = 'sold' GROUP BY seat HAVING COUNT(*) > 1)`, sc.flightId).n;
  assert.equal(seatDup, 0, 'SQL: no seat sold twice');
  out.flights = { stock: STOCK.flights, sold: f.sold, heldLeft: f.held, duplicates: f.duplicates + seatDup };
  // ---- hotels (every night)
  const nights = plugins.hotels.testkit.soldCounts(ctx, sc.hotel.roomTypeId).filter((n) => n.sold || n.held || n.bookedRooms);
  for (const n of nights) {
    assert.equal(n.oversold, 0, `hotel night ${n.night} oversold`);
    assert.ok(n.sold <= STOCK.hotels && n.bookedRooms <= STOCK.hotels, `night ${n.night} sold ${n.sold}`);
    assert.ok(n.consistent, `night ${n.night} inventory counters match the holds ledger`);
  }
  out.hotels = { stock: STOCK.hotels, maxSoldPerNight: Math.max(0, ...nights.map((n) => n.sold)), nightsChecked: nights.length, oversoldNights: nights.filter((n) => n.oversold).length };
  // ---- cars (every day)
  const days = plugins.cars.testkit.soldCounts(ctx, sc.branch.branchId, 'economy').filter((d) => d.sold || d.held || d.activeBookings);
  for (const d of days) {
    assert.equal(d.oversold, false, `car day ${d.day} oversold`);
    assert.ok(d.sold <= STOCK.cars, `car day ${d.day} sold ${d.sold}`);
  }
  out.cars = { stock: STOCK.cars, maxSoldPerDay: Math.max(0, ...days.map((d) => d.sold)), daysChecked: days.length, oversoldDays: days.filter((d) => d.oversold).length };
  // ---- cruises
  const c = plugins.cruises.testkit.soldCounts(ctx, sc.sailing.sailingId);
  assert.equal(c.duplicates, 0, 'no cabin sold twice');
  assert.ok(c.sold <= STOCK.cruises, `cruise sold ${c.sold}`);
  const cabDup = db.get(`SELECT COUNT(*) n FROM (SELECT cabin_id FROM crz_cabin_holds WHERE sailing_id = ? AND status = 'sold' GROUP BY cabin_id HAVING COUNT(*) > 1)`, sc.sailing.sailingId).n;
  assert.equal(cabDup, 0, 'SQL: no cabin sold twice');
  out.cruises = { stock: STOCK.cruises, sold: c.sold, duplicates: c.duplicates + cabDup };

  // ---- core: trips vs. checkouts vs. money
  const completed = results.filter((r) => r.checkout?.status === 'completed');
  const failedCo = results.filter((r) => r.stage === 'checkout' && r.checkout?.status === 'failed');
  const tiDup = db.get(`SELECT COUNT(*) n FROM (SELECT basket_item_id FROM trip_items WHERE basket_item_id IS NOT NULL GROUP BY basket_item_id HAVING COUNT(*) > 1)`).n;
  assert.equal(tiDup, 0, 'no basket item became two trip items');
  const refDup = db.get(`SELECT COUNT(*) n FROM (SELECT product, supplier_ref FROM trip_items WHERE supplier_ref IS NOT NULL GROUP BY product, supplier_ref HAVING COUNT(*) > 1)`).n;
  assert.equal(refDup, 0, 'no supplier booking reference issued twice');
  for (const r of completed) assert.equal(pay.chargesForCheckout(r.checkout.id), 1, `completed checkout ${r.checkout.id} charged exactly once`);
  for (const r of failedCo) assert.equal(pay.chargesForCheckout(r.checkout.id), 0, `failed checkout ${r.checkout.id} charged nothing`);
  const soldByProduct = { flights: f.sold, hotels: null, cars: null, cruises: c.sold };
  const completedBy = (p) => completed.filter((r) => r.product === p).length;
  assert.equal(completedBy('flights'), soldByProduct.flights, 'each sold seat belongs to one completed checkout');
  assert.equal(completedBy('cruises'), soldByProduct.cruises, 'each sold cabin belongs to one completed checkout');
  const chargeDup = db.get(`SELECT COUNT(*) n FROM (SELECT checkout_id FROM pay_gw_txns WHERE type = 'capture' AND status = 'succeeded' AND checkout_id IS NOT NULL GROUP BY checkout_id HAVING COUNT(*) > 1)`).n;
  assert.equal(chargeDup, 0, 'no checkout captured twice');
  out.checkouts = { completed: completed.length, failed: failedCo.length, holdsRefused: results.filter((r) => r.stage === 'hold').length,
    otherErrors: results.filter((r) => r.stage === 'basket' || r.stage === 'network').length, doubleCharges: chargeDup };
  out.completedByProduct = { flights: completedBy('flights'), hotels: completedBy('hotels'), cars: completedBy('cars'), cruises: completedBy('cruises') };
  return out;
}

// ======================================================================================================== quiet suppliers
let A;
before(async () => { A = await bootApp({ prefix: 'skyway-r1-' }); });
after(async () => { await A?.close(); });

test('holiday sale: 1,000 concurrent buyers vs last 50 seats, 20 rooms, 10 cars, 5 cabins → nothing sold twice, nothing oversold', { timeout: 120_000 }, async () => {
  const sc = await scenario(A, 1000);
  assert.equal(sc.list.length, 1000);
  const t0 = Date.now();
  // Fire all 1,000 at once (same second).
  const results = await Promise.all(sc.list.map((b, i) => buy(A.base, b, i)));
  const elapsedMs = Date.now() - t0;
  if (process.env.QA_DEBUG) { const agg = {}; for (const r of results) { const k = `${r.product} ${r.stage} ${r.status} ${r.code || ""} ${r.checkout?.status || ""} ${r.checkout?.error || r.checkout?.error?.code || ""} ${JSON.stringify(r.checkout?.items?.map(i=>i.error) || r.error || "")}`; agg[k] = (agg[k] || 0) + 1; } console.log(agg); }
  const m = proveNoOversell(A, sc, results);
  // Quiet suppliers: the sale must sell out exactly (no stock stranded, no over-sale).
  assert.equal(m.flights.sold, STOCK.flights, 'all 50 seats sold');
  assert.equal(m.cruises.sold, STOCK.cruises, 'all 5 cabins sold');
  assert.equal(m.hotels.maxSoldPerNight, STOCK.hotels, 'the busiest night sold out at exactly 20 rooms');
  assert.equal(m.cars.maxSoldPerDay, STOCK.cars, 'the busiest day sold out at exactly 10 cars');
  assert.equal(m.checkouts.otherErrors, 0, 'no buyer got a server/network error');
  const unexpectedHold = results.filter((r) => r.stage === 'hold' && r.code !== 'SOLD_OUT');
  assert.equal(unexpectedHold.length, 0, `losing buyers get SOLD_OUT (got ${[...new Set(unexpectedHold.map((r) => `${r.status}:${r.code}`))].join(',')})`);
  recordMetric('rule1', 'holiday-sale-1000', { buyers: 1000, elapsedMs, ...m, supplier: 'delay 0 / failure 0' });
});

test('double-tapped "add to basket" holds one unit only (clientRequestId)', async () => {
  const { ctx, plugins, base } = A;
  const fid = plugins.flights.testkit.createScenarioFlight(ctx, { seats: 3 });
  const u = await makeUser(ctx);
  const call = client(base, { token: u.token });
  const b = (await call('POST', '/api/baskets', { body: {} })).body.id;
  const res = await Promise.all(Array.from({ length: 10 }, () => call('POST', `/api/baskets/${b}/items`, { body: { product: 'flights', params: { flightIds: [fid], passengers: 1 }, clientRequestId: 'tap-1' } })));
  assert.ok(res.every((r) => r.status === 201), 'all taps answered');
  assert.equal(new Set(res.map((r) => r.body.item.id)).size, 1, 'same basket item for every tap');
  assert.equal(plugins.flights.testkit.soldCounts(ctx, fid).held, 1, 'exactly one seat held');
});

test('expired holds are not counted as stock (a cabin held past 15 min can be sold to the next traveller)', async () => {
  const { ctx, plugins, base } = A;
  const s = plugins.cruises.testkit.createScenarioSailing(ctx, { cabins: 1 });
  const u1 = await makeUser(ctx); const u2 = await makeUser(ctx);
  const c1 = client(base, { token: u1.token }); const c2 = client(base, { token: u2.token });
  const b1 = (await c1('POST', '/api/baskets', { body: {} })).body.id;
  const p = plugins.cruises.testkit.holdParams(s.sailingId, s.cabinIds[0], 2);
  assert.equal((await c1('POST', `/api/baskets/${b1}/items`, { body: { product: 'cruises', params: p } })).status, 201);
  const b2 = (await c2('POST', '/api/baskets', { body: {} })).body.id;
  const r2 = await c2('POST', `/api/baskets/${b2}/items`, { body: { product: 'cruises', params: p } });
  assert.equal(r2.status, 409, 'cabin held by someone else is not sellable');
  // Move the clock past the 15-minute hold: availability must ignore the expired hold.
  const realNow = ctx.now;
  ctx.now = () => realNow() + 16 * 60_000;
  try {
    const r3 = await c2('POST', `/api/baskets/${b2}/items`, { body: { product: 'cruises', params: p } });
    assert.equal(r3.status, 201, 'expired hold no longer blocks the cabin');
    const sc = plugins.cruises.testkit.soldCounts(ctx, s.sailingId);
    assert.equal(sc.duplicates, 0);
    assert.equal(sc.held, 1);
  } finally { ctx.now = realNow; }
});

// ======================================================================================================== real suppliers
test('holiday sale with REAL supplier behaviour (0–3 s delay, 5% failures), 300 buyers → still no oversell, failures charge nothing', { timeout: 150_000 }, async () => {
  const B = await bootApp({ supplier: REAL, prefix: 'skyway-r1real-' });
  try {
    const sc = await scenario(B, 300);
    const t0 = Date.now();
    const results = await Promise.all(sc.list.map((b, i) => buy(B.base, b, i)));
    const elapsedMs = Date.now() - t0;
    const m = proveNoOversell(B, sc, results);
    assert.equal(m.checkouts.otherErrors, 0, `no 5xx/network errors (got ${results.filter((r) => r.stage === 'network' || r.stage === 'basket').map((r) => r.status || r.error).join(',')})`);
    // With 5% failures something usually sells; every completed checkout is backed by a sale (asserted above).
    assert.ok(m.checkouts.completed > 0, 'some checkouts completed under real supplier behaviour');
    recordMetric('rule1', 'holiday-sale-real-300', { buyers: 300, elapsedMs, ...m, supplier: 'delay 0-3000 ms / failure 5%' });
  } finally { await B.close(); }
});
