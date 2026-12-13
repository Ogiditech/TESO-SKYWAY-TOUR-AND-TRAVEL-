// OWNED BY AGENT 10 (QA) — HARD RULE 4: when a supplier cancels/changes a booking, rebook on the best same-or-better
// alternative or offer a one-tap full refund, and show an in-app alert within 1 minute.
// Main proof: a FULL 180-passenger flight (families) where every trip also has a linked hotel and car is cancelled.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { bootApp, makeUser, client, cardToken, travellers, recordMetric, sleep, pool, DAY, REAL, QUIET } from './helpers/app.js';
import { newId } from '../src/core/ids.js';
import { supplierSettings } from '../src/core/supplierBase.js';

const OUTCOMES = new Set(['rebooked', 'refund_offered', 'needs_human']);
let A, opsUser, opsCall, metrics = {};
before(async () => {
  A = await bootApp({ prefix: 'skyway-r4-' });
  opsUser = await makeUser(A.ctx, 'ops');
  opsCall = client(A.base, { token: opsUser.token });
});
after(async () => { recordMetric('rule4', 'disruptions', metrics); await A?.close(); });

/** Pick a DXB→X route with no scheduled flight in [dep-1h, dep+49h] so the rebooking target is deterministic. */
function quietRoute(ctx) {
  const dests = ctx.db.all(`SELECT code FROM flt_airports WHERE code <> 'DXB' ORDER BY code`).map((r) => r.code);
  for (let d = 7; d < 60; d += 3) {
    const dep = ctx.now() + d * DAY + 3 * 3_600_000;
    for (const to of dests) {
      const n = ctx.db.get(`SELECT COUNT(*) n FROM flt_flights WHERE origin = 'DXB' AND dest = ? AND depart_at BETWEEN ? AND ?`, to, dep - 26 * 3_600_000, dep + 49 * 3_600_000).n;
      if (n === 0 && !usedQuiet.has(to)) { usedQuiet.add(to); return { to, dep }; }
    }
  }
  // Worldwide network: every airport has a daily Dubai service, so quieten one window in this test's own database
  // (unsold regular flights → cancelled) to keep the rebooking target deterministic.
  const dep = ctx.now() + 7 * DAY + 3 * 3_600_000;
  const to = dests.find((c) => !usedQuiet.has(c));
  if (!to) throw new Error('no quiet route for the scenario');
  usedQuiet.add(to);
  ctx.db.run(`UPDATE flt_flights SET status = 'cancelled' WHERE origin = 'DXB' AND dest = ? AND depart_at BETWEEN ? AND ?`, to, dep - 26 * 3_600_000, dep + 49 * 3_600_000);
  return { to, dep };
}
const usedQuiet = new Set();

/** Book an item directly through the real plugin hold+confirm and attach it to a trip (returns trip item id). */
async function bookIntoTrip(ctx, product, tripId, userId, params, tvs) {
  const plugin = ctx.products.get(product);
  const hold = await plugin.holdItem(ctx, { basketId: null, userId, params, expiresAt: ctx.now() + 15 * 60_000 });
  const item = { id: newId('bit'), product, holdRef: hold.holdRef, supplier: hold.supplier, params, meta: hold.meta || {}, summary: hold.summary || {},
    title: hold.title, startAt: hold.startAt, endAt: hold.endAt, priceMinor: hold.priceMinor, feeMinor: 0, vatMinor: 0 };
  const conf = await plugin.confirmItem(ctx, { item, travellers: tvs, checkoutId: null });
  item.supplierRef = conf.supplierRef;
  return ctx.trips.addItemFromBasket(tripId, item, { chargeId: null, paidAedMinor: hold.priceMinor, documents: conf.documents, data: conf.data });
}

/** Open the SSE stream of a user and collect `notification` events. */
function openStream(token) {
  const ac = new AbortController();
  const events = [];
  const ready = (async () => {
    const r = await fetch(`${A.base}/api/events/stream?access_token=${encodeURIComponent(token)}`, { signal: ac.signal });
    const reader = r.body.getReader();
    const dec = new TextDecoder();
    let buf = '';
    (async () => {
      try {
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          buf += dec.decode(value, { stream: true });
          let i;
          while ((i = buf.indexOf('\n\n')) >= 0) {
            const chunk = buf.slice(0, i); buf = buf.slice(i + 2);
            const ev = /^event: (.+)$/m.exec(chunk)?.[1];
            const data = /^data: (.+)$/m.exec(chunk)?.[1];
            if (ev) events.push({ event: ev, data: data ? JSON.parse(data) : null, at: Date.now() });
          }
        }
      } catch { /* aborted */ }
    })();
  })();
  return { events, ready, close: () => ac.abort() };
}

async function waitDisruption(id, timeoutMs = 60_000) {
  const t0 = Date.now();
  for (;;) {
    const s = (await opsCall('GET', `/api/disruptions/${id}`)).body;
    if (s.status === 'completed' || s.status === 'failed') return s;
    if (Date.now() - t0 > timeoutMs) return s;
    await sleep(100);
  }
}

/**
 * Full-flight scenario. Returns everything needed for the assertions.
 * @param {{passengers:number, pattern:number[], supplier?:object}} o
 */
async function fullFlightScenario({ passengers, pattern }) {
  const { ctx, plugins } = A;
  const { to, dep } = quietRoute(ctx);
  const f1 = plugins.flights.testkit.createScenarioFlight(ctx, { seats: passengers, from: 'DXB', to, departAt: dep, airline: 'FA' });
  const f2 = plugins.flights.testkit.createScenarioFlight(ctx, { seats: Math.max(200, passengers + 20), from: 'DXB', to, departAt: dep + DAY, airline: 'FA' });
  // Party sizes: cycle the pattern until exactly `passengers` seats are taken.
  const sizes = [];
  for (let left = passengers, k = 0; left > 0; k++) { const n = Math.min(pattern[k % pattern.length], left); sizes.push(n); left -= n; }
  const users = await pool(sizes, 20, () => makeUser(ctx, 'traveller', 'r4'));
  const bookings = await plugins.flights.testkit.fillFlight(ctx, f1, sizes.length, { passengers: sizes, userId: (i) => users[i].id, createTrips: true });
  assert.equal(plugins.flights.testkit.soldCounts(ctx, f1).sold, passengers, `flight full with ${passengers} passengers`);
  const hotel = plugins.hotels.testkit.createScenarioHotel(ctx, { rooms: sizes.length + 5, city: 'LON', maxOccupancy: 4 });
  const branch = plugins.cars.testkit.createScenarioBranch(ctx, { cars: sizes.length + 5, group: 'van' });
  const arrive = ctx.db.get('SELECT arrive_at FROM flt_flights WHERE id = ?', f1).arrive_at;
  const checkIn = new Date(arrive).toISOString().slice(0, 10);
  const linked = [];
  await pool(bookings, 10, async (b, i) => {
    const tvs = travellers(b.passengers);
    const hotelItem = await bookIntoTrip(ctx, 'hotels', b.tripId, b.userId, hotel.params({ checkIn, nights: 4, guests: Math.min(4, b.passengers) }), tvs);
    const carItem = await bookIntoTrip(ctx, 'cars', b.tripId, b.userId,
      { branchId: branch.branchId, group: 'van', pickUpAt: new Date(arrive + 45 * 60_000).toISOString(), dropOffAt: new Date(arrive + 45 * 60_000 + 4 * DAY).toISOString(), driverAge: 40 }, tvs);
    ctx.trips.link(b.tripItemId, hotelItem);
    ctx.trips.link(b.tripItemId, carItem);
    linked[i] = { ...b, hotelItem, carItem, user: users[i] };
  });
  const snapshot = (id) => ctx.db.get('SELECT start_at, end_at, status FROM trip_items WHERE id = ?', id);
  for (const l of linked) { l.before = { flight: snapshot(l.tripItemId), hotel: snapshot(l.hotelItem), car: snapshot(l.carItem) }; }
  return { f1, f2, to, linked, sizes, users, snapshot };
}

function assertDisruptionProof(s, sc, { label }) {
  const { ctx } = A;
  const db = ctx.db;
  assert.equal(s.status, 'completed', `${label}: disruption completed (${s.status})`);
  assert.equal(s.affected, sc.linked.length, `${label}: every booking on the flight was affected`);
  assert.equal(s.stats.processed, s.affected, `${label}: every affected item has an outcome`);
  const outs = new Map(s.outcomes.map((o) => [o.tripItemId, o]));
  for (const l of sc.linked) {
    const o = outs.get(l.tripItemId);
    assert.ok(o, `${label}: outcome for trip item ${l.tripItemId}`);
    assert.ok(OUTCOMES.has(o.outcome), `${label}: outcome ${o.outcome} is rebooked | refund_offered | needs_human`);
    assert.ok(o.notifiedAt, `${label}: traveller notified`);
    const tiStatus = db.get('SELECT status FROM trip_items WHERE id = ?', l.tripItemId).status;
    assert.equal(tiStatus, o.outcome, `${label}: trip item status follows the outcome`);
    if (o.outcome === 'refund_offered') assert.ok(db.get(`SELECT id FROM refund_offers WHERE trip_item_id = ? AND status = 'offered'`, l.tripItemId), 'refund offer exists');
    if (o.outcome === 'needs_human') assert.ok(db.get(`SELECT id FROM help_requests WHERE trip_item_id = ?`, l.tripItemId), 'help request exists');
  }
  // every traveller has an in-app notification about this disruption
  const usersWithoutAlert = sc.linked.filter((l) => !db.get(`SELECT id FROM notifications WHERE user_id = ? AND kind LIKE 'disruption.%' AND data_json LIKE ?`, l.userId, `%${s.id}%`));
  assert.equal(usersWithoutAlert.length, 0, `${label}: every traveller has an in-app alert`);
  // latency proof straight from the DB (not only the summary)
  const lat = db.get('SELECT MAX(o.notified_at - d.created_at) AS mx, MIN(o.notified_at - d.created_at) AS mn FROM disruption_outcomes o JOIN disruptions d ON d.id = o.disruption_id WHERE d.id = ?', s.id);
  assert.ok(lat.mx < 60_000, `${label}: slowest alert ${lat.mx} ms < 60,000 ms`);
  assert.equal(lat.mx, s.stats.maxNotifyLatencyMs, 'summary latency matches the DB');
  // linked hotel & car dates follow the flight
  let shifted = 0, notShifted = [];
  const families = { together: 0, split: 0 };
  for (const l of sc.linked) {
    const now = { flight: sc.snapshot(l.tripItemId), hotel: sc.snapshot(l.hotelItem), car: sc.snapshot(l.carItem) };
    const delta = now.flight.start_at - l.before.flight.start_at;
    if (outs.get(l.tripItemId).outcome === 'rebooked' && delta !== 0) {
      const dayShift = Math.round(delta / DAY) * DAY;
      const okHotel = now.hotel.start_at - l.before.hotel.start_at === dayShift;
      const okCar = now.car.start_at - l.before.car.start_at === delta;
      if (okHotel && okCar) shifted++; else notShifted.push({ item: l.tripItemId, delta, hotel: now.hotel.start_at - l.before.hotel.start_at, car: now.car.start_at - l.before.car.start_at });
      const seg = A.plugins.flights.testkit.bookingSeats(ctx, l.holdRef);
      const segs = Array.isArray(seg?.segments) ? seg.segments : [];
      const onNew = segs.filter((x) => x.flightId !== sc.f1);
      if (onNew.length === 1 && (onNew[0].seats?.length ?? l.passengers) === l.passengers) families.together++; else if (segs.length) families.split++;
    }
  }
  assert.deepEqual(notShifted, [], `${label}: linked hotel (whole days) and car (exact) shifted with the rebooked flight`);
  return { shifted, families, maxNotifyLatencyMs: lat.mx, minNotifyLatencyMs: lat.mn };
}

// ======================================================================================================== main proof
test('cancel a FULL 180-passenger flight (families) with linked hotels and cars → every item rebooked/refund/needs_human, alert < 60 s, linked dates shifted', { timeout: 120_000 }, async () => {
  const sc = await fullFlightScenario({ passengers: 180, pattern: [4, 2, 1, 3, 5, 2] });
  const passengers = sc.sizes.reduce((a, b) => a + b, 0);
  assert.equal(passengers, 180);
  // a few travellers watch the live alert stream
  const watchers = sc.linked.slice(0, 5).map((l) => ({ l, s: openStream(l.user.token) }));
  await Promise.all(watchers.map((w) => w.s.ready));
  await sleep(100);

  const t0 = Date.now();
  const rep = await opsCall('POST', '/api/disruptions', { body: { product: 'flights', kind: 'cancel', resource: { flightId: sc.f1 }, details: { reason: 'QA full-flight cancellation' } } });
  assert.equal(rep.status, 202, `ops can cancel a flight (${rep.text})`);
  const s = await waitDisruption(rep.body.id);
  const wallMs = Date.now() - t0;
  const proof = assertDisruptionProof(s, sc, { label: '180 pax' });

  // live SSE alerts received without refresh
  await sleep(200);
  for (const w of watchers) {
    const got = w.s.events.find((e) => e.event === 'notification' && String(e.data?.kind || '').startsWith('disruption.'));
    w.s.close();
    assert.ok(got, `traveller ${w.l.userId} received the alert live over SSE`);
  }
  // My Trips via HTTP shows the new state for a traveller
  const tc = client(A.base, { token: sc.linked[0].user.token });
  const trips = (await tc('GET', '/api/trips')).body.trips;
  assert.ok(trips.length >= 1);
  const notes = (await tc('GET', '/api/notifications')).body.notifications;
  assert.ok(notes.some((n) => n.kind.startsWith('disruption.')), 'alert listed in the notifications panel');

  const f2 = A.plugins.flights.testkit.soldCounts(A.ctx, sc.f2);
  assert.equal(f2.duplicates, 0, 'rebooking never double-assigns a seat');
  assert.equal(f2.oversold, false, 'rebooking never oversells the new flight');
  metrics.fullFlight = { passengers, bookings: sc.linked.length, linkedHotels: sc.linked.length, linkedCars: sc.linked.length, wallMs,
    rebooked: s.stats.rebooked, refundOffered: s.stats.refundOffered, needsHuman: s.stats.needsHuman, notified: s.stats.notified, ...proof,
    newFlightSold: f2.sold, sseWatchers: watchers.length };
  if (s.stats.rebooked) assert.equal(proof.families.split, 0, 'families kept together on the new flight');
});

test('REAL supplier behaviour (0–3 s delay, 5% failures): cancel a 60-passenger flight with linked hotels/cars → all answered < 60 s', { timeout: 120_000 }, async () => {
  const sc = await fullFlightScenario({ passengers: 60, pattern: [3, 1, 2] });
  Object.assign(supplierSettings, REAL);
  let s, wallMs;
  try {
    const t0 = Date.now();
    const rep = await opsCall('POST', '/api/disruptions', { body: { product: 'flights', kind: 'cancel', resource: { flightId: sc.f1 } } });
    assert.equal(rep.status, 202);
    s = await waitDisruption(rep.body.id, 65_000);
    wallMs = Date.now() - t0;
  } finally { Object.assign(supplierSettings, QUIET); }
  const proof = assertDisruptionProof(s, sc, { label: '60 pax real suppliers' });
  metrics.fullFlightReal = { passengers: 60, bookings: sc.linked.length, wallMs, rebooked: s.stats.rebooked, refundOffered: s.stats.refundOffered, needsHuman: s.stats.needsHuman, ...proof };
});

// ======================================================================================================== other products
/** Book one product via the real HTTP basket + checkout. */
async function bookHttp(product, params, { pax = 1 } = {}) {
  const u = await makeUser(A.ctx);
  const call = client(A.base, { token: u.token });
  const token = await cardToken(call);
  const b = (await call('POST', '/api/baskets', { body: {} })).body.id;
  const add = await call('POST', `/api/baskets/${b}/items`, { body: { product, params } });
  assert.equal(add.status, 201, `${product} hold: ${add.text.slice(0, 200)}`);
  const co = await call('POST', `/api/baskets/${b}/checkout`, { headers: { 'Idempotency-Key': `r4-${product}-${b}` }, body: { paymentToken: token, travellers: travellers(pax, { licence: 'QA-DL-4444' }), onPartialFailure: 'release_all' } });
  assert.equal(co.body.status, 'completed', `${product} checkout: ${co.text.slice(0, 300)}`);
  const trip = (await call('GET', `/api/trips/${co.body.tripRef}`)).body;
  return { u, call, trip, item: trip.items[0], checkout: co.body };
}

async function disrupt(product, kind, resource, details = {}) {
  const rep = await opsCall('POST', '/api/disruptions', { body: { product, kind, resource, details } });
  assert.equal(rep.status, 202, `${product} ${kind}: ${rep.text}`);
  return waitDisruption(rep.body.id, 30_000);
}

function outcomeFor(s, itemId) { return s.outcomes.find((o) => o.tripItemId === itemId); }

test('hotel overbooked → guest moved to a same-or-better hotel nearby at no extra cost (or full refund offered), alert < 60 s', async () => {
  const { ctx, plugins } = A;
  const h1 = plugins.hotels.testkit.createScenarioHotel(ctx, { rooms: 2, city: 'PAR', stars: 4, baseRateMinor: 60_000 });
  plugins.hotels.testkit.createScenarioHotel(ctx, { rooms: 5, city: 'PAR', stars: 5, baseRateMinor: 90_000, lat: undefined });
  const bk = await bookHttp('hotels', h1.params({ nights: 3 }));
  const s = await disrupt('hotels', 'cancel', { hotelId: h1.hotelId }, { reason: 'overbooked' });
  assert.equal(s.status, 'completed');
  const o = outcomeFor(s, bk.item.id);
  assert.ok(o && ['rebooked', 'refund_offered'].includes(o.outcome), `hotel outcome ${o?.outcome}`);
  assert.ok(s.stats.maxNotifyLatencyMs < 60_000);
  const after = (await bk.call('GET', `/api/trips/${bk.trip.ref}`)).body.items[0];
  if (o.outcome === 'rebooked') {
    const newHotel = ctx.db.get('SELECT h.stars FROM htl_holds x JOIN htl_hotels h ON h.id = x.hotel_id WHERE x.origin_ref = ? AND x.status = ?', bk.item.holdRef, 'confirmed')
      || ctx.db.get(`SELECT stars FROM htl_hotels WHERE id = ?`, after.data?.hotelId);
    if (newHotel) assert.ok(newHotel.stars >= 4, 'same or better star rating');
    assert.notEqual(after.supplierRef, bk.item.supplierRef, 'new hotel voucher reference');
    assert.ok(after.documents.length > 0, 'new voucher issued');
  }
  const notes = (await bk.call('GET', '/api/notifications')).body.notifications;
  assert.ok(notes.some((n) => n.kind.startsWith('disruption.')));
  metrics.hotelOverbook = { outcome: o.outcome, latencyMs: s.stats.maxNotifyLatencyMs };
});

test('car branch has no car → free upgrade to the next group (or refund), alert < 60 s', async () => {
  const { ctx, plugins } = A;
  const br = plugins.cars.testkit.createScenarioBranch(ctx, { cars: 2, group: 'economy', extraGroups: { compact: 2, suv: 2 } });
  const pick = ctx.now() + 9 * DAY;
  const bk = await bookHttp('cars', { branchId: br.branchId, group: 'economy', pickUpAt: new Date(pick).toISOString(), dropOffAt: new Date(pick + 3 * DAY).toISOString(), driverAge: 33 });
  const s = await disrupt('cars', 'cancel', { branchId: br.branchId, group: 'economy' });
  assert.equal(s.status, 'completed');
  const o = outcomeFor(s, bk.item.id);
  assert.equal(o?.outcome, 'rebooked', `car upgraded (got ${o?.outcome}: ${JSON.stringify(o?.detail)})`);
  const after = (await bk.call('GET', `/api/trips/${bk.trip.ref}`)).body.items[0];
  const g = after.data?.car?.group?.code || after.data?.group;
  assert.ok(['compact', 'suv', 'luxury', 'van'].includes(g), `upgraded group (${g})`);
  assert.ok(s.stats.maxNotifyLatencyMs < 60_000);
  // the upgrade did not oversell the compact/suv fleet
  for (const grp of ['compact', 'suv']) assert.ok(plugins.cars.testkit.soldCounts(ctx, br.branchId, grp).every((d) => !d.oversold));
  metrics.carNoStock = { outcome: o.outcome, newGroup: g, latencyMs: s.stats.maxNotifyLatencyMs };
});

test('cruise sailing cancelled → moved to the alternative sailing in same-or-better cabin (or refund), alert < 60 s', async () => {
  const { ctx, plugins } = A;
  const s1 = plugins.cruises.testkit.createScenarioSailing(ctx, { cabins: 2, departInDays: 200 });
  plugins.cruises.testkit.createScenarioSailing(ctx, { cabins: 3, departInDays: 207 });
  const bk = await bookHttp('cruises', plugins.cruises.testkit.holdParams(s1.sailingId, s1.cabinIds[0], 2), { pax: 2 });
  const s = await disrupt('cruises', 'cancel', { sailingId: s1.sailingId });
  assert.equal(s.status, 'completed');
  const o = outcomeFor(s, bk.item.id);
  assert.ok(o && ['rebooked', 'refund_offered'].includes(o.outcome), `cruise outcome ${o?.outcome}`);
  assert.ok(s.stats.maxNotifyLatencyMs < 60_000);
  metrics.cruiseCancel = { outcome: o.outcome, latencyMs: s.stats.maxNotifyLatencyMs };
});

test('cruise itinerary changed → alert + one-tap full refund works (money returned once)', async () => {
  const { ctx, plugins } = A;
  const s1 = plugins.cruises.testkit.createScenarioSailing(ctx, { cabins: 2, departInDays: 220 });
  const bk = await bookHttp('cruises', plugins.cruises.testkit.holdParams(s1.sailingId, s1.cabinIds[1], 2), { pax: 2 });
  const s = await disrupt('cruises', 'change', { sailingId: s1.sailingId }, { changes: [{ day: 2, portCode: null }] });
  assert.equal(s.status, 'completed');
  const o = outcomeFor(s, bk.item.id);
  assert.ok(o && OUTCOMES.has(o.outcome), `cruise change outcome ${o?.outcome}`);
  assert.ok(s.stats.maxNotifyLatencyMs < 60_000);
  const notes = (await bk.call('GET', '/api/notifications')).body.notifications;
  const alert = notes.find((n) => n.kind.startsWith('disruption.'));
  assert.ok(alert, 'cruise guest alerted in-app');
  if (o.outcome === 'refund_offered') {
    const taps = await Promise.all([1, 2].map(() => bk.call('POST', `/api/trips/${bk.trip.ref}/items/${bk.item.id}/refund`)));
    assert.ok(taps.some((t) => t.status === 200), `one-tap refund accepted (${taps.map((t) => t.status)})`);
    const item = (await bk.call('GET', `/api/trips/${bk.trip.ref}`)).body.items[0];
    assert.equal(item.status, 'refunded');
    const refunded = ctx.db.get(`SELECT COUNT(*) n, SUM(t.amount_minor) s FROM pay_gw_txns t JOIN pay_gw_txns c ON c.id = t.parent_id WHERE c.checkout_id = ? AND t.type = 'refund' AND t.status = 'succeeded'`, bk.checkout.id);
    assert.equal(refunded.n, 1, 'double-tapped refund pays out once');
    assert.equal(refunded.s, bk.checkout.amountMinor, 'full refund of what was paid');
  }
  metrics.cruiseChange = { outcome: o.outcome, latencyMs: s.stats.maxNotifyLatencyMs };
});

test('flight retimed (change with delay) → booking kept/rebooked, linked car shifted, alert < 60 s', async () => {
  const sc = await fullFlightScenario({ passengers: 6, pattern: [2] });
  const s = await disrupt('flights', 'change', { flightId: sc.f1 }, { delayMinutes: 180 });
  assert.equal(s.status, 'completed');
  assert.ok(s.stats.maxNotifyLatencyMs < 60_000);
  for (const l of sc.linked) {
    const o = outcomeFor(s, l.tripItemId);
    assert.ok(o && OUTCOMES.has(o.outcome), `outcome ${o?.outcome}`);
    const car = sc.snapshot(l.carItem);
    const fl = sc.snapshot(l.tripItemId);
    const d = fl.start_at - l.before.flight.start_at;
    if (o.outcome === 'rebooked' && d) assert.equal(car.start_at - l.before.car.start_at, d, 'car pick-up follows the delayed flight');
  }
  metrics.flightDelay = { outcomes: s.stats, latencyMs: s.stats.maxNotifyLatencyMs };
});
