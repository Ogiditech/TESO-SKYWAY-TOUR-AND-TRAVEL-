// Self-service date change (My Trips "Change dates"): fare / rate rules, change fee charged exactly once even on a
// double tap, linked hotel moves with the flight, fee refunded when the move is impossible, non-changeable products refused.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { bootApp, client, makeUser, cardToken, travellers, isoDay, DAY } from './helpers/app.js';

let A, U, call;
before(async () => {
  A = await bootApp({ prefix: 'skyway-change-' });
  U = await makeUser(A.ctx, 'traveller', 'chg');
  call = client(A.base, { token: U.token });
});
after(async () => { await A?.close(); });

async function flightOffer(daysOut) {
  const r = await call('GET', `/api/flights/search?from=DXB&to=LHR&date=${isoDay(Date.now() + daysOut * DAY)}&passengers=1`);
  assert.equal(r.status, 200);
  const offer = r.body.results.find((x) => x.holdParams && (x.stops ?? 0) === 0) || r.body.results[0];
  assert.ok(offer, 'a DXB→LHR flight exists');
  return offer;
}

async function book(items) {
  const b = await call('POST', '/api/baskets', { body: { currency: 'AED' } });
  const bid = b.body.id || b.body.basket?.id;
  const added = [];
  for (const it of items) {
    const body = { product: it.product, params: typeof it.params === 'function' ? it.params(added) : it.params, clientRequestId: `${it.product}-${Math.random()}` };
    if (it.link) body.linkedToItemId = added[0].id;
    const r = await call('POST', `/api/baskets/${bid}/items`, { body });
    assert.equal(r.status, 201, `add ${it.product}: ${r.text}`);
    added.push(r.body.item);
  }
  const token = await cardToken(call);
  const c = await call('POST', `/api/baskets/${bid}/checkout`, { headers: { 'idempotency-key': `chk-${bid}` },
    body: { travellers: travellers(1, { licence: 'DXB-5566778' }), paymentToken: token, onPartialFailure: 'release_all' } });
  assert.ok([200, 202].includes(c.status), c.text);
  let chk = c.body;
  for (let i = 0; i < 100 && !['completed', 'failed'].includes(chk.status); i++) { await new Promise((r) => setTimeout(r, 50)); chk = (await call('GET', `/api/checkouts/${chk.id}`)).body; }
  assert.equal(chk.status, 'completed', JSON.stringify(chk).slice(0, 300));
  const trip = (await call('GET', `/api/trips/${chk.tripRef}`)).body;
  return { ref: chk.tripRef, trip, items: trip.items || trip.trip?.items };
}

const changeFeeCharges = (itemId) => A.ctx.db.get(`SELECT COUNT(*) AS n, COALESCE(SUM(amount_aed_minor),0) AS aed FROM pay_charges
  WHERE status = 'succeeded' AND purpose = 'change_fee' AND trip_item_id = ?`, itemId);

test('Standard fare: quote shows fee + VAT; double-tapped change charges the fee once and moves the linked hotel', async () => {
  const offer = await flightOffer(25);
  const { ref, items } = await book([
    { product: 'flights', params: { ...offer.holdParams, fare: 'Standard', passengers: 1 } },
    { product: 'hotels', link: true, params: (added) => {
      const day = isoDay(added[0].endAt ?? added[0].startAt);
      return { hotelId: 'htl-lon-1', roomTypeId: 'htl-lon-1-standard', board: 'RO', ratePlan: 'flex', checkIn: day, checkOut: isoDay(Date.parse(day) + 3 * DAY), rooms: 1, guests: 1 };
    } },
  ]);
  const fl = items.find((i) => i.product === 'flights');
  const ht = items.find((i) => i.product === 'hotels');
  const q = await call('GET', `/api/trips/${ref}/items/${fl.id}/change`);
  assert.equal(q.status, 200);
  assert.equal(q.body.allowed, true);
  assert.equal(q.body.feeAedMinor, 15000);
  assert.equal(q.body.vatAedMinor, 750);

  const key = 'tap-' + Math.random();
  const [r1, r2] = await Promise.all([1, 2].map(() => call('POST', `/api/trips/${ref}/items/${fl.id}/change`, { body: { days: 2 }, headers: { 'idempotency-key': key } })));
  const ok = [r1, r2].filter((r) => r.status === 200);
  assert.ok(ok.length >= 1, `one change succeeds: ${r1.status} ${r1.text} / ${r2.status}`);
  for (const r of [r1, r2]) assert.ok([200, 409].includes(r.status), `double tap answers 200 or 409 (in progress): ${r.status} ${r.text}`);
  // A retry of the same key after it finished is a no-op.
  const r3 = await call('POST', `/api/trips/${ref}/items/${fl.id}/change`, { body: { days: 2 }, headers: { 'idempotency-key': key } });
  assert.equal(r3.status, 200);

  const fee = changeFeeCharges(fl.id);
  assert.equal(fee.n, 1, 'change fee charged exactly once');
  assert.equal(fee.aed, 15750, 'AED 150 fee + 5% VAT');

  const after = (await call('GET', `/api/trips/${ref}`)).body;
  const fl2 = (after.items || after.trip.items).find((i) => i.id === fl.id);
  const ht2 = (after.items || after.trip.items).find((i) => i.id === ht.id);
  const moved = Math.round((fl2.startAt - fl.startAt) / DAY);
  assert.ok(moved >= 1 && moved <= 3, `flight moved about 2 days (moved ${moved})`);
  assert.ok(['confirmed', 'rebooked'].includes(fl2.status), `flight active after change: ${fl2.status}`);
  assert.ok(ht2.startAt > ht.startAt, 'linked hotel moved later with the flight');
  const notes = (await call('GET', '/api/notifications')).body;
  assert.ok((notes.notifications || notes).some((n) => /dates changed/i.test(n.title)), 'traveller got an in-app alert');
});

test('Basic fare cannot be changed online (409) and nothing is charged', async () => {
  const offer = await flightOffer(30);
  const { ref, items } = await book([{ product: 'flights', params: { ...offer.holdParams, fare: 'Basic', passengers: 1 } }]);
  const fl = items[0];
  const q = await call('GET', `/api/trips/${ref}/items/${fl.id}/change`);
  assert.equal(q.body.allowed, false);
  const r = await call('POST', `/api/trips/${ref}/items/${fl.id}/change`, { body: { days: 1 }, headers: { 'idempotency-key': 'b-' + Math.random() } });
  assert.equal(r.status, 409);
  assert.equal(r.body.error.code, 'CHANGE_NOT_ALLOWED');
  assert.equal(changeFeeCharges(fl.id).n, 0);
});

test('Flex fare changes free; a car moves free; a cruise is refused (consultant)', async () => {
  const offer = await flightOffer(35);
  const { ref, items } = await book([{ product: 'flights', params: { ...offer.holdParams, fare: 'Flex', passengers: 1 } }]);
  const q = await call('GET', `/api/trips/${ref}/items/${items[0].id}/change`);
  assert.equal(q.body.allowed, true);
  assert.equal(q.body.feeAedMinor, 0);
  const r = await call('POST', `/api/trips/${ref}/items/${items[0].id}/change`, { body: { days: 1 }, headers: { 'idempotency-key': 'f-' + Math.random() } });
  assert.equal(r.status, 200, r.text);
  assert.equal(changeFeeCharges(items[0].id).n, 0);

  const cars = await call('GET', `/api/cars/search?pickUp=DXB&dropOff=DXB&pickUpAt=${isoDay(Date.now() + 40 * DAY)}T10:00&dropOffAt=${isoDay(Date.now() + 43 * DAY)}T10:00&driverAge=35`);
  const car = cars.body.results[0];
  const cr = await book([{ product: 'cars', params: car.holdParams || { offerId: car.offerId || car.id, driverAge: 35 } }]);
  const cq = await call('POST', `/api/trips/${cr.ref}/items/${cr.items[0].id}/change`, { body: { days: 1 }, headers: { 'idempotency-key': 'c-' + Math.random() } });
  assert.equal(cq.status, 200, cq.text);
  const car2 = ((await call('GET', `/api/trips/${cr.ref}`)).body.items).find((i) => i.id === cr.items[0].id);
  assert.equal(Math.round((car2.startAt - cr.items[0].startAt) / DAY), 1, 'car pick-up moved 1 day');

  const crz = await call('GET', '/api/cruises/search?guests=1');
  const sail = crz.body.results[0];
  const dp = await call('GET', `/api/cruises/sailings/${sail.sailingId || sail.id}/deckplan?guests=1`);
  const cabin = dp.body.decks.flatMap((d) => d.cabins).find((c) => c.state === 'free');
  const cz = await book([{ product: 'cruises', params: { sailingId: sail.sailingId || sail.id, cabinId: cabin.id || cabin.cabinId, guests: 1 } }]);
  const zq = await call('GET', `/api/trips/${cz.ref}/items/${cz.items[0].id}/change`);
  assert.equal(zq.body.allowed, false);
});

test('fee is refunded when the move is impossible (product refuses the new dates)', async () => {
  const offer = await flightOffer(45);
  const { ref, items } = await book([{ product: 'flights', params: { ...offer.holdParams, fare: 'Standard', passengers: 1 } }]);
  const fl = items[0];
  const plugin = A.ctx.products.get('flights');
  const orig = plugin.shiftDates;
  plugin.shiftDates = async () => { const e = new Error('No seats on the new date'); e.code = 'SOLD_OUT'; throw e; };
  try {
    const r = await call('POST', `/api/trips/${ref}/items/${fl.id}/change`, { body: { days: 1 }, headers: { 'idempotency-key': 'x-' + Math.random() } });
    assert.ok(r.status >= 400, 'change refused');
  } finally { plugin.shiftDates = orig; }
  const charged = changeFeeCharges(fl.id);
  assert.equal(charged.n, 1, 'the fee was taken once');
  const refunded = A.ctx.db.get(`SELECT COALESCE(SUM(r.amount_aed_minor),0) AS aed FROM pay_refunds r JOIN pay_charges c ON c.id = r.charge_id
    WHERE c.trip_item_id = ? AND c.purpose = 'change_fee' AND r.status = 'succeeded'`, fl.id);
  assert.ok(refunded.aed >= 15000, `fee refunded (${refunded.aed})`);
  const after = (await call('GET', `/api/trips/${ref}`)).body;
  const fl2 = (after.items || after.trip.items).find((i) => i.id === fl.id);
  assert.equal(fl2.startAt, fl.startAt, 'dates unchanged');
  assert.ok(['confirmed', 'rebooked'].includes(fl2.status), 'booking still active, not stuck in "changing"');
});
