// OWNED BY AGENT 10 (QA) — end-to-end HTTP journeys, per product and a mixed trip, for a "phone" and a "desktop" client:
// 2-step login → search → basket → checkout → My Trips documents → change → cancel → refund → receipts PDF → live SSE.
// Plus: the SPA pages (/, /ops/, /report/) load and every referenced JS/CSS asset is served and parses.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { bootApp, client, recordMetric, sleep, travellers } from './helpers/app.js';
import { searchPath } from './helpers/queries.js';

const PROFILES = {
  phone: { 'user-agent': 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Mobile/15E148 Safari/604.1',
    'sec-ch-ua-mobile': '?1', 'viewport-width': '390', 'sec-ch-viewport-width': '390', 'x-forwarded-for': '192.0.2.10' },
  desktop: { 'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36',
    'sec-ch-ua-mobile': '?0', 'viewport-width': '1440', 'sec-ch-viewport-width': '1440', 'x-forwarded-for': '192.0.2.20' },
};
const ACCOUNT = { phone: 'traveller@tesoskyway.test', desktop: 'traveller2@tesoskyway.test' };
const DOC_TYPE = { flights: 'e-ticket', hotels: 'hotel-voucher', cars: 'car-voucher', cruises: 'cruise-confirmation' };

let A, metrics = { journeys: [] };
before(async () => { A = await bootApp({ prefix: 'skyway-e2e-', config: { demoMode: true } }); });
after(async () => { recordMetric('e2e', 'journeys', metrics); await A?.close(); });

/** 2-step login with the published demo credentials (GET /api/auth/demo-accounts in demo mode). */
async function login(profile, email) {
  const anon = client(A.base, { headers: PROFILES[profile] });
  const demo = await anon('GET', '/api/auth/demo-accounts');
  assert.equal(demo.status, 200, 'demo accounts listed in demo mode');
  const acc = demo.body.accounts.find((a) => a.email === email);
  const s1 = await anon('POST', '/api/auth/login', { body: { email, password: acc.password } });
  assert.equal(s1.status, 200, s1.text);
  assert.equal(s1.body.mfaRequired, true, 'authenticator step required');
  let s2 = await anon('POST', '/api/auth/login/totp', { body: { ticket: s1.body.ticket, code: acc.totpCode } });
  if (s2.status === 401) s2 = await anon('POST', '/api/auth/login/totp', { body: { ticket: s1.body.ticket, code: acc.totpNextCode } });
  assert.equal(s2.status, 200, `TOTP step: ${s2.text}`);
  return { token: s2.body.token, user: s2.body.user, call: client(A.base, { token: s2.body.token, headers: PROFILES[profile] }) };
}

function sse(token, headers) {
  const ac = new AbortController();
  const events = [];
  const ready = fetch(`${A.base}/api/events/stream?access_token=${encodeURIComponent(token)}`, { signal: ac.signal, headers }).then(async (r) => {
    const reader = r.body.getReader(); const dec = new TextDecoder(); let buf = '';
    (async () => {
      try {
        for (;;) {
          const { value, done } = await reader.read(); if (done) break;
          buf += dec.decode(value, { stream: true });
          let i;
          while ((i = buf.indexOf('\n\n')) >= 0) {
            const c = buf.slice(0, i); buf = buf.slice(i + 2);
            const ev = /^event: (.+)$/m.exec(c)?.[1]; const data = /^data: (.+)$/m.exec(c)?.[1];
            if (ev) events.push({ event: ev, data: data ? JSON.parse(data) : null });
          }
        }
      } catch { /* closed */ }
    })();
  });
  return { events, ready, close: () => ac.abort() };
}

/** Search a product via the public API and turn the first bookable result into basket params. */
async function pickOffer(call, product, i) {
  const p = searchPath(product, i, { offsetDays: 6 + i });
  const r = await call('GET', p);
  assert.equal(r.status, 200, `${product} search: ${r.text.slice(0, 200)}`);
  assert.ok(r.body.results.length > 0, `${product} search has results (${p})`);
  if (product === 'flights') {
    const o = r.body.results.find((x) => x.seatsLeft > 0) || r.body.results[0];
    assert.ok(o.holdParams?.flightIds?.length, 'flight result carries holdParams');
    // seat map is served for the chosen flight
    const sm = await call('GET', `/api/flights/${encodeURIComponent(o.holdParams.flightIds[0])}/seatmap`);
    assert.equal(sm.status, 200, 'seat map');
    return { params: o.holdParams, pax: o.holdParams.passengers || 1 };
  }
  if (product === 'hotels') {
    const q = new URL(`http://x${p}`).searchParams;
    for (const h of r.body.results) {
      const d = await call('GET', `/api/hotels/${h.hotelId}?checkIn=${q.get('checkIn')}&checkOut=${q.get('checkOut')}&guests=2`);
      const opt = d.body?.rooms?.find((x) => x.available)?.options?.find((o) => o.ratePlan === 'flex') || d.body?.rooms?.find((x) => x.available)?.options?.[0];
      if (opt) return { params: opt.holdParams, pax: 2 };
    }
    assert.fail('no bookable hotel room');
  }
  if (product === 'cars') {
    const o = r.body.results.find((x) => x.carsLeft > 0) || r.body.results[0];
    return { params: { offerId: o.offerId, driverAge: 35, extras: ['gps'] }, pax: 1 };
  }
  if (product === 'cruises') {
    for (const s of r.body.results.filter((x) => !x.soldOut)) {
      const dp = await call('GET', `/api/cruises/sailings/${s.sailingId}/deckplan?guests=2`);
      for (const d of dp.body?.decks || []) {
        const c = d.cabins.find((x) => x.state === 'free' && x.fitsGuests);
        if (c) return { params: { sailingId: s.sailingId, cabinId: c.cabinId, guests: 2 }, pax: 2 };
      }
    }
    assert.fail('no free cruise cabin');
  }
  throw new Error(product);
}

async function waitEvent(stream, pred, ms = 5000) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) { const e = stream.events.find(pred); if (e) return e; await sleep(50); }
  return null;
}

/** One complete journey for a list of products. */
async function journey(profile, sess, stream, products, tag) {
  const { call } = sess;
  const rec = { profile, products: products.join('+'), steps: [] };
  const step = (s) => rec.steps.push(s);
  const tok = await call('POST', '/api/payments/tokenize', { body: { cardNumber: '4242424242424242', expMonth: 12, expYear: new Date().getUTCFullYear() + 2, cvc: '123', holder: sess.user.name } });
  assert.equal(tok.status, 201); step('tokenize');
  const bk = await call('POST', '/api/baskets', { body: { currency: profile === 'phone' ? 'AED' : 'USD' } });
  assert.equal(bk.status, 201); step('basket');
  let maxPax = 1, flightItemId = null;
  for (const [k, product] of products.entries()) {
    const o = await pickOffer(call, product, k + (profile === 'phone' ? 0 : 3));
    maxPax = Math.max(maxPax, o.pax);
    const linked = (product === 'hotels' || product === 'cars') && flightItemId ? { linkedToItemId: flightItemId } : {};
    const add = await call('POST', `/api/baskets/${bk.body.id}/items`, { body: { product, params: o.params, clientRequestId: `${tag}-${product}`, ...linked } });
    assert.equal(add.status, 201, `${product} add: ${add.text.slice(0, 300)}`);
    if (product === 'flights') flightItemId = add.body.item.id;
    step(`search+hold:${product}`);
  }
  const view = (await call('GET', `/api/baskets/${bk.body.id}`)).body;
  assert.equal(view.items.filter((i) => i.status === 'held').length, products.length);
  assert.ok(view.totals.aed.totalMinor === view.totals.aed.subtotalMinor + view.totals.aed.feesMinor + view.totals.aed.vatMinor - (view.totals.aed.discountMinor || 0), 'one total = items + fees + VAT');
  const left = view.expiresAt - view.serverTime;
  assert.ok(left > 14 * 60_000 && left <= 15 * 60_000, `15-minute countdown (${Math.round(left / 1000)} s)`);
  step('basket-view');

  const co = await call('POST', `/api/baskets/${bk.body.id}/checkout`, { headers: { 'Idempotency-Key': `e2e-${tag}-${bk.body.id}` },
    body: { paymentToken: tok.body.token, travellers: travellers(maxPax, { passportPrefix: 'E2', licence: 'E2E-LIC-0001' }), onPartialFailure: 'ask' } });
  assert.equal(co.status, 200, co.text.slice(0, 300));
  assert.equal(co.body.status, 'completed', `checkout completed: ${co.text.slice(0, 400)}`);
  assert.equal(co.body.currency, view.currency, 'charged in the basket currency');
  step('checkout');
  const live = await waitEvent(stream, (e) => e.event === 'booking' && e.data?.checkoutId === co.body.id && e.data?.status === 'completed');
  assert.ok(live, 'booking status arrived live over SSE');
  const liveNote = await waitEvent(stream, (e) => e.event === 'notification' && e.data?.kind === 'booking.confirmed' && e.data?.data?.tripRef === co.body.tripRef);
  assert.ok(liveNote, 'confirmation notification arrived live over SSE');
  step('sse');

  // My Trips + itinerary documents
  const list = (await call('GET', '/api/trips')).body.trips;
  assert.ok(list.some((t) => t.ref === co.body.tripRef), 'trip listed in My Trips');
  const trip = (await call('GET', `/api/trips/${co.body.tripRef}`)).body;
  assert.equal(trip.items.length, products.length, 'one itinerary with every item');
  for (const it of trip.items) {
    const doc = it.documents.find((d) => d.type === DOC_TYPE[it.product]);
    assert.ok(doc, `${it.product}: ${DOC_TYPE[it.product]} issued`);
    assert.ok(doc.number, `${it.product}: document number`);
  }
  if (products.includes('flights') && products.includes('hotels')) {
    assert.ok(A.ctx.db.get('SELECT 1 FROM trip_item_links l JOIN trip_items a ON a.id = l.from_item_id WHERE a.trip_id = (SELECT id FROM trips WHERE ref = ?)', trip.ref), 'hotel/car linked to the flight');
  }
  step('itinerary');

  // receipt + PDF
  const rc = (await call('GET', '/api/payments/receipts')).body.receipts;
  const receipt = rc.find((r) => JSON.stringify(r).includes(co.body.chargeId) || r.checkoutId === co.body.id) || rc[0];
  assert.ok(receipt, 'in-app receipt for the payment');
  const pdf = await call('GET', `/api/payments/receipts/${receipt.id}.pdf`);
  assert.equal(pdf.status, 200);
  assert.match(String(pdf.headers.get('content-type')), /application\/pdf/);
  assert.equal(pdf.buf.subarray(0, 5).toString('latin1'), '%PDF-', 'valid PDF');
  step('receipt-pdf');

  // change: traveller asks for a change (help queue) and the consultant charges a change fee once (double-tapped)
  const target = trip.items[0];
  const help = await call('POST', `/api/trips/${trip.ref}/help`, { body: { reason: '[Change] please move my dates by one day', itemId: target.id } });
  assert.equal(help.status, 201, 'change request queued for a consultant');
  // (single-item trips: the change fee + cancel of the same item is covered by its own test below — BUG-002)
  if (trip.items.length > 1) {
  const adjKey = `e2e-adj-${tag}-${target.id}`;
  const adj = await Promise.all([1, 2].map(() => call('POST', '/api/payments/adjustments', { headers: { 'Idempotency-Key': adjKey }, body: { tripRef: trip.ref, itemId: target.id, kind: 'change_fee', amountAedMinor: 5000 } })));
  assert.ok(adj.every((a) => a.status === 201), `change fee charged (${adj.map((a) => `${a.status} ${a.text.slice(0, 80)}`)})`);
  const adjCaptures = A.ctx.db.get(`SELECT COUNT(*) n FROM pay_charges WHERE idempotency_key LIKE ? AND status = 'succeeded'`, `%${adjKey}%`).n;
  assert.equal(adjCaptures, 1, 'double-tapped change fee charged once');
  }
  step('change');

  // cancel the last item → refund (per product rules) and refund receipt
  const victim = trip.items[trip.items.length - 1];
  const cancel = await call('POST', `/api/trips/${trip.ref}/items/${victim.id}/cancel`);
  assert.equal(cancel.status, 200, `cancel ${victim.product} (paidAed ${victim.paidAedMinor}, ${trip.currency}, items ${trip.items.length}): ${cancel.text.slice(0, 300)}`);
  const after = cancel.body.items.find((i) => i.id === victim.id);
  assert.ok(['cancelled', 'refunded'].includes(after.status), `cancelled (${after.status})`);
  const refundNote = await waitEvent(stream, (e) => e.event === 'notification' && (e.data?.data?.itemId === victim.id), 3000);
  assert.ok(refundNote, 'cancellation/refund notification live');
  const stockGone = A.ctx.db.get('SELECT status FROM trip_items WHERE id = ?', victim.id).status;
  assert.ok(['cancelled', 'refunded'].includes(stockGone));
  step(`cancel:${victim.product}:${after.status}`);
  rec.tripRef = trip.ref; rec.ok = true;
  metrics.journeys.push(rec);
  return { trip, checkout: co.body };
}

for (const profile of Object.keys(PROFILES)) {
  test(`${profile}: per-product journeys (flights, hotels, cars, cruises) + mixed trip`, { timeout: 90_000 }, async () => {
    const sess = await login(profile, ACCOUNT[profile]);
    const me = await sess.call('GET', '/api/auth/me');
    assert.equal(me.status, 200);
    const stream = sse(sess.token, PROFILES[profile]);
    await stream.ready; await sleep(50);
    try {
      for (const p of ['flights', 'hotels', 'cars', 'cruises']) await journey(profile, sess, stream, [p], `${profile}-${p}`);
      await journey(profile, sess, stream, ['flights', 'hotels', 'cars', 'cruises'], `${profile}-mixed`);
      const notes = (await sess.call('GET', '/api/notifications')).body;
      assert.ok(notes.notifications.length >= 5, 'notifications panel populated');
      const rd = await sess.call('POST', '/api/notifications/read-all');
      assert.equal(rd.status, 200);
      assert.equal((await sess.call('GET', '/api/notifications')).body.unread, 0, 'mark all read');
      const lo = await sess.call('POST', '/api/auth/logout');
      assert.ok([200, 204].includes(lo.status));
      assert.equal((await sess.call('GET', '/api/auth/me')).status, 401, 'session revoked on logout');
    } finally { stream.close(); }
  });
}

test('cancel after a change fee refunds correctly in every currency (no stuck "cancelling" item)', async () => {
  const sess = await login('desktop', ACCOUNT.desktop);
  const out = [];
  for (const currency of ['AED', 'USD', 'EUR', 'GBP']) {
    const s = A.plugins.cruises.testkit.createScenarioSailing(A.ctx, { cabins: 1, departInDays: 150 });
    const tok = (await sess.call('POST', '/api/payments/tokenize', { body: { cardNumber: '4242424242424242', expMonth: 12, expYear: new Date().getUTCFullYear() + 2, cvc: '123' } })).body.token;
    const b = (await sess.call('POST', '/api/baskets', { body: { currency } })).body.id;
    await sess.call('POST', `/api/baskets/${b}/items`, { body: { product: 'cruises', params: { sailingId: s.sailingId, cabinId: s.cabinIds[0], guests: 2 } } });
    const co = await sess.call('POST', `/api/baskets/${b}/checkout`, { headers: { 'Idempotency-Key': `e2e-cf-${b}` }, body: { paymentToken: tok, travellers: travellers(2) } });
    assert.equal(co.body.status, 'completed');
    const it = (await sess.call('GET', `/api/trips/${co.body.tripRef}`)).body.items[0];
    const adj = await sess.call('POST', '/api/payments/adjustments', { headers: { 'Idempotency-Key': `e2e-cf-adj-${b}` }, body: { tripRef: co.body.tripRef, itemId: it.id, kind: 'change_fee', amountAedMinor: 5000 } });
    assert.equal(adj.status, 201);
    const c = await sess.call('POST', `/api/trips/${co.body.tripRef}/items/${it.id}/cancel`);
    const st = A.ctx.db.get('SELECT status FROM trip_items WHERE id = ?', it.id).status;
    out.push({ currency, cancel: c.status, itemStatus: st, error: c.body?.error?.code });
  }
  metrics.cancelAfterChangeFee = out;
  const bad = out.filter((o) => o.cancel !== 200 || !['cancelled', 'refunded'].includes(o.itemStatus));
  assert.deepEqual(bad, [], 'cancel after a change fee must refund and finish the cancellation in every currency');
});

test('one-tap refund after a supplier cancellation (journey continues in My Trips)', async () => {
  const sess = await login('phone', ACCOUNT.phone);
  const ops = await login('desktop', 'ops@tesoskyway.test');
  const s1 = A.plugins.cruises.testkit.createScenarioSailing(A.ctx, { cabins: 1, departInDays: 240, routeCode: 'AG7' });
  const tok = (await sess.call('POST', '/api/payments/tokenize', { body: { cardNumber: '4242424242424242', expMonth: 12, expYear: new Date().getUTCFullYear() + 2, cvc: '123' } })).body.token;
  const b = (await sess.call('POST', '/api/baskets', { body: {} })).body.id;
  await sess.call('POST', `/api/baskets/${b}/items`, { body: { product: 'cruises', params: { sailingId: s1.sailingId, cabinId: s1.cabinIds[0], guests: 2 } } });
  const co = await sess.call('POST', `/api/baskets/${b}/checkout`, { headers: { 'Idempotency-Key': `e2e-refund-${b}` }, body: { paymentToken: tok, travellers: travellers(2) } });
  assert.equal(co.body.status, 'completed');
  const rep = await ops.call('POST', '/api/disruptions', { body: { product: 'cruises', kind: 'change', resource: { sailingId: s1.sailingId }, details: { changes: [{ day: 3, portCode: null }] } } });
  assert.equal(rep.status, 202);
  await A.ctx.jobs.drain({ timeoutMs: 10_000 });
  const trip = (await sess.call('GET', `/api/trips/${co.body.tripRef}`)).body;
  const it = trip.items[0];
  if (it.status === 'refund_offered') {
    const r = await sess.call('POST', `/api/trips/${trip.ref}/items/${it.id}/refund`);
    assert.equal(r.status, 200);
    assert.equal(r.body.items[0].status, 'refunded');
  } else {
    assert.ok(['rebooked', 'needs_human'].includes(it.status), `disruption outcome visible in My Trips (${it.status})`);
  }
});

// ---------------------------------------------------------------- SPA pages and assets
async function crawl(page) {
  const call = client(A.base);
  const html = await call('GET', page, { headers: { accept: 'text/html' } });
  assert.equal(html.status, 200, `${page} served`);
  assert.match(html.text, /<html/i);
  const base = new URL(page, 'http://x');
  const refs = new Set();
  for (const m of html.text.matchAll(/<(?:script[^>]+src|link[^>]+href)=["']([^"']+)["']/gi)) {
    if (/^(https?:)?\/\//.test(m[1]) || m[1].startsWith('data:')) continue;
    refs.add(new URL(m[1], base).pathname);
  }
  const seen = new Map();
  const queue = [...refs];
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'skyway-assets-'));
  while (queue.length) {
    const p = queue.shift();
    if (seen.has(p)) continue;
    const r = await call('GET', p);
    seen.set(p, r.status);
    if (r.status !== 200) continue;
    if (p.endsWith('.js') || p.endsWith('.mjs')) {
      const f = path.join(tmp, `${seen.size}.mjs`);
      fs.writeFileSync(f, r.text);
      try { execFileSync(process.execPath, ['--check', f], { stdio: 'pipe' }); } catch (e) { seen.set(p, `syntax error: ${String(e.stderr).split('\n').slice(0, 5).join(' ')}`); }
      const code = r.text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
      for (const m of code.matchAll(/(?:import|export)\s[^'"`;]*?from\s*['"]([^'"]+)['"]|import\s*\(\s*['"]([^'"]+)['"]\s*\)|import\s+['"]([^'"]+)['"]/g)) {
        const spec = m[1] || m[2] || m[3];
        if (spec.startsWith('.') || spec.startsWith('/')) queue.push(new URL(spec, new URL(p, 'http://x')).pathname);
      }
    }
    if (p.endsWith('.css')) {
      for (const m of r.text.matchAll(/@import\s+(?:url\()?['"]?([^'")]+)['"]?\)?|url\(\s*['"]?([^'")]+\.(?:css|woff2?|svg|png))['"]?\s*\)/g)) {
        const spec = m[1] || m[2];
        if (!/^(https?:|data:)/.test(spec)) queue.push(new URL(spec, new URL(p, 'http://x')).pathname);
      }
    }
  }
  return { page, assets: Object.fromEntries(seen) };
}

test('SPA pages / , /ops/ , /report/ load; every referenced JS/CSS asset is served (200) and every JS file parses', async () => {
  const results = [];
  for (const page of ['/', '/ops/', '/report/']) results.push(await crawl(page));
  metrics.assets = results.map((r) => ({ page: r.page, count: Object.keys(r.assets).length, bad: Object.entries(r.assets).filter(([, s]) => s !== 200) }));
  for (const r of results) {
    assert.ok(Object.keys(r.assets).length > 0, `${r.page} references assets`);
    const bad = Object.entries(r.assets).filter(([, s]) => s !== 200);
    assert.deepEqual(bad, [], `${r.page}: broken assets`);
  }
  // results.json for the report page is served (may be empty before the first run-all)
  const rj = await client(A.base)('GET', '/report/results.json');
  assert.ok([200, 404].includes(rj.status));
});
