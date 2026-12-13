// OWNED BY AGENT 10 (QA) — HARD RULE 2: charge every basket exactly once; confirm every item with its supplier before
// charging; any item fails → release everything and charge nothing (or keep the rest if the traveller chooses);
// payment works but a booking fails → refund that item automatically. Real modules + real payments provider.
import { test, before, after, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { bootApp, makeUser, client, cardToken, travellers, recordMetric, sleep, DAY } from './helpers/app.js';

let A, ops, metrics = {};
before(async () => {
  A = await bootApp({ prefix: 'skyway-r2-' });
  ops = await makeUser(A.ctx, 'ops');
});
after(async () => {
  recordMetric('rule2', 'payment-cases', metrics);
  await A?.close();
});
afterEach(() => {
  A.pay.setDown(false);
  A.pay.reset();
  for (const s of A.ctx.suppliers.list()) s.clearFault();
});

/** A traveller with a basket holding a flight + linked hotel + linked car (3 suppliers). */
async function mixedBasket({ products = ['flights', 'hotels', 'cars'] } = {}) {
  const { ctx, plugins, base } = A;
  const u = await makeUser(ctx);
  const call = client(base, { token: u.token });
  const token = await cardToken(call);
  const fid = plugins.flights.testkit.createScenarioFlight(ctx, { seats: 10 });
  const hotel = plugins.hotels.testkit.createScenarioHotel(ctx, { rooms: 3, city: 'LON' });
  const branch = plugins.cars.testkit.createScenarioBranch(ctx, { cars: 2 });
  const basketId = (await call('POST', '/api/baskets', { body: { currency: 'AED' } })).body.id;
  const items = {};
  if (products.includes('flights')) items.flights = (await call('POST', `/api/baskets/${basketId}/items`, { body: { product: 'flights', params: { flightIds: [fid], passengers: 1 } } })).body.item;
  if (products.includes('hotels')) items.hotels = (await call('POST', `/api/baskets/${basketId}/items`, { body: { product: 'hotels', params: hotel.params({ nights: 2 }), linkedToItemId: items.flights?.id } })).body.item;
  if (products.includes('cars')) {
    const pick = ctx.now() + 8 * DAY;
    items.cars = (await call('POST', `/api/baskets/${basketId}/items`, { body: { product: 'cars', params: { branchId: branch.branchId, group: 'economy', pickUpAt: new Date(pick).toISOString(), dropOffAt: new Date(pick + 2 * DAY).toISOString(), driverAge: 30 } } })).body.item;
  }
  for (const [k, v] of Object.entries(items)) assert.ok(v?.id, `${k} held`);
  const stock = () => ({
    flights: plugins.flights.testkit.soldCounts(ctx, fid),
    hotels: plugins.hotels.testkit.soldCounts(ctx, hotel.roomTypeId).reduce((a, n) => ({ sold: a.sold + n.sold, held: a.held + n.held }), { sold: 0, held: 0 }),
    cars: plugins.cars.testkit.soldCounts(ctx, branch.branchId, 'economy').reduce((a, d) => ({ sold: a.sold + d.sold, held: a.held + d.held }), { sold: 0, held: 0 }),
  });
  const body = (policy = 'release_all') => ({ paymentToken: token, travellers: travellers(1, { licence: 'QA-LIC-55' }), onPartialFailure: policy });
  return { u, call, token, basketId, items, stock, body, hotel, branch, fid };
}

const gross = (it) => it.priceMinor + it.feeMinor + it.vatMinor;
const assertAllReleased = (s, msg) => {
  for (const [p, v] of Object.entries(s)) { assert.equal(v.sold, 0, `${msg}: ${p} sold back to 0`); assert.equal(v.held, 0, `${msg}: ${p} hold released`); }
};

/** Double-entry ledger: every journal entry balances, and the clearing account matches the gateway's money movements. */
function assertLedgerBalances() {
  const db = A.ctx.db;
  const unbalanced = db.all(`SELECT entry_id, SUM(CASE direction WHEN 'debit' THEN amount_minor ELSE -amount_minor END) AS d
                             FROM pay_ledger GROUP BY entry_id HAVING d <> 0`);
  assert.deepEqual(unbalanced, [], 'every ledger entry balances (debits = credits)');
  const gw = db.get(`SELECT COALESCE(SUM(CASE type WHEN 'capture' THEN amount_minor ELSE 0 END),0) AS cap,
                            COALESCE(SUM(CASE type WHEN 'refund' THEN amount_minor ELSE 0 END),0) AS rfd FROM pay_gw_txns WHERE status = 'succeeded' AND currency = 'AED'`);
  const clr = db.get(`SELECT COALESCE(SUM(CASE direction WHEN 'debit' THEN amount_minor ELSE -amount_minor END),0) AS net
                      FROM pay_ledger WHERE account = 'gateway_clearing' AND currency = 'AED'`);
  assert.equal(Math.abs(clr.net), gw.cap - gw.rfd, 'gateway clearing balance = captures − refunds');
  return { entries: db.get('SELECT COUNT(DISTINCT entry_id) n FROM pay_ledger').n, capturedMinor: gw.cap, refundedMinor: gw.rfd };
}

// ------------------------------------------------------------------------------------------------ double tap
test('double tap: 20 parallel checkouts with the SAME Idempotency-Key → one checkout, one charge', async () => {
  const m = await mixedBasket();
  const key = { 'Idempotency-Key': `r2-same-${m.basketId}` };
  const res = await Promise.all(Array.from({ length: 20 }, () => m.call('POST', `/api/baskets/${m.basketId}/checkout`, { headers: key, body: m.body() })));
  assert.ok(res.every((r) => r.status === 200 || r.status === 202), `all answered 200/202 (got ${[...new Set(res.map((r) => r.status))]})`);
  const ids = new Set(res.map((r) => r.body.id));
  assert.equal(ids.size, 1, 'every tap sees the same checkout');
  const id = [...ids][0];
  let final = (await m.call('GET', `/api/checkouts/${id}`)).body;
  for (let i = 0; i < 50 && final.status !== 'completed'; i++) { await sleep(50); final = (await m.call('GET', `/api/checkouts/${id}`)).body; }
  assert.equal(final.status, 'completed');
  assert.equal(A.pay.chargesForCheckout(id), 1, 'exactly one capture');
  assert.equal(A.ctx.db.get('SELECT COUNT(*) n FROM pay_charges WHERE checkout_id = ?', id).n, 1, 'one pay_charges row');
  assert.ok(res.filter((r) => r.headers.get('idempotent-replayed') === 'true').length >= 19, '19 taps were replays');
  const replay = await m.call('POST', `/api/baskets/${m.basketId}/checkout`, { headers: key, body: { ...m.body(), onPartialFailure: 'keep_rest' } });
  assert.equal(replay.status, 409, 'same key with a different body is refused');
  assert.equal(replay.body.error.code, 'IDEMPOTENCY_MISMATCH');
  metrics.sameKey = { taps: 20, checkouts: ids.size, charges: A.pay.chargesForCheckout(id) };
});

test('double tap: 20 parallel checkouts with DIFFERENT keys on the same basket → one charge, others 409', async () => {
  const m = await mixedBasket();
  const res = await Promise.all(Array.from({ length: 20 }, (_, i) => m.call('POST', `/api/baskets/${m.basketId}/checkout`, { headers: { 'Idempotency-Key': `r2-diff-${i}-${m.basketId}` }, body: m.body() })));
  const ok = res.filter((r) => r.status === 200);
  assert.equal(ok.length, 1, 'exactly one checkout ran');
  assert.ok(res.filter((r) => r.status !== 200).every((r) => r.status === 409 && r.body.error.code === 'BASKET_LOCKED'), 'all others: 409 BASKET_LOCKED');
  assert.equal(ok[0].body.status, 'completed');
  const charged = A.ctx.db.get(`SELECT COUNT(*) n FROM pay_gw_txns t JOIN checkouts c ON c.id = t.checkout_id WHERE c.basket_id = ? AND t.type = 'capture' AND t.status = 'succeeded'`, m.basketId).n;
  assert.equal(charged, 1, 'basket captured once');
  metrics.differentKeys = { taps: 20, completed: ok.length, charges: charged };
});

// ------------------------------------------------------------------------------------------------ payment outage
test('payment service killed (down) → nothing charged, confirmed supplier bookings cancelled, every hold released', async () => {
  const m = await mixedBasket();
  A.pay.setDown(true);
  const r = await m.call('POST', `/api/baskets/${m.basketId}/checkout`, { headers: { 'Idempotency-Key': `r2-down-${m.basketId}` }, body: m.body() });
  assert.equal(r.status, 200);
  assert.equal(r.body.status, 'failed');
  assert.equal(A.pay.chargesForCheckout(r.body.id), 0, 'no capture');
  assertAllReleased(m.stock(), 'payments down');
  assert.equal(A.ctx.db.get('SELECT COUNT(*) n FROM trip_items ti JOIN basket_items bi ON bi.id = ti.basket_item_id WHERE bi.basket_id = ?', m.basketId).n, 0, 'no booking without payment');
  const notes = (await m.call('GET', '/api/notifications')).body.notifications;
  assert.ok(notes.some((n) => n.kind === 'checkout.failed'), 'traveller told nothing was charged');
  metrics.paymentDown = { status: r.body.status, charges: 0 };
});

test('payment service killed MID-basket (while suppliers confirm) → nothing charged, holds released', async () => {
  const m = await mixedBasket();
  A.ctx.suppliers.get(m.hotel.supplier).setFault({ mode: 'slow', ops: ['confirm'], delayMs: 400 });
  const p = m.call('POST', `/api/baskets/${m.basketId}/checkout`, { headers: { 'Idempotency-Key': `r2-mid-${m.basketId}` }, body: m.body() });
  await sleep(120);
  A.pay.setDown(true);
  const r = await p;
  assert.equal(r.body.status, 'failed');
  assert.equal(A.pay.chargesForCheckout(r.body.id), 0);
  assertAllReleased(m.stock(), 'payments killed mid-basket');
  metrics.paymentKilledMid = { status: r.body.status, charges: 0 };
});

test('gateway unreachable (failNext) → failed, charged 0; dropped response after capture → recovered, charged exactly once', async () => {
  const m1 = await mixedBasket({ products: ['flights'] });
  A.pay.failNext(5);
  const r1 = await m1.call('POST', `/api/baskets/${m1.basketId}/checkout`, { headers: { 'Idempotency-Key': `r2-fail-${m1.basketId}` }, body: m1.body() });
  assert.equal(r1.body.status, 'failed');
  assert.equal(A.pay.chargesForCheckout(r1.body.id), 0);
  assertAllReleased({ flights: m1.stock().flights }, 'gateway unreachable');

  A.pay.reset();
  const m2 = await mixedBasket({ products: ['flights', 'cars'] });
  A.pay.dropNextResponse(1);
  const r2 = await m2.call('POST', `/api/baskets/${m2.basketId}/checkout`, { headers: { 'Idempotency-Key': `r2-drop-${m2.basketId}` }, body: m2.body() });
  const charges = A.pay.chargesForCheckout(r2.body.id);
  const refunds = A.ctx.db.get(`SELECT COUNT(*) n FROM pay_gw_txns t JOIN pay_gw_txns c ON c.id = t.parent_id WHERE c.checkout_id = ? AND t.type = 'refund' AND t.status = 'succeeded'`, r2.body.id)?.n ?? 0;
  assert.ok(charges <= 1, 'never captured twice');
  if (r2.body.status === 'completed') {
    assert.equal(charges, 1, 'completed → charged exactly once');
    assert.equal(m2.stock().flights.sold, 1);
  } else {
    assert.equal(charges - refunds, 0, 'not completed → any capture was refunded (nobody pays without a booking)');
    assertAllReleased(m2.stock(), 'dropped response, failed');
  }
  metrics.droppedResponse = { status: r2.body.status, charges, refunds };
});

// ------------------------------------------------------------------------------------------------ supplier killed during confirm
test('supplier killed during confirm + release_all → nothing charged, every hold released, confirmed items cancelled', async () => {
  const m = await mixedBasket();
  const f = client(A.base, { token: ops.token });
  const fr = await f('POST', `/api/suppliers/${encodeURIComponent(m.hotel.supplier)}/fault`, { body: { mode: 'down', ops: ['confirm'] } });
  assert.equal(fr.status, 200, 'ops can kill a supplier via the fault endpoint');
  const r = await m.call('POST', `/api/baskets/${m.basketId}/checkout`, { headers: { 'Idempotency-Key': `r2-rel-${m.basketId}` }, body: m.body('release_all') });
  assert.equal(r.body.status, 'failed');
  assert.equal(A.pay.chargesForCheckout(r.body.id), 0, 'charged nothing');
  assertAllReleased(m.stock(), 'release_all');
  assert.ok(r.body.items.every((i) => ['released', 'failed', 'cancelled'].includes(i.status)), 'no item left confirmed/held');
  metrics.releaseAll = { status: r.body.status, charges: 0 };
});

test('supplier killed during confirm + keep_rest → charged once for the confirmed items only, failed item released', async () => {
  const m = await mixedBasket();
  A.ctx.suppliers.get(m.hotel.supplier).setFault({ mode: 'down', ops: ['confirm'] });
  const r = await m.call('POST', `/api/baskets/${m.basketId}/checkout`, { headers: { 'Idempotency-Key': `r2-keep-${m.basketId}` }, body: m.body('keep_rest') });
  assert.equal(r.body.status, 'completed');
  assert.equal(A.pay.chargesForCheckout(r.body.id), 1);
  const expected = gross(m.items.flights) + gross(m.items.cars);
  assert.equal(r.body.amountAedMinor, expected, 'charged flight + car only (price + fee + VAT)');
  const s = m.stock();
  assert.equal(s.hotels.sold, 0); assert.equal(s.hotels.held, 0);
  assert.equal(s.flights.sold, 1); assert.ok(s.cars.sold > 0);
  const trip = (await m.call('GET', `/api/trips/${r.body.tripRef}`)).body;
  assert.deepEqual(trip.items.map((i) => i.product).sort(), ['cars', 'flights']);
  metrics.keepRest = { status: r.body.status, chargedAedMinor: r.body.amountAedMinor, expectedAedMinor: expected };
});

test('supplier killed during confirm + ask → awaiting decision with nothing charged; keep → charged once; cancel → charged 0, released', async () => {
  const m = await mixedBasket();
  A.ctx.suppliers.get(m.hotel.supplier).setFault({ mode: 'down', ops: ['confirm'] });
  const r = await m.call('POST', `/api/baskets/${m.basketId}/checkout`, { headers: { 'Idempotency-Key': `r2-ask-${m.basketId}` }, body: m.body('ask') });
  assert.equal(r.body.status, 'awaiting_decision');
  assert.equal(A.pay.chargesForCheckout(r.body.id), 0, 'nothing charged while waiting');
  const notes = (await m.call('GET', '/api/notifications')).body.notifications;
  assert.ok(notes.some((n) => n.kind === 'checkout.decision'), 'traveller asked in-app');
  const d = await Promise.all([1, 2, 3].map(() => m.call('POST', `/api/checkouts/${r.body.id}/decision`, { body: { keep: true } })));
  assert.ok(d.every((x) => x.status === 200));
  let c = (await m.call('GET', `/api/checkouts/${r.body.id}`)).body;
  assert.equal(c.status, 'completed');
  assert.equal(A.pay.chargesForCheckout(r.body.id), 1, 'triple-tapped "keep" → one charge');

  const m2 = await mixedBasket();
  A.ctx.suppliers.get(m2.hotel.supplier).setFault({ mode: 'down', ops: ['confirm'] });
  const r2 = await m2.call('POST', `/api/baskets/${m2.basketId}/checkout`, { headers: { 'Idempotency-Key': `r2-ask2-${m2.basketId}` }, body: m2.body('ask') });
  assert.equal(r2.body.status, 'awaiting_decision');
  const d2 = await m2.call('POST', `/api/checkouts/${r2.body.id}/decision`, { body: { keep: false } });
  assert.equal(d2.body.status, 'failed');
  assert.equal(A.pay.chargesForCheckout(r2.body.id), 0);
  assertAllReleased(m2.stock(), 'ask → cancel');
  metrics.ask = { keep: { status: c.status, charges: 1 }, cancel: { status: d2.body.status, charges: 0 } };
});

test('every supplier killed → all items fail, nothing charged', async () => {
  const m = await mixedBasket();
  for (const s of A.ctx.suppliers.list()) s.setFault({ mode: 'down', ops: ['confirm'] });
  const r = await m.call('POST', `/api/baskets/${m.basketId}/checkout`, { headers: { 'Idempotency-Key': `r2-all-${m.basketId}` }, body: m.body('keep_rest') });
  for (const s of A.ctx.suppliers.list()) s.clearFault();
  assert.equal(r.body.status, 'failed');
  assert.equal(A.pay.chargesForCheckout(r.body.id), 0);
  assertAllReleased(m.stock(), 'all suppliers down');
});

// ------------------------------------------------------------------------------------------------ post-charge failure → refund
test('payment succeeds but a later booking step fails → that item is cancelled and refunded automatically', async () => {
  const m = await mixedBasket();
  const hotels = A.ctx.products.get('hotels');
  const had = Object.prototype.hasOwnProperty.call(hotels, 'finalizeItem');
  // Fault injection at the post-charge step (a late supplier rejection of the hotel booking).
  hotels.finalizeItem = async () => { const e = new Error('late supplier rejection'); e.code = 'SUPPLIER_REJECTED'; throw e; };
  let r;
  try {
    r = await m.call('POST', `/api/baskets/${m.basketId}/checkout`, { headers: { 'Idempotency-Key': `r2-post-${m.basketId}` }, body: m.body() });
  } finally { if (!had) delete hotels.finalizeItem; }
  assert.equal(r.body.status, 'completed');
  assert.equal(A.pay.chargesForCheckout(r.body.id), 1, 'charged once');
  assert.equal(r.body.refunds.length, 1, 'one automatic refund');
  const rf = r.body.refunds[0];
  assert.equal(rf.itemId, m.items.hotels.id);
  assert.equal(rf.status, 'succeeded');
  assert.equal(rf.amountAedMinor, gross(m.items.hotels), 'refund = exactly what was paid for the hotel');
  const gwRefund = A.ctx.db.get(`SELECT SUM(t.amount_minor) s FROM pay_gw_txns t JOIN pay_gw_txns c ON c.id = t.parent_id WHERE c.checkout_id = ? AND t.type = 'refund' AND t.status = 'succeeded'`, r.body.id).s;
  assert.equal(gwRefund, gross(m.items.hotels), 'money actually returned through the gateway');
  const s = m.stock();
  assert.equal(s.hotels.sold, 0, 'hotel booking cancelled with the supplier'); assert.equal(s.hotels.held, 0);
  const trip = (await m.call('GET', `/api/trips/${r.body.tripRef}`)).body;
  assert.ok(!trip.items.some((i) => i.product === 'hotels'), 'no hotel in the itinerary');
  const notes = (await m.call('GET', '/api/notifications')).body.notifications;
  assert.ok(notes.some((n) => n.kind === 'booking.refunded'), 'traveller told about the refund');
  const receipts = (await m.call('GET', '/api/payments/receipts')).body.receipts || [];
  assert.ok(receipts.length >= 2, 'receipt for the payment and for the refund');
  metrics.postChargeRefund = { refundAedMinor: rf.amountAedMinor, expected: gross(m.items.hotels), status: rf.status };
});

test('ledger balances after every scenario (double entry; clearing = captures − refunds)', () => {
  const l = assertLedgerBalances();
  assert.ok(l.capturedMinor > 0);
  metrics.ledger = { ...l, balanced: true };
});
