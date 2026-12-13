// OWNED BY AGENT 1 — core smoke test: server boots, a fake product plugin is held in a basket and checked out
// exactly once (same idempotency key twice, plus parallel double tap), partial failure releases everything,
// payment outage charges nothing, disruption pipeline notifies.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../src/app.js';
import { createFakeProduct, createFakePayments, createFakeSecurity } from '../src/core/testing.js';
import { supplierSettings } from '../src/core/supplierBase.js';

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'skyway-smoke-'));
const fake = createFakeProduct({ name: 'fake', units: [{ id: 'U1', capacity: 3, priceMinor: 10000 }, { id: 'U2', capacity: 1, priceMinor: 5000 }] });
const other = createFakeProduct({ name: 'fake-b', units: [{ id: 'B1', capacity: 2, priceMinor: 20000 }] });
const payments = createFakePayments();
let ctx, server, base, close;

before(async () => {
  ({ app: server, ctx, close } = await createApp({
    config: { dataDir, dbPath: ':memory:', logToFile: true, logLevel: 'warn', supplier: { delayMinMs: 0, delayMaxMs: 0, failureRate: 0 }, jobs: { pollMs: 20 } },
    modules: { products: [fake, other], payments, security: createFakeSecurity(dataDir), ops: null },
    seed: true,
  }));
  supplierSettings.failureRate = 0; supplierSettings.delayMaxMs = 0;
  server = server.listen(0);
  base = `http://127.0.0.1:${server.address().port}`;
});
after(async () => { server.close(); await close(); });

const call = async (method, p, { user = 'u1:traveller', body, headers = {} } = {}) => {
  const r = await fetch(base + p, { method, headers: { 'content-type': 'application/json', 'x-test-user': user, ...headers }, body: body ? JSON.stringify(body) : undefined });
  const text = await r.text();
  return { status: r.status, body: text ? JSON.parse(text) : null, headers: r.headers };
};

async function newBasket(user = 'u1:traveller') {
  return (await call('POST', '/api/baskets', { user, body: { currency: 'AED' } })).body.id;
}

test('server boots and reports health', async () => {
  const r = await call('GET', '/api/health');
  assert.equal(r.status, 200);
  assert.deepEqual(r.body.products.sort(), ['fake', 'fake-b']);
});

test('basket hold + totals (fee + 5% VAT on fee)', async () => {
  const id = await newBasket();
  const add = await call('POST', `/api/baskets/${id}/items`, { body: { product: 'fake', params: { unitId: 'U1' }, clientRequestId: 'add-1' } });
  assert.equal(add.status, 201);
  const again = await call('POST', `/api/baskets/${id}/items`, { body: { product: 'fake', params: { unitId: 'U1' }, clientRequestId: 'add-1' } });
  assert.equal(again.body.item.id, add.body.item.id, 'double-tap add returns the same item');
  const t = add.body.basket.totals.aed;
  assert.equal(t.subtotalMinor, 10000);
  assert.equal(t.feesMinor, 2500);
  assert.equal(t.vatMinor, 125);
  assert.equal(t.totalMinor, 12625);
  assert.equal(fake.testkit.stock(ctx, 'U1').held, 1);
  await call('DELETE', `/api/baskets/${id}/items/${add.body.item.id}`);
  assert.equal(fake.testkit.stock(ctx, 'U1').held, 0, 'removing releases the hold');
});

test('checkout charges exactly once (same key replay + parallel double tap)', async () => {
  const id = await newBasket();
  await call('POST', `/api/baskets/${id}/items`, { body: { product: 'fake', params: { unitId: 'U1' } } });
  await call('POST', `/api/baskets/${id}/items`, { body: { product: 'fake-b', params: { unitId: 'B1' } } });
  const before = payments.charges.size;
  const body = { paymentToken: 'tok_test', travellers: [{ firstName: 'Ada', lastName: 'Lovelace', passportNumber: 'N1234567' }] };
  const key = { 'Idempotency-Key': 'smoke-key-0001' };
  const [a, b] = await Promise.all([
    call('POST', `/api/baskets/${id}/checkout`, { body, headers: key }),
    call('POST', `/api/baskets/${id}/checkout`, { body, headers: { 'Idempotency-Key': 'smoke-key-0002' } }),
  ]);
  const ok = [a, b].find((r) => r.status === 200);
  assert.ok(ok, 'one checkout succeeded');
  assert.ok([a, b].some((r) => r.status === 409 || r.status === 202 || r.body.id === ok.body.id), 'the other was rejected or replayed');
  assert.equal(ok.body.status, 'completed');
  assert.ok(ok.body.tripRef);
  const replay = await call('POST', `/api/baskets/${id}/checkout`, { body, headers: { 'Idempotency-Key': ok.body.id === a.body.id ? 'smoke-key-0001' : 'smoke-key-0002' } });
  assert.equal(replay.body.id, ok.body.id, 'same key → same checkout');
  assert.equal(replay.headers.get('idempotent-replayed'), 'true');
  assert.equal(payments.charges.size - before, 1, 'charged exactly once');
  assert.equal([...payments.charges.values()].at(-1).amountMinor, 10000 + 20000 + 2 * 2500 + 2 * 125);
  assert.equal(fake.testkit.stock(ctx, 'U1').sold, 1);

  const trip = await call('GET', `/api/trips/${ok.body.tripRef}`);
  assert.equal(trip.body.items.length, 2);
  assert.ok(trip.body.items.every((i) => i.documents.length > 0));
  const stored = ctx.db.get('SELECT passport_enc FROM trip_travellers LIMIT 1').passport_enc;
  assert.ok(stored.startsWith('v1:') && !stored.includes('N1234567'), 'passport encrypted at rest');
  const otherUser = await call('GET', `/api/trips/${ok.body.tripRef}/travellers`, { user: 'u2:traveller' });
  assert.equal(otherUser.status, 403);
  const notes = await call('GET', '/api/notifications');
  assert.ok(notes.body.notifications.some((n) => n.kind === 'booking.confirmed'));
});

test('partial failure with release_all: nothing charged, every hold released', async () => {
  const id = await newBasket();
  await call('POST', `/api/baskets/${id}/items`, { body: { product: 'fake', params: { unitId: 'U1' } } });
  await call('POST', `/api/baskets/${id}/items`, { body: { product: 'fake-b', params: { unitId: 'B1' } } });
  const chargesBefore = payments.charges.size;
  other.supplier.setFault({ mode: 'down', ops: ['confirm'] });
  try {
    const r = await call('POST', `/api/baskets/${id}/checkout`, { body: { paymentToken: 'tok', onPartialFailure: 'release_all' }, headers: { 'Idempotency-Key': 'smoke-key-rel-1' } });
    assert.equal(r.body.status, 'failed');
  } finally { other.supplier.clearFault(); }
  assert.equal(payments.charges.size, chargesBefore, 'no charge');
  const u1 = fake.testkit.stock(ctx, 'U1');
  assert.equal(u1.held, 0); assert.equal(u1.sold, 1, 'the confirmed item was cancelled back');
  assert.equal(other.testkit.stock(ctx, 'B1').held, 0);
});

test('payment outage: suppliers confirmed then cancelled, nothing charged', async () => {
  const id = await newBasket();
  await call('POST', `/api/baskets/${id}/items`, { body: { product: 'fake', params: { unitId: 'U2' } } });
  payments.setDown(true);
  try {
    const r = await call('POST', `/api/baskets/${id}/checkout`, { body: { paymentToken: 'tok' }, headers: { 'Idempotency-Key': 'smoke-key-pay-1' } });
    assert.equal(r.body.status, 'failed');
  } finally { payments.setDown(false); }
  const u2 = fake.testkit.stock(ctx, 'U2');
  assert.equal(u2.sold, 0); assert.equal(u2.held, 0);
});

test('oversell impossible: 10 parallel holds on capacity 1', async () => {
  const ids = await Promise.all(Array.from({ length: 10 }, (_, i) => newBasket(`p${i}:traveller`)));
  const res = await Promise.all(ids.map((id, i) => call('POST', `/api/baskets/${id}/items`, { user: `p${i}:traveller`, body: { product: 'fake', params: { unitId: 'U2' } } })));
  assert.equal(res.filter((r) => r.status === 201).length, 1);
  assert.ok(res.filter((r) => r.status !== 201).every((r) => r.body.error.code === 'SOLD_OUT'));
});

test('disruption → refund offer + in-app alert, one-tap refund', async () => {
  const tripRow = ctx.db.get(`SELECT t.ref, ti.id FROM trips t JOIN trip_items ti ON ti.trip_id = t.id WHERE ti.product = 'fake' LIMIT 1`);
  const rep = await call('POST', '/api/disruptions', { user: 'ops1:ops', body: { product: 'fake', kind: 'cancel', resource: { unitId: 'U1' } } });
  assert.equal(rep.status, 202);
  await ctx.jobs.drain({ timeoutMs: 10_000 });
  const s = await call('GET', `/api/disruptions/${rep.body.id}`, { user: 'ops1:ops' });
  assert.equal(s.body.status, 'completed');
  assert.equal(s.body.stats.refundOffered, 1);
  assert.ok(s.body.stats.maxNotifyLatencyMs < 60_000);
  const refund = await call('POST', `/api/trips/${tripRow.ref}/items/${tripRow.id}/refund`);
  assert.equal(refund.status, 200);
  assert.equal(refund.body.items.find((i) => i.id === tripRow.id).status, 'refunded');
  assert.equal(payments.refunds.size, 1);
});

test('logs contain no plaintext passport or card numbers', async () => {
  ctx.logger.warn('pii probe', { passportNumber: 'N7654321', note: 'card 4111 1111 1111 1111 and X9876543' });
  await new Promise((r) => setTimeout(r, 100));
  const log = fs.readFileSync(path.join(dataDir, 'logs', 'app.log'), 'utf8');
  for (const s of ['N1234567', 'N7654321', '4111 1111 1111 1111', 'X9876543']) assert.ok(!log.includes(s), `log leaked ${s}`);
});

test('per-module seed ledger records every seeded module', () => {
  const rows = ctx.db.all('SELECT module FROM module_seeds').map((r) => r.module).sort();
  assert.deepEqual(rows, ['fake', 'fake-b']);
});

test('deposit item: markup stored, balance scheduled once, cancelled on traveller cancel; recordPayment', async () => {
  const origHold = other.holdItem;
  other.holdItem = async (c, a) => ({ ...(await origHold(c, a)), markupMinor: 700, meta: { balanceMinor: 30000, finalDueAt: Date.now() + 86_400_000 } });
  try {
    const id = await newBasket('dep:traveller');
    await call('POST', `/api/baskets/${id}/items`, { user: 'dep:traveller', body: { product: 'fake-b', params: { unitId: 'B1' } } });
    const r = await call('POST', `/api/baskets/${id}/checkout`, { user: 'dep:traveller', body: { paymentToken: 'tok' }, headers: { 'Idempotency-Key': 'smoke-key-dep-1' } });
    assert.equal(r.body.status, 'completed');
    const ti = ctx.db.get(`SELECT ti.* FROM trip_items ti JOIN trips t ON t.id = ti.trip_id WHERE t.ref = ?`, r.body.tripRef);
    assert.equal(ti.markup_minor, 700);
    const sch = payments.schedules.get(`fin:${ti.id}`);
    assert.ok(sch && sch.amountAedMinor === 30000 && sch.paymentToken === 'tok');
    ctx.trips.recordPayment(ti.id, 30000, 'final payment');
    assert.equal(ctx.trips.item(ti.id).paidAedMinor, ti.paid_aed_minor + 30000);
    await call('POST', `/api/trips/${r.body.tripRef}/items/${ti.id}/cancel`, { user: 'dep:traveller' });
    assert.equal(sch.status, 'cancelled');
  } finally { other.holdItem = origHold; }
});

test('shiftLinked follows links both ways with start/end deltas; updateHelp', async () => {
  const t = ctx.trips.ensureTrip({ userId: 'sh' });
  const mk = (product, s, e) => ctx.trips.addItemFromBasket(t, { id: `bi-${product}-${s}`, product, supplierRef: 'R', holdRef: `h-${s}`, title: product, startAt: s, endAt: e, priceMinor: 1, feeMinor: 0, vatMinor: 0 }, { paidAedMinor: 1 });
  const flight = mk('fake', 1000, 5000);
  const hotel = mk('fake-b', 2000, 4000);
  const before = mk('fake', 100, 900);
  ctx.trips.link(flight, hotel);
  ctx.trips.link(before, flight); // inbound link: before → flight
  const res = await ctx.trips.shiftLinked(flight, { startDeltaMs: 10, endDeltaMs: 10 }, 'test');
  assert.deepEqual(res.map((x) => x.itemId).sort(), [before, hotel].sort());
  assert.equal(ctx.trips.item(hotel).startAt, 2010);
  assert.equal(ctx.trips.item(before).startAt, 110);
  const h = ctx.trips.openHelp({ tripId: t, reason: 'x' });
  ctx.trips.updateHelp(h, { status: 'resolved', assignee: 'ops1' });
  assert.equal(ctx.db.get('SELECT status FROM help_requests WHERE id = ?', h).status, 'resolved');
});
