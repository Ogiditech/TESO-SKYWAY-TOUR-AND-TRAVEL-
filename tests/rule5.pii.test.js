// OWNED BY AGENT 10 (QA) — HARD RULE 5: passport, driving licence and card details are encrypted, never in logs or
// error messages, and visible only to people who need them (owner, consultant/ops; never other travellers or finance).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { bootApp, makeUser, client, travellers, recordMetric, sleep, DAY } from './helpers/app.js';
import { demoTotp } from '../src/security/index.js';

// Known secrets used in the journeys (distinctive so a hit can only be a leak).
const PII = {
  passportA: 'ZK4719386', passportA2: 'ZK4719387', passportB: 'YQ8820174', licence: 'DLQA88213947',
  card: '5555555555554444', card2: '4000056655665556', cardSpaced: '5555 5555 5555 4444', badCard: '4111111111111112',
};
const NEEDLES = [PII.passportA, PII.passportA2, PII.passportB, PII.licence, PII.card, PII.card2, PII.cardSpaced, PII.badCard];

let A, captured = '', restoreOut, metrics = {};
const errorBodies = [];

function captureStdio() {
  const ow = process.stdout.write.bind(process.stdout);
  const ew = process.stderr.write.bind(process.stderr);
  process.stdout.write = (c, ...r) => { captured += String(c); return ow(c, ...r); };
  process.stderr.write = (c, ...r) => { captured += String(c); return ew(c, ...r); };
  return () => { process.stdout.write = ow; process.stderr.write = ew; };
}

/** client that remembers every error response body (to prove none echoes PII) */
function watched(token) {
  const call = client(A.base, { token });
  return async (...args) => {
    const r = await call(...args);
    if (r.status >= 400) errorBodies.push({ status: r.status, path: args[1], text: r.text });
    return r;
  };
}

let travA, travB, consultant, finance, opsU, tripA, tripB;

before(async () => {
  restoreOut = captureStdio();
  A = await bootApp({ prefix: 'skyway-r5-', config: { logLevel: 'debug' } });
  const { ctx, plugins } = A;
  travA = await makeUser(ctx); travB = await makeUser(ctx);
  consultant = await makeUser(ctx, 'consultant'); finance = await makeUser(ctx, 'finance'); opsU = await makeUser(ctx, 'ops');

  // ---- journey A: flight + car + cruise, card typed in, passports + licence
  const ca = watched(travA.token);
  const tok = await ca('POST', '/api/payments/tokenize', { body: { cardNumber: PII.cardSpaced, expMonth: 11, expYear: new Date().getUTCFullYear() + 2, cvc: '123', holder: 'Tara Traveller' } });
  assert.equal(tok.status, 201, tok.text);
  assert.ok(!tok.text.includes(PII.card) && !tok.text.includes(PII.cardSpaced), 'tokenize response has no PAN');
  const fid = plugins.flights.testkit.createScenarioFlight(ctx, { seats: 10 });
  const br = plugins.cars.testkit.createScenarioBranch(ctx, { cars: 3 });
  const sail = plugins.cruises.testkit.createScenarioSailing(ctx, { cabins: 2 });
  const b = (await ca('POST', '/api/baskets', { body: {} })).body.id;
  const fl = (await ca('POST', `/api/baskets/${b}/items`, { body: { product: 'flights', params: { flightIds: [fid], passengers: 2 } } })).body.item;
  const pick = ctx.now() + 8 * DAY;
  await ca('POST', `/api/baskets/${b}/items`, { body: { product: 'cars', params: { branchId: br.branchId, group: 'economy', pickUpAt: new Date(pick).toISOString(), dropOffAt: new Date(pick + 2 * DAY).toISOString(), driverAge: 40 }, linkedToItemId: fl.id } });
  await ca('POST', `/api/baskets/${b}/items`, { body: { product: 'cruises', params: plugins.cruises.testkit.holdParams(sail.sailingId, sail.cabinIds[0], 2) } });
  const tv = [
    { type: 'adult', firstName: 'Tara', lastName: 'Traveller', dob: '1990-01-01', nationality: 'AE', passportNumber: PII.passportA, passportExpiry: '2036-01-01', licenceNumber: PII.licence },
    { type: 'adult', firstName: 'Tim', lastName: 'Traveller', dob: '1991-02-02', nationality: 'AE', passportNumber: PII.passportA2, passportExpiry: '2036-01-01' },
  ];
  // first a checkout attempt that fails validation (cruise passport must be valid 6 months after sailing) → error must not echo PII
  const bad = await ca('POST', `/api/baskets/${b}/checkout`, { headers: { 'Idempotency-Key': `r5-bad-${b}` }, body: { paymentToken: tok.body.token, travellers: [{ ...tv[0], passportExpiry: '2026-12-31' }, tv[1]] } });
  assert.equal(bad.status, 400, 'invalid passport expiry rejected');
  const co = await ca('POST', `/api/baskets/${b}/checkout`, { headers: { 'Idempotency-Key': `r5-ok-${b}` }, body: { paymentToken: tok.body.token, travellers: tv, onPartialFailure: 'release_all' } });
  assert.equal(co.body.status, 'completed', co.text);
  tripA = co.body.tripRef;
  assert.ok(!co.text.includes(PII.passportA), 'checkout response has no passport');

  // ---- journey B: hotel for traveller B (paid with a second card)
  const cb = watched(travB.token);
  const tokB = await cb('POST', '/api/payments/tokenize', { body: { cardNumber: PII.card2, expMonth: 3, expYear: new Date().getUTCFullYear() + 4, cvc: '456', holder: 'Tom Traveller' } });
  const h = plugins.hotels.testkit.createScenarioHotel(ctx, { rooms: 3 });
  const b2 = (await cb('POST', '/api/baskets', { body: {} })).body.id;
  await cb('POST', `/api/baskets/${b2}/items`, { body: { product: 'hotels', params: h.params({ nights: 2 }) } });
  const co2 = await cb('POST', `/api/baskets/${b2}/checkout`, { headers: { 'Idempotency-Key': `r5-b-${b2}` }, body: { paymentToken: tokB.body.token, travellers: [{ firstName: 'Tom', lastName: 'Traveller', passportNumber: PII.passportB, passportExpiry: '2034-05-05' }] } });
  assert.equal(co2.body.status, 'completed', co2.text);
  tripB = co2.body.tripRef;

  // ---- hostile / error inputs carrying PII
  await ca('POST', '/api/payments/tokenize', { body: { cardNumber: PII.badCard, expMonth: 1, expYear: 2030, cvc: '999' } }); // bad Luhn
  await ca('POST', '/api/payments/tokenize', { body: { cardNumber: PII.card, expMonth: 13, expYear: 2030, cvc: '1' } });      // bad expiry/cvc
  await ca('GET', `/api/trips/${PII.passportA}`);                                                                             // PII in a URL
  await ca('POST', `/api/baskets/${b}/checkout`, { headers: { 'Idempotency-Key': `r5-ok-${b}` }, body: { paymentToken: tok.body.token, travellers: [{ passportNumber: PII.passportB }] } }); // key reuse
  const raw = await fetch(`${A.base}/api/baskets/${b2}/checkout`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${travB.token}` }, body: `{"travellers":[{"passportNumber":"${PII.passportB}"` });
  errorBodies.push({ status: raw.status, path: 'malformed json', text: await raw.text() });
  ctx.logger.info('qa probe: traveller saved', { traveller: { passportNumber: PII.passportA, licenceNumber: PII.licence }, card: PII.card });
  ctx.logger.error('qa probe: free text', { note: `passport ${PII.passportB} card ${PII.cardSpaced}` });
  await sleep(300); // let the log stream flush
});

after(async () => { restoreOut?.(); recordMetric('rule5', 'pii', metrics); await A?.close(); });

test('stored traveller passport and licence numbers are AES-GCM envelopes; card numbers never stored (token + last4 only)', () => {
  const db = A.ctx.db;
  const rows = db.all('SELECT passport_enc, licence_enc FROM trip_travellers');
  assert.ok(rows.length >= 3);
  for (const r of rows) {
    if (r.passport_enc) assert.match(r.passport_enc, /^v1:/, 'passport encrypted (v1 envelope)');
    if (r.licence_enc) assert.match(r.licence_enc, /^v1:/, 'licence encrypted (v1 envelope)');
  }
  const tokRows = db.all('SELECT * FROM pay_tokens');
  assert.ok(tokRows.length >= 2);
  for (const t of tokRows) assert.ok(String(t.last4).length === 4);
  metrics.encrypted = { travellerRows: rows.length, tokens: tokRows.length };
});

test('scan EVERY column of EVERY table in the SQLite DB for plaintext passport / licence / card numbers → none', () => {
  const db = A.ctx.db;
  const tables = db.all(`SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'`).map((t) => t.name);
  const hits = [];
  let cells = 0;
  for (const t of tables) {
    const cols = db.all(`PRAGMA table_info("${t}")`).map((c) => c.name);
    const n = db.get(`SELECT COUNT(*) n FROM "${t}"`).n;
    cells += n * cols.length;
    for (const c of cols) {
      for (const needle of NEEDLES) {
        const k = db.get(`SELECT COUNT(*) n FROM "${t}" WHERE instr(CAST("${c}" AS TEXT), ?) > 0`, needle).n;
        if (k) hits.push(`${t}.${c} contains ${needle.slice(0, 2)}…`);
      }
    }
  }
  metrics.dbScan = { tables: tables.length, cellsScanned: cells, needles: NEEDLES.length, hits: hits.length };
  assert.deepEqual(hits, [], 'no plaintext PII in any DB column');
});

test('scan the raw DB file and WAL bytes → no plaintext PII', () => {
  const files = [A.dbPath, `${A.dbPath}-wal`].filter((f) => fs.existsSync(f));
  const hits = [];
  let bytes = 0;
  for (const f of files) {
    const buf = fs.readFileSync(f);
    bytes += buf.length;
    for (const n of NEEDLES) {
      if (buf.indexOf(Buffer.from(n, 'utf8')) >= 0) hits.push(`${path.basename(f)}: ${n.slice(0, 2)}…`);
      if (buf.indexOf(Buffer.from(n, 'utf16le')) >= 0) hits.push(`${path.basename(f)} (utf16): ${n.slice(0, 2)}…`);
    }
  }
  metrics.fileScan = { files: files.map((f) => path.basename(f)), bytes, hits: hits.length };
  assert.ok(bytes > 0);
  assert.deepEqual(hits, [], 'no plaintext PII in DB/WAL bytes');
});

test('scan data/logs/*.log and captured stdout/stderr → no plaintext PII', () => {
  const dir = path.join(A.dataDir, 'logs');
  const logs = fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => f.endsWith('.log')) : [];
  assert.ok(logs.length >= 1, 'log file exists');
  const hits = [];
  let size = 0;
  for (const f of logs) {
    const text = fs.readFileSync(path.join(dir, f), 'utf8');
    size += text.length;
    for (const n of NEEDLES) if (text.includes(n)) hits.push(`${f}: ${n.slice(0, 2)}…`);
  }
  assert.ok(size > 0, 'logs were written during the journeys');
  for (const n of NEEDLES) if (captured.includes(n)) hits.push(`stdout/stderr: ${n.slice(0, 2)}…`);
  metrics.logScan = { files: logs, bytes: size, stdoutBytes: captured.length, hits: hits.length };
  assert.deepEqual(hits, [], 'no plaintext PII in logs');
  // and the project's own live log, if present (dev server on :3000)
});

test('error responses never echo PII', () => {
  assert.ok(errorBodies.length >= 5, `error responses collected (${errorBodies.length})`);
  const leaks = errorBodies.filter((e) => NEEDLES.some((n) => e.text.includes(n)));
  metrics.errorEcho = { errorsChecked: errorBodies.length, leaks: leaks.length, leakPaths: leaks.map((l) => `${l.status} ${l.path}`) };
  assert.deepEqual(leaks.map((l) => `${l.status} ${l.path}`), [], 'no error body contains a passport/licence/card number');
});

test('traveller A cannot read traveller B\'s trip or PII (403/404); B can read own', async () => {
  const ca = client(A.base, { token: travA.token });
  const cb = client(A.base, { token: travB.token });
  const r1 = await ca('GET', `/api/trips/${tripB}/travellers`);
  assert.equal(r1.status, 403, 'A → B PII forbidden');
  const r2 = await ca('GET', `/api/trips/${tripB}`);
  assert.ok([403, 404].includes(r2.status), `A → B itinerary refused (${r2.status})`);
  const anon = await client(A.base)('GET', `/api/trips/${tripB}/travellers`);
  assert.equal(anon.status, 401, 'anonymous refused');
  const own = await cb('GET', `/api/trips/${tripB}/travellers`);
  assert.equal(own.status, 200);
  assert.equal(own.body.travellers[0].passportNumber, PII.passportB, 'owner sees own decrypted passport');
  assert.equal(own.headers.get('cache-control'), 'no-store');
  metrics.rbac = { travellerToOther: r1.status, travellerToOtherItinerary: r2.status, anonymous: anon.status, owner: own.status };
});

test('consultant can read traveller PII and the view is audited in sec_audit; finance cannot read passports', async () => {
  const before = A.ctx.db.get(`SELECT COUNT(*) n FROM sec_audit WHERE actor_id = ?`, consultant.id).n;
  const cc = client(A.base, { token: consultant.token });
  const r = await cc('GET', `/api/trips/${tripA}/travellers`);
  assert.equal(r.status, 200);
  assert.equal(r.body.travellers.find((t) => t.firstName === 'Tara').passportNumber, PII.passportA);
  assert.equal(r.body.travellers.find((t) => t.firstName === 'Tara').licenceNumber, PII.licence);
  const audit = A.ctx.db.all(`SELECT * FROM sec_audit WHERE actor_id = ? ORDER BY rowid DESC`, consultant.id);
  assert.ok(audit.length > before, 'audit row written');
  assert.equal(audit[0].subject_user_id, travA.id, 'audit names whose data was viewed');
  assert.ok(String(audit[0].action).includes('pii'), `audit action (${audit[0].action})`);
  const auditJson = JSON.stringify(audit);
  assert.ok(!NEEDLES.some((n) => auditJson.includes(n)), 'audit row itself has no PII');

  const fc = client(A.base, { token: finance.token });
  const f = await fc('GET', `/api/trips/${tripA}/travellers`);
  assert.equal(f.status, 403, 'finance cannot read passports');
  const fi = await fc('GET', `/api/trips/${tripA}`);
  if (fi.status === 200) assert.ok(!NEEDLES.some((n) => fi.text.includes(n)), 'itinerary shown to finance carries no PII');
  const oc = client(A.base, { token: opsU.token });
  const it = await oc('GET', `/api/trips/${tripA}`);
  if (it.status === 200) assert.ok(!NEEDLES.some((n) => it.text.includes(n)), 'itinerary (non-PII endpoint) carries no passport/licence numbers');
  // traveller can see the audit trail about themselves
  const own = await client(A.base, { token: travA.token })('GET', `/api/auth/audit?subjectUserId=${travA.id}`);
  assert.equal(own.status, 200);
  assert.ok(own.body.entries.some((e) => String(e.actorId ?? e.actor_id) === consultant.id), 'traveller sees who viewed their data');
  metrics.staff = { consultant: r.status, audited: true, finance: f.status, financeItinerary: fi.status, opsItinerary: it.status };
});

test('notifications, receipts and PDFs for the traveller contain no card or passport numbers', async () => {
  const ca = client(A.base, { token: travA.token });
  const n = await ca('GET', '/api/notifications');
  const rc = await ca('GET', '/api/payments/receipts');
  assert.equal(rc.status, 200);
  const blobs = [n.text, rc.text];
  const first = rc.body.receipts?.[0];
  if (first) {
    const pdf = await ca('GET', `/api/payments/receipts/${first.id}.pdf`);
    assert.equal(pdf.status, 200);
    blobs.push(pdf.buf.toString('latin1'));
  }
  for (const b of blobs) for (const x of NEEDLES) assert.ok(!b.includes(x), 'no PII in notifications/receipts');
});

test('2-step login: password alone never yields a session; wrong code rejected; account locks after repeated failures', async () => {
  const call = client(A.base);
  const email = 'traveller@tesoskyway.test';
  const s1 = await call('POST', '/api/auth/login', { body: { email, password: 'Traveller#Demo2026' }, headers: { 'x-forwarded-for': '198.51.100.9' } });
  assert.equal(s1.status, 200, s1.text);
  assert.equal(s1.body.mfaRequired, true, 'second step required');
  assert.ok(!s1.body.token, 'no session after the password step');
  const bad = await call('POST', '/api/auth/login/totp', { body: { ticket: s1.body.ticket, code: '000000' }, headers: { 'x-forwarded-for': '198.51.100.9' } });
  assert.equal(bad.status, 401);
  const code = demoTotp(email).code;
  const ok = await call('POST', '/api/auth/login/totp', { body: { ticket: s1.body.ticket, code }, headers: { 'x-forwarded-for': '198.51.100.9' } });
  assert.equal(ok.status, 200, ok.text);
  assert.ok(ok.body.token, 'session after TOTP');
  const me = await client(A.base, { token: ok.body.token })('GET', '/api/auth/me');
  assert.equal(me.status, 200);
  // lockout / rate limit on brute force
  const statuses = [];
  for (let i = 0; i < 12; i++) statuses.push((await call('POST', '/api/auth/login', { body: { email: 'traveller2@tesoskyway.test', password: `wrong-${i}` }, headers: { 'x-forwarded-for': '198.51.100.10' } })).status);
  assert.ok(statuses.some((s) => s === 423 || s === 429), `brute force is stopped (statuses ${statuses.join(',')})`);
  metrics.login = { passwordOnlySession: false, wrongCode: bad.status, bruteForce: statuses.slice(-3) };
});

/** Luhn check for card-number candidates. */
function luhn(d) {
  let sum = 0;
  for (let i = 0; i < d.length; i++) { let n = Number(d[d.length - 1 - i]); if (i % 2) { n *= 2; if (n > 9) n -= 9; } sum += n; }
  return sum % 10 === 0;
}

test('the project\'s live logs (data/logs/*.log of the dev server) contain no card numbers (Luhn-valid 15/16-digit PANs)', () => {
  const dir = path.resolve('data', 'logs');
  const files = fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => f.endsWith('.log')) : [];
  const hits = [];
  let bytes = 0;
  for (const f of files) {
    const text = fs.readFileSync(path.join(dir, f), 'utf8');
    bytes += text.length;
    for (const m of text.matchAll(/(?<![\d.])([3-6](?:[ -]?\d){14,15})(?![\d])/g)) {
      const digits = m[1].replace(/[ -]/g, '');
      if ((digits.length === 15 || digits.length === 16) && luhn(digits)) hits.push(`${f}: ****${digits.slice(-4)}`);
    }
  }
  metrics.liveLogScan = { files, bytes, panHits: hits.length };
  assert.deepEqual(hits.slice(0, 10), [], 'no card numbers in the live logs');
});
