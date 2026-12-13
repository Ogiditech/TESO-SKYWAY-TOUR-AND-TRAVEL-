# Teso Skyway — Architecture

Owner: Agent 1 (Lead Architect). Source of requirements: `docs/BRD.md`.
This document is the contract for the whole team. If code and this document disagree, raise it with Agent 1 —
do not "fix" another agent's files.

---

## 1. Stack (and why)

| Concern | Choice | Notes |
|---|---|---|
| Runtime | Node.js 24 (ES modules, `"type": "module"`) | No build step, no native modules. |
| HTTP API | Express 5 | Async handlers; errors propagate to one error handler. |
| Database | `node:sqlite` `DatabaseSync`, file `data/skyway.db`, WAL mode, `busy_timeout=5000` | Every inventory change runs inside `BEGIN IMMEDIATE` with conditional `UPDATE`s / `UNIQUE` constraints. |
| Search cache | In-process TTL cache with stale-while-revalidate + request coalescing (`src/core/cache.js`) | Plus deadline-bounded supplier fan-out (`src/core/search.js`). |
| Background jobs | SQLite `jobs` table + polling worker, retries with exponential backoff + jitter, dead-letter (`src/core/jobs.js`) | Survives restarts. Recurring sweeps via `jobs.every()`. |
| Live alerts | Server-Sent Events + `notifications` table (`src/core/events.js`) | No mail/SMS. Per-user stream + staff topics. |
| Front end | No-build vanilla JS SPA (ES modules, hash router) in `public/` | en / ar (RTL). One theme CSS. |
| PII crypto | AES-256-GCM (`node:crypto`), key from `SKYWAY_DATA_KEY` env or generated `data/keys/data.key` | Implemented by Security (Agent 8). |
| 2-step login | TOTP (RFC 6238) via `node:crypto` | Security (Agent 8). |
| Tests | `node:test` + `node:assert` | `npm test`. |
| Dependencies | `express` only | Anything else needs Agent 1 approval. |

Run: `npm install && npm start` → http://localhost:3000 (traveller SPA), `/ops/` (staff), `/report/` (hard-rules report).

---

## 2. Directory layout

```
package.json                 Agent 1
ARCHITECTURE.md, TEAM_TASKS.md   Agent 1
src/server.js                Agent 1  – process entry (listen, graceful shutdown)
src/app.js                   Agent 1  – createApp(): db, modules, routers, workers
src/core/                    Agent 1  – shared core (see §4)
  contracts.js   JSDoc typedefs of every interface in this document
  config.js      env-driven config
  db.js          sqlite open, WAL, migrations runner, tx() with BEGIN IMMEDIATE + retry
  ids.js         ids, booking refs
  errors.js      AppError + error codes
  logger.js      central JSON logger with redaction hook
  money.js       AED minor units, FX, service fee, VAT, allocation
  cache.js       TTL + SWR cache
  search.js      deadline-bounded supplier fan-out
  supplierBase.js MockSupplier base class + supplier registry + fault injection
  jobs.js        persistent job queue + worker
  events.js      notifications + SSE
  registry.js    module loader (products, payments, security, ops)
  basket.js      basket service
  booking.js     checkout orchestration
  trips.js       trips / itinerary / linked-item date shifts / cancellations / refund offers
  disruptions.js disruption pipeline
  routes.js      core REST routers
  fallbacks.js   safe defaults used when a module is absent
src/products/<name>/index.js Agents 3–6 – product plugins (auto-loaded)
src/payments/index.js        Agent 7  – payments provider
src/security/index.js        Agent 8  – security module
src/ops/index.js             Agent 9  – ops module (router + pricing hooks)
public/**                    Agent 2  – SPA (except public/ops/**, public/report/**)
public/ops/**                Agent 9  – staff dashboard
public/report/**             Agent 10 – hard-rules report page
tests/**, scripts/loadtest/** Agent 10
data/                        runtime only (db, keys, logs) – never committed, never edited by hand
```

---

## 3. Module system (how nobody edits shared files)

`src/core/registry.js` discovers modules at boot:

* every directory `src/products/*/` with an `index.js` whose default export is a **ProductPlugin** (§5.1);
* `src/payments/index.js` → **PaymentsProvider** (§5.2);
* `src/security/index.js` → **SecurityModule** (§5.3);
* `src/ops/index.js` → **OpsModule** (§5.4).

A missing module is tolerated: the core substitutes the matching object from `src/core/fallbacks.js`
(fallback security = deny all protected routes; fallback payments = refuse to charge; no products = empty search).
A module that throws while loading is logged and treated as absent — one broken module never takes the app down.

`createApp({ modules })` accepts overrides (`{ products: [...], payments, security, ops }`) so tests can inject fakes.

Boot order: open DB → load modules → run core migrations → run each module's `migrations` (ordered, recorded in
`schema_migrations`) → `init(ctx)` of each module → seed every module not yet listed in `module_seeds` (`SEED_ON_START`,
default true; so a module added to an existing DB is seeded on its first boot; `npm run seed` forces all; seeds MUST be idempotent) →
mount routers → start job worker + sweeps.

### 3.1 The context object `ctx`
Every module function receives `ctx` (the same object for the life of the process):

```
ctx = {
  config, db, tx(fn), logger, money, cache, search, jobs, events,
  suppliers,              // supplier registry
  products,               // Map name -> ProductPlugin
  payments, security, ops,
  baskets, booking, trips, disruptions,   // core services
  now(),                  // ms clock (tests may override)
}
```

### 3.2 Table naming rule
Core owns un-prefixed tables (§6). Each module creates only tables with its prefix:
`flt_` flights, `htl_` hotels, `car_` cars, `crz_` cruises, `pay_` payments, `sec_` security, `ops_` ops.
Modules may READ core tables; they WRITE core tables only through core services (`ctx.events.notify`,
`ctx.trips.*`, `ctx.disruptions.*`, `ctx.jobs.enqueue`, ...).
Migration ids must be prefixed by module name (`flights-001-init`).

---

## 4. Conventions

* **Money** is integer minor units (fils; 100 fils = 1 AED). Field names end in `Minor` (`priceMinor`) / `_minor` in SQL.
  All prices are stored in AED. Display/charge currency conversion happens only in `money.js`.
* **Time** is epoch milliseconds (`*_at` INTEGER columns, `*At` JS fields). Dates shown to users are formatted on the client.
* **IDs**: `ids.newId(prefix)` → e.g. `bsk_9f2c…`. Booking refs: `ids.bookingRef()` → 6 uppercase letters/digits without ambiguous chars.
* **Errors**: throw `new AppError(code, message, httpStatus, details)`. JSON error body: `{ error: { code, message, details? } }`.
  Never put PII in `message` or `details`.
* **Auth**: `req.user = { id, role, name }` set by `security.authenticate`. Roles: `traveller`, `consultant`, `ops`, `finance`, `admin`.
* **API style**: JSON, `/api/...`, plural nouns, `POST` for actions. Idempotent actions accept `Idempotency-Key` header.
* **Logs**: only via `ctx.logger` (never `console.log` in server code). The logger redacts before writing.

---

## 5. Interfaces (also as JSDoc in `src/core/contracts.js`)

### 5.1 ProductPlugin — `src/products/<name>/index.js` default export

```js
export default {
  name: 'flights',                 // unique, also the route prefix /api/flights and basket item `product`
  label: { en: 'Flights', ar: 'رحلات' },
  migrations: [{ id: 'flights-001-init', up(db) { db.exec('CREATE TABLE flt_...') } }],
  seed(ctx, { size }) {},          // idempotent; called when the DB is fresh and by `npm run seed`
  init(ctx) {},                    // optional: register suppliers, job handlers, recurring jobs
  routes(router, ctx) {},          // express.Router mounted at /api/<name> (search, details, seat map…)
  suppliers: [],                   // MockSupplier instances (also registered in ctx.suppliers)
  jobs: { 'flights.reprice': async (ctx, payload, job) => {} },   // optional; names MUST be prefixed

  // ---- booking contract used by the core ----
  async holdItem(ctx, { basketId, userId, params, expiresAt, linkedItem }) →
      { holdRef, supplier, priceMinor /*AED, incl. markup*/, title, summary, startAt, endAt, meta? }
  async extendHold(ctx, { item, expiresAt }) → void          // throw HOLD_EXPIRED if the hold is no longer active
  async releaseHold(ctx, { item, reason }) → void             // idempotent; must never throw for an already-released hold
  async confirmItem(ctx, { item, travellers, checkoutId }) →
      { supplierRef, documents: [{ type, number, title, data }], data? }   // idempotent per item.holdRef
  async cancelItem(ctx, { item /* trip_item */, reason }) → { refundableMinor }  // supplier cancel of a confirmed booking
  async handleDisruption(ctx, { event, items /* trip_items of ONE trip */ }) →
      [{ itemId, outcome: 'rebooked'|'refund_offered'|'needs_human', replacement?, message }]
  async listAffected(ctx, event) → tripItemIds[]               // which confirmed trip items an event hits
  async shiftDates(ctx, { item, deltaMs, startDeltaMs, endDeltaMs, reason }) → { startAt, endAt, supplierRef?, data?, documents?, message }
      // optional; for linked items. deltaMs === startDeltaMs (back-compat); use startDeltaMs/endDeltaMs to support a moved
      // return leg (start unchanged, end moved). A returned supplierRef replaces the old one.
  validateTravellers(item, travellers) → void                  // optional; throw VALIDATION (e.g. cruise passport 6-month rule)
  async finalizeItem(ctx, { item, tripId, travellers }) → { documents? }   // optional post-charge step (e-ticket numbers,
                                                               // cruise final-payment schedule); a throw → supplier cancel + auto refund
  testkit: { ... }                                             // optional helpers for QA (stock inspection)
}
```
Notes: `releaseHold` must also release/cancel the supplier-side hold (a confirm may have succeeded at the supplier even
though the core saw a timeout). `cancelItem` receives either a confirmed-but-unpaid basket item (checkout rollback) or a
trip item; both carry `product, holdRef, supplierRef, params, meta|data, priceMinor`.

`replacement = { supplierRef, title, startAt, endAt, data, documents, priceDeltaMinor }` (delta must be ≤ 0 for the
traveller: rebooking is "same or better class at no extra cost").

**Inventory rule for every product (hard rule 1):** the product keeps its own holds table with `expires_at`.
`holdItem` performs the local inventory decrement **first**, synchronously inside `ctx.tx()` (`BEGIN IMMEDIATE`) using a
conditional statement that cannot go below zero / a UNIQUE key per unit, e.g.

```sql
UPDATE htl_inventory SET held = held + 1
 WHERE room_type_id = ? AND night = ? AND sold + held < capacity;   -- changes === 1 or abort
INSERT INTO flt_seat_holds(flight_id, seat, ...)                    -- UNIQUE(flight_id, seat) among active rows
```

then calls the supplier's `hold()`; if the supplier fails, the local hold is rolled back. `confirmItem` turns the hold
into a sale with `UPDATE ... SET status='sold' WHERE id=? AND status='held'` (`changes===1` or throw). Expired holds
must be ignored by availability checks even before the sweep releases them.

### 5.2 PaymentsProvider — `src/payments/index.js` default export

```js
export default {
  name: 'testpay',
  migrations: [...], seed?, init?, routes(router, ctx) /* mounted at /api/payments */,
  async tokenize({ cardNumber, expMonth, expYear, cvc, holder }) → { token, brand, last4 }   // full PAN never stored
  async charge({ idempotencyKey, userId, checkoutId, currency, amountMinor, amountAedMinor, lines, paymentToken,
                 purpose? /* checkout|final_payment|change_fee|fare_difference */, tripItemId? })
      → { chargeId, status: 'succeeded'|'failed', currency, amountMinor, failureReason? }
  async getCharge(idempotencyKey) → charge | null          // used for crash recovery / ambiguous failures
  async refund({ idempotencyKey, chargeId, amountMinor /* charge currency */, amountAedMinor, reason, lines })
      → { refundId, status: 'succeeded'|'pending'|'failed' }   // 'pending' = amount reserved, completed by job payments.refundRetry
  async scheduleFinalPayment?({ idempotencyKey /* 'fin:<tripItemId>' */, tripItemId, userId, amountAedMinor, dueAt, paymentToken, currency }) → { scheduleId }
  async cancelFinalPayment?({ tripItemId | scheduleId }) → { cancelled }
  async rescheduleFinalPayment?({ tripItemId, dueAt, amountAedMinor }) → { ok }   // CR to Agent 7 (core calls it when a rebooking moves finalDueAt)
  async getRefund?(key), adjust?({...}), setDown?(bool), testkit?
  health() → { up: boolean }                                // fault injection ("kill payments") must flip this
}
```
`charge` and `refund` MUST be idempotent on `idempotencyKey`: the same key returns the same result and never moves money twice.
`lines` = `[{ kind: 'item'|'fee'|'vat'|'discount', ref, description, amountMinor, amountAedMinor }]`, summing exactly to the total.

### 5.3 SecurityModule — `src/security/index.js` default export

```js
export default {
  migrations, seed?, init?, routes(router, ctx) /* mounted at /api/auth */,
  authenticate,                  // middleware: sets req.user or leaves it undefined; never rejects.
                                 // Accepts `Authorization: Bearer <token>`; for SSE also `?access_token=`.
  requireAuth,                   // middleware: 401 if no req.user
  requireRole(...roles),         // middleware factory: 403 unless req.user.role in roles (admin always allowed)
  rateLimit({ name, windowMs, max, key? }),   // middleware factory: 429 + Retry-After
  encrypt(plaintext) → string,   // AES-256-GCM, versioned envelope "v1:<iv>:<tag>:<ct>" (base64url)
  decrypt(envelope) → string,
  mask(value, kind) → string,    // e.g. 'P*****12'
  redact(value) → value,         // deep redaction used by the logger (strings and objects)
  async audit(ctx, { actorId, actorRole, action, subjectUserId, subjectRef, details }),
  canViewPII(user, subjectUserId) → boolean,
}
```
The core calls `logger.setRedactor(security.redact)` at boot, stores traveller PII only via `security.encrypt`,
and only returns decrypted PII from `GET /api/trips/:ref/travellers` when `canViewPII` is true (and audits it).

### 5.4 OpsModule — `src/ops/index.js` default export

```js
export default {
  migrations, seed?, init?, routes(router, ctx) /* mounted at /api/ops, staff roles only */,
  pricing: {
    markupMinor(ctx, { product, baseMinor, meta }) → integer,   // implemented by ops with ctx first…
    async promo(ctx, { code, basket, totals }) → { discountMinor, label } | null,
  },
}
```
Products MUST price through the **one-argument** bound form `ctx.pricing.markupMinor({ product, baseMinor, meta })`
(ctx is bound by the core; returns 0 when ops is absent) and SHOULD return the applied markup from `holdItem` as
`markupMinor` (or `meta.markupMinor`); the core stores it in `basket_items.markup_minor` → `trip_items.markup_minor` for exact margin.

### 5.5 Front end
Static SPA from `public/`. Talks only to the REST API in §7 and SSE `/api/events/stream`. Theme tokens live in
`public/css/theme.css` (owned by Agent 2; `public/ops/` and `public/report/` link to it read-only).
Colours: header `#0B4F8A`, primary button `#FF6B35`, cards `#FFFFFF`, status green `#1E9E5A`, yellow `#E8B00F`, red `#D93636`.

---

## 6. Data model (core tables — `src/core/db.js` migration `core-001`)

| Table | Key columns | Purpose |
|---|---|---|
| `schema_migrations` | `id` PK, `applied_at` | Migration ledger for core + all modules. |
| `module_seeds` | `module` PK, `seeded_at` | Per-module seed ledger (core-002). |
| `baskets` | `id` PK, `user_id`, `status` (`open`,`checking_out`,`awaiting_decision`,`completed`,`failed`,`expired`), `currency`, `promo_code`, `trip_id` (add to existing trip), `expires_at`, `created_at`, `updated_at` | Trip basket. |
| `basket_items` | `id` PK, `basket_id`, `product`, `status` (`held`,`released`,`expired`,`confirmed`,`cancelled`,`failed`), `hold_ref`, `supplier`, `price_minor`, `fee_minor`, `vat_minor`, `title`, `summary_json`, `params_json`, `start_at`, `end_at`, `hold_expires_at`, `linked_to_item_id`, `client_request_id`, `supplier_ref`, `confirm_json`, `error`; `UNIQUE(basket_id, client_request_id)` | One held product item. |
| `checkouts` | `id` PK, `basket_id`, `user_id`, `idempotency_key` **UNIQUE**, `request_hash`, `status` (`confirming`,`awaiting_decision`,`charging`,`finalizing`,`completed`,`failed`), `on_partial_failure`, `currency`, `amount_aed_minor`, `amount_minor`, `charge_id`, `trip_id`, `result_json`, `error`, `decision_deadline`; **partial UNIQUE index on `basket_id` WHERE status <> 'failed'** | One checkout attempt; DB guarantees ≤1 live/complete checkout per basket. |
| `trips` | `id` PK, `ref` UNIQUE, `user_id`, `status`, `currency`, `total_aed_minor`, `created_at` | Itinerary. |
| `trip_items` | `id` PK, `trip_id`, `basket_item_id`, `product`, `status` (`confirmed`,`rebooked`,`refund_offered`,`needs_human`,`cancelled`,`refunded`), `supplier`, `supplier_ref`, `title`, `start_at`, `end_at`, `price_minor`, `fee_minor`, `vat_minor`, `paid_aed_minor`, `charge_id`, `data_json`, `documents_json`, `history_json` | Booked item with e-ticket / voucher / cruise docs. |
| `trip_item_links` | `from_item_id`, `to_item_id`, `kind` (`follows`), PK both | Flight → hotel/car/cruise dependencies used to shift dates. |
| `trip_travellers` | `id` PK, `trip_id`, `idx`, `type`, `first_name`, `last_name`, `dob`, `nationality`, `passport_enc`, `passport_expiry`, `licence_enc`, `extra_json` | PII (passport / licence only encrypted). |
| `jobs` | `id` PK, `type`, `payload_json`, `status` (`queued`,`running`,`done`,`dead`), `attempts`, `max_attempts`, `run_at`, `locked_until`, `last_error`, `dedupe_key` UNIQUE, timestamps | Background jobs. |
| `notifications` | `id` PK, `user_id`, `kind`, `severity` (`info`,`success`,`warning`,`danger`), `title`, `body`, `data_json`, `created_at`, `read_at` | In-app alerts. |
| `disruptions` | `id` PK, `product`, `kind` (`cancel`,`change`), `resource_json`, `status`, `reported_by`, `created_at`, `completed_at`, `stats_json` | Supplier cancel/change events. |
| `disruption_outcomes` | `id` PK, `disruption_id`, `trip_item_id`, `outcome`, `detail_json`, `notified_at`, `created_at`; UNIQUE(disruption_id, trip_item_id) | Proof of "alert within 60 s". |
| `refund_offers` | `id` PK, `trip_item_id` UNIQUE-when-open, `user_id`, `amount_aed_minor`, `status` (`offered`,`accepted`,`declined`), `refund_id`, timestamps | One-tap refund. |
| `help_requests` | `id` PK, `trip_id`, `trip_item_id`, `reason`, `source` (`disruption`,`traveller`,`system`), `status` (`open`,`assigned`,`resolved`), `assignee`, `note`, timestamps | Ops help queue (Agent 9 UI). |

Module tables (owned by their agents, prefix rule §3.2): flights `flt_airports, flt_airlines, flt_routes, flt_flights,
flt_seats, flt_seat_holds, flt_fares ...`; hotels `htl_hotels, htl_room_types, htl_inventory(room_type_id, night, capacity, held, sold), htl_holds ...`;
cars `car_companies, car_branches, car_groups, car_inventory(branch, group, day), car_holds ...`; cruises
`crz_lines, crz_ships, crz_cabins, crz_sailings, crz_cabin_holds ...`; payments `pay_tokens, pay_charges, pay_refunds,
pay_ledger, pay_schedules`; security `sec_users, sec_sessions, sec_audit, sec_rate ...`; ops `ops_markups, ops_promos, ops_suppliers ...`.

---

## 7. REST API

Core (Agent 1):

| Method & path | Auth | Description |
|---|---|---|
| `GET /api/health` | – | `{ ok, modules, uptime }` |
| `GET /api/meta` | – | currencies, FX rates, fee table, products list, hold minutes |
| `GET /api/search?products=flights,hotels&...` | – | unified fan-out across product `search` routes is done client-side; this endpoint returns registered products |
| `POST /api/baskets` | user | create basket `{ currency? , tripRef? }` |
| `GET /api/baskets/current` | user | latest open basket (or 404) |
| `GET /api/baskets/:id` | owner | basket + items + totals + `expiresAt` |
| `POST /api/baskets/:id/items` | owner | `{ product, params, linkedToItemId?, clientRequestId? }` → product `holdItem` |
| `DELETE /api/baskets/:id/items/:itemId` | owner | release hold |
| `POST /api/baskets/:id/currency` | owner | `{ currency }` |
| `POST /api/baskets/:id/promo` | owner | `{ code }` |
| `POST /api/baskets/:id/checkout` | owner, `Idempotency-Key` header required | `{ travellers, paymentToken, onPartialFailure: 'ask'|'release_all'|'keep_rest' }` |
| `GET /api/checkouts/:id` | owner | checkout status/result |
| `POST /api/checkouts/:id/decision` | owner | `{ keep: true|false }` when `awaiting_decision` |
| `GET /api/trips` | user | my trips |
| `GET /api/trips/:ref` | owner / staff | itinerary + items + documents |
| `GET /api/trips/:ref/travellers` | owner / roles allowed by `canViewPII` | decrypted PII, audited |
| `POST /api/trips/:ref/items/:itemId/cancel` | owner / consultant | cancel + refund |
| `GET /api/trips/:ref/items/:itemId/change` | owner / staff | change quote: `{allowed, reason?, feeAedMinor, vatAedMinor, totalAedMinor, note}` from `plugin.changePolicy(ctx,item)` |
| `POST /api/trips/:ref/items/:itemId/change` | owner / staff, `Idempotency-Key` required | `{days}` self-service date change: fee charged once (`payments.adjust` change_fee) → `plugin.shiftDates` → linked items follow; fee refunded if the move fails |
| `POST /api/trips/:ref/items/:itemId/refund` | owner | accept one-tap refund offer |
| `POST /api/trips/:ref/help` | owner | ask for a person → help queue |
| `GET /api/notifications` | user | list (latest 100) |
| `POST /api/notifications/:id/read`, `POST /api/notifications/read-all` | user | mark read |
| `GET /api/events/stream` | user (`?access_token=`) | SSE: `notification`, `booking`, `basket` events; staff add `?topics=ops` for the live ops topic |
| `POST /api/disruptions` | ops/admin | `{ product, kind, resource, details }` (ops dashboard "cancel flight") |
| `GET /api/disruptions/:id` | ops/admin | status + outcomes + timings |
| `GET /api/help-requests`, `POST /api/help-requests/:id` | consultant/ops/admin | queue (Agent 9 may wrap with richer endpoints) |
| `POST /api/suppliers/:name/fault` | admin, or `SKYWAY_TEST_HOOKS=1` | fault injection `{ mode, ops, count, delayMs }` |
| `GET /api/suppliers` | ops/admin | supplier list + health + failure stats |

Module routes (owned by their agents): `/api/flights/*`, `/api/hotels/*`, `/api/cars/*`, `/api/cruises/*`,
`/api/payments/*`, `/api/auth/*`, `/api/ops/*`. Each product exposes at least `GET /api/<name>/search` (returns
`{ results, partial, suppliersFailed, cachedAt }`) and `GET /api/<name>/:id` details; the basket `params` object is
whatever the product's `holdItem` documents (e.g. `{ fareId, seats:['12A','12B'] }`).

---

## 8. Mock supplier contract (`src/core/supplierBase.js`)

```js
class MockSupplier {
  constructor({ name, product, label })
  // subclasses implement the underscore methods; callers use the public wrappers
  async search(query)        → _search(query)       // returns normalized offers
  async hold(item)           → _hold(item)          // returns { supplierHoldRef }
  async confirm(holdRef)     → _confirm(holdRef)    // returns { supplierRef }; MUST be idempotent per holdRef
  async cancel(ref)          → _cancel(ref)         // returns { cancelled: true }; idempotent
  setFault({ mode, ops, count, delayMs, untilMs })  // fault injection / kill switch
  clearFault()
  stats()                    // calls, failures, avg latency
  async reportDisruption(ctx, { kind, resource, details })   // supplier-originated cancel/change → ctx.disruptions.report
}
```
Every public call goes through `_call(op, fn)` which:
1. waits a random delay in `[SUPPLIER_DELAY_MIN_MS, SUPPLIER_DELAY_MAX_MS]` (default 0–3000 ms);
2. fails with `SupplierError(transient=true)` at rate `SUPPLIER_FAILURE_RATE` (default 0.05);
3. applies fault injection: `mode: 'down'` (every call fails), `'fail'` (next `count` calls fail), `'slow'` (adds `delayMs`),
   `'timeout'` (never answers until the caller's timeout), optionally limited to `ops: ['confirm']` etc.;
4. enforces an optional per-call timeout (`opts.timeoutMs`) → `SupplierError(code='SUPPLIER_TIMEOUT')`;
5. records stats (shown on the ops dashboard).

Tests set `SUPPLIER_DELAY_MAX_MS=0 SUPPLIER_FAILURE_RATE=0` and use `setFault` for deterministic failures.
`ctx.suppliers` is the registry: `register(supplier)`, `get(name)`, `list()`, `byProduct(product)`, `killAll()`, `reviveAll()`.

---

## 9. Trip basket + booking core

### 9.1 Basket
* `POST /baskets/:id/items` → `plugin.holdItem(ctx, {params, expiresAt: now + 15 min})`. Product does the
  atomic inventory hold (§5.1). Core stores the item with `hold_expires_at`, fee and VAT from `money.feeFor(product)`.
  `clientRequestId` makes a double-tapped "add" idempotent (`UNIQUE(basket_id, client_request_id)`).
* Basket `expires_at` = earliest `hold_expires_at` of its held items → the 15-min countdown on screen.
* Sweep (`basket.sweep`, every `HOLD_SWEEP_MS`, default 5 s): items `held` with `hold_expires_at < now` in baskets
  with status `open` → `plugin.releaseHold()` → `expired`; notifies the user (`basket` SSE event).
  Products additionally ignore expired holds in availability queries, so stock is never stranded by a slow sweep.
* Totals (`money.totals`): `subtotal` (Σ item price, AED) + `fees` (Σ per-item service fee) + `vat` (5% of fees,
  rounded half-up per item) − `discount` (ops promo) = `total` AED; plus the same breakdown converted to the
  basket currency with largest-remainder allocation so converted lines sum exactly to the converted total.

### 9.2 Checkout state machine (`src/core/booking.js`)

```
           POST checkout (Idempotency-Key K)
                    │
   [tx] INSERT checkouts(K) ── K exists? ──► return stored checkout (same result, no side effects)
        UPDATE baskets SET status='checking_out' WHERE id=? AND status='open'   (changes≠1 → 409)
        partial UNIQUE index: only one non-failed checkout per basket
                    │
              confirming ── extendHold() all items (lock holds for CHECKOUT_LOCK_MS)
                    │      confirmItem() for every item in parallel; transient supplier errors retried
                    │      (CONFIRM_RETRIES, backoff) — confirm is idempotent per holdRef
       ┌────────────┼──────────────────────────────┐
  all confirmed   some failed                     all failed
       │            │ onPartialFailure:             │
       │            ├ release_all → cancel confirmed with supplier, release the rest → failed (charged 0)
       │            ├ keep_rest  → release failed ones, continue with confirmed items
       │            └ ask        → awaiting_decision (deadline = hold lock); POST /decision {keep}
       │                           no decision by deadline → sweep treats as release_all
       ▼
   [tx] UPDATE checkouts SET status='charging' WHERE id=? AND status IN ('confirming','awaiting_decision')
        payments.charge({ idempotencyKey: 'chk:'+checkoutId, amount = totals of confirmed items })
        ├ failed / provider down → cancel every confirmed item with its supplier, release holds → failed (charged 0)
        └ succeeded
              ▼
          finalizing: create trip + trip_items + links + encrypted travellers [single tx]
              for any item whose post-charge step fails (document issue / trip write / late supplier rejection):
                cancel with supplier + payments.refund({ idempotencyKey: 'rfd:'+itemId, item price+fee+VAT })
              ▼
          completed → notification "Trip XXXXXX confirmed", receipt via payments
```

Guarantees:
* **Exactly-once charge**: (a) `checkouts.idempotency_key` UNIQUE, (b) partial UNIQUE index → at most one non-failed
  checkout per basket even with different keys, (c) the `charging` transition is a conditional UPDATE (only one
  winner), (d) the provider's charge is itself idempotent on `chk:<checkoutId>`.
* **Confirm before charge**: charge is unreachable unless every item kept is `confirmed`.
* **Nothing charged on failure**: every failure path before a successful charge only releases/cancels.
* **Crash recovery** (`booking.recover`, at boot and every minute): checkouts stuck in `confirming`/`awaiting_decision`
  past their deadline are released; stuck in `charging` → `payments.getCharge(key)`: charged → resume finalizing,
  not charged → release; stuck in `finalizing` → resume (idempotent).
* Same key + different request body → `409 IDEMPOTENCY_MISMATCH` (request hash stored).

### 9.3 Trips and linked items (`src/core/trips.js`)
Checkout creates one trip per basket (or appends to `baskets.trip_id` for "add to trip"). `linkedToItemId` on
basket items becomes `trip_item_links(from=flight, to=hotel/car)`. `ctx.trips.shiftLinked(tripItemId, delta, reason)`
(no ctx argument; `delta` = ms number or `{ startDeltaMs, endDeltaMs }`) walks links **in both directions** (transitively)
and calls each target plugin's `shiftDates`; failures go to the help queue. **Design:** the disruption pipeline calls it
automatically after a `rebooked` outcome whose `replacement.startAt`/`endAt` differ — plugins must NOT call it again for
the rebooked item (or return `skipLinkedShift: true` if they shifted linked items themselves). Plugins may call it for
other changes (e.g. cruises moving linked flights after an itinerary change).

Other trip services: `recordPayment(tripItemId, deltaAedMinor, note)` (payments, after final payments / change fees —
keeps `paid_aed_minor`, the refund cap, correct), `updateHelp(id, {status, assignee, note})` (ops), `openHelp`,
`offerRefund`, `updateItem`, `link`.

**Deposits / final payments (cruises):** if a confirmed item's `meta` (or `confirm.data`) has `balanceMinor > 0`, checkout
finalisation calls `payments.scheduleFinalPayment({ idempotencyKey: 'fin:'+tripItemId, …, dueAt: meta.finalDueAt, paymentToken })`
(idempotent, also on resume; failure → help queue, never un-books the paid deposit). Traveller cancel / accepted refund →
`payments.cancelFinalPayment({ tripItemId })`. A rebooking or shift that changes `data.finalDueAt`/`balanceMinor` →
`payments.rescheduleFinalPayment` (help queue if unavailable).
Cancellation by traveller: `plugin.cancelItem` → `payments.refund(refundableMinor)` → status `refunded` + notification.

---

## 10. Disruption pipeline (hard rule 4)

```
ops "cancel flight" / supplier.reportDisruption / test
   → ctx.disruptions.report({product, kind, resource})      inserts `disruptions`, enqueues job disruption.fanout
   → job disruption.fanout: plugin.listAffected(event) → trip_items; group by trip (keeps families/PNRs together);
                            enqueue disruption.trip {disruptionId, tripId, itemIds} per trip
   → job disruption.trip:   plugin.handleDisruption(ctx, {event, items}) → outcomes
        rebooked       → trip_item updated (history kept), new documents, trips.shiftLinked() for date changes,
                         notification "You have been rebooked" (severity warning)
        refund_offered → refund_offers row, notification with one-tap refund action
        needs_human    → help_requests row + notification "Our team is on it"
      every outcome → disruption_outcomes (with notified_at) and SSE to ops topic (live dashboard)
   → job failure: retried (max 4 attempts, 0.5 s base backoff, total < 10 s); after the last attempt the core
     marks every item `needs_human`, creates help requests and still notifies the traveller.
```
Worker polls every `JOB_POLL_MS` (200 ms) with concurrency `JOB_CONCURRENCY` (8). 180 passengers ≈ 180 trips →
well under 60 s with supplier delay. `GET /api/disruptions/:id` exposes `maxNotifyLatencyMs` used by the test.

---

## 11. Search performance (hard rule 3)
* `ctx.search.fanOut({ key, suppliers, query, deadlineMs = 2500, ttlMs = 60000, staleMs = 300000 })`:
  cache hit → instant; stale hit → served instantly and refreshed in background; miss → all suppliers called in
  parallel, **response returned at the deadline with whatever arrived** (`partial: true`, `suppliersFailed`), late
  results are merged into the cache. Concurrent identical misses are coalesced (one supplier call).
* Search endpoints are rate-limited **centrally by the core**: one `security.rateLimit({name:'search'})` is mounted on
  `GET /api/<product>/search`, `/calendar` and `/suggest` for every product (products must not add their own).
* Cache invalidation: `cache.delPrefix(prefix)` is O(entries) (max 20,000 keys ≈ sub-millisecond scan); products should
  throttle it (flights: ≤ 1 per 2 s) — acceptable under load.
* Booking path is short synchronous SQLite transactions; supplier latency is outside transactions.

---

## 12. Money (`src/core/money.js`)
* Base currency **AED**. Fixed FX (AED per 1 unit): `USD 3.6725`, `EUR 4.02`, `GBP 4.68` (override `FX_RATES` env JSON).
* `convert(aedMinor, 'USD')` = round-half-up(aedMinor / rate). Charges are made in the basket currency; the ledger stores both.
* Service fee per item (AED): flights 35.00, hotels 25.00, cars 15.00, cruises 75.00, default 25.00 (`SERVICE_FEES` env JSON).
* VAT: 5 % on the service fee only (UAE VAT on agency fee), separate line.

---

## 13. Logging & PII (hard rule 5)
* `ctx.logger` writes JSON lines to stdout and `data/logs/app.log`. Every record (message + fields) passes through the
  redactor. Default redactor (core) masks: 13–19 digit card-like numbers, passport-like tokens (`[A-Z]{1,2}\d{6,9}`),
  licence-like tokens, and any value under keys matching `/pass(port|word)|licen[cs]e|card|pan|cvc|cvv|secret|token|totp|otp/i`.
  Security replaces it via `logger.setRedactor()` with a stricter one.
* Express error handler uses `security.sanitizeError(err)` when present (redacts AppError messages/details, 413 handling),
  else returns only `{code,message}` from AppError; unknown errors → generic message. Request bodies are never logged.
* Passport and licence numbers are stored only as `security.encrypt()` envelopes; card numbers never reach the core
  (client tokenizes at `/api/payments/tokenize`; core receives `paymentToken`).

---

## 14. Hard rules — enforcement and proof

### Rule 1 — never oversell
*Enforced by:* product holds inside `ctx.tx()` (`BEGIN IMMEDIATE`, SQLite single writer) with conditional UPDATE
(`sold + held < capacity`) or UNIQUE keys per unit (seat, cabin, room-night row, car-day row); confirm converts
`held → sold` with conditional UPDATE; expired holds excluded from availability; basket double-tap protected by
`client_request_id`. Car overlap: per-day inventory rows for every day of the rental, all decremented in one tx.
*Proved by:* `tests/rule1.oversell.test.js` (Agent 10): 1,000 concurrent hold+checkout attempts against 50 seats,
20 room-nights, 10 cars, 5 cabins → sold ≤ stock, no unit sold twice (SQL `GROUP BY unit HAVING count>1` empty);
plus each product's own unit tests (`tests/products/<name>.test.js`).

### Rule 2 — charge exactly once, confirm first, release or refund
*Enforced by:* §9.2 state machine — UNIQUE idempotency key, partial UNIQUE per basket, conditional `charging`
transition, idempotent provider keys `chk:`/`rfd:`, charge only after all kept items confirmed, release-all on failure,
auto-refund per failed item post-charge, crash recovery.
*Proved by:* `tests/core.smoke.test.js` (double checkout same key → one charge), `tests/rule2.payment.test.js`
(Agent 10): double tap with 20 parallel requests, payment provider killed mid-basket, supplier killed during confirm
(release_all / keep_rest / ask), post-charge failure → refund; asserts `pay_charges` count = 1 per basket and
no charge without all items confirmed.

### Rule 3 — fast under holiday sale
*Enforced by:* §11 cache + deadline fan-out + coalescing; short transactions; rate limiting.
*Proved by:* `scripts/loadtest/holiday-sale.js` (`npm run loadtest`): 10,000 searches + 1,000 bookings in 60 s with a
supplier slowed to 3 s; asserts p95 search < 3,000 ms and zero oversell; results written to `public/report/results.json`.

### Rule 4 — rebook or refund with alert within 60 s
*Enforced by:* §10 pipeline (persistent jobs, retries, per-trip grouping, help-queue fallback, notification always sent).
*Proved by:* `tests/rule4.disruption.test.js`: cancel a full 180-passenger flight with linked hotels and cars → every
affected item has an outcome (`rebooked` | `refund_offered` | `needs_human`) and a notification; `max(notified_at -
disruption.created_at) < 60,000 ms`; linked hotel/car dates shifted.

### Rule 5 — PII safe
*Enforced by:* §13 + security module (encryption, RBAC, audit, rate limit), card tokenization, redacting logger,
`canViewPII` gate on `/api/trips/:ref/travellers`.
*Proved by:* `tests/rule5.pii.test.js`: run journeys with known passport/licence/card numbers, then grep
`data/logs/*.log` and every TEXT column of the SQLite DB for the plaintext → none; traveller A cannot read B's PII;
consultant read is audited; finance cannot read passport.

---

## 15. File ownership map

| Agent | Role | Owns (create/edit) | Must not edit |
|---|---|---|---|
| 1 | Lead architect | `src/core/**` (incl. `src/core/testing.js` reference doubles), `src/server.js`, `src/app.js`, `package.json`, `package-lock.json`, `scripts/seed.js`, `scripts/demo.js`, `tests/core.smoke.test.js`, `ARCHITECTURE.md`, `TEAM_TASKS.md` | — (reviews all) |
| 2 | Front-end | `public/**` except `public/ops/**` and `public/report/**` | server code |
| 3 | Flights | `src/products/flights/**` | everything else |
| 4 | Hotels | `src/products/hotels/**` | everything else |
| 5 | Cars | `src/products/cars/**` | everything else |
| 6 | Cruises | `src/products/cruises/**` | everything else |
| 7 | Payments | `src/payments/**` | everything else |
| 8 | Security | `src/security/**` | everything else |
| 9 | Operations | `src/ops/**`, `public/ops/**` | everything else |
| 10 | QA & load | `tests/**` (except `tests/core.smoke.test.js`, Agent 1), `scripts/loadtest/**`, `public/report/**` | product/core code (file bugs instead) |

Rules: need a dependency or a core change → write it in `<your-dir>/CHANGE_REQUESTS.md`; Agent 1 records the decision in TEAM_TASKS.md.
QA hooks (agreed): every product exports `testkit` on its plugin; payments exports `setDown(bool)`; security exports
`issueSessionFor(ctx, userId)` and `demoAccounts()`. `src/core/testing.js` provides `createFakeProduct`, `createFakePayments`,
`createFakeSecurity` — the reference implementations of §5.1–5.3 used by `tests/core.smoke.test.js`.
Product agents may add files under their own directory freely (suppliers, seed data, helpers). Shared helpers
belong in `src/core` and are added only by Agent 1. Tests for a module may live in `tests/products/<name>.test.js`
etc. — created by Agent 10, or by the module owner in `tests/<owner-dir>/` with Agent 10's agreement.

---

## 16. Configuration (env)

| Var | Default | Meaning |
|---|---|---|
| `PORT` | 3000 | HTTP port |
| `SKYWAY_DB` | `data/skyway.db` | DB file (`:memory:` allowed for tests) |
| `SKYWAY_DATA_DIR` | `data` | runtime dir (keys, logs) |
| `SKYWAY_DATA_KEY` | generated file | 32-byte base64 key for PII encryption |
| `HOLD_MINUTES` | 15 | hold lifetime |
| `CHECKOUT_LOCK_MS` | 300000 | how long holds are locked during checkout / decision |
| `SUPPLIER_DELAY_MIN_MS` / `SUPPLIER_DELAY_MAX_MS` | 0 / 3000 | simulated latency |
| `SUPPLIER_FAILURE_RATE` | 0.05 | random failure rate |
| `SEARCH_DEADLINE_MS` | 2500 | fan-out deadline |
| `JOB_POLL_MS` / `JOB_CONCURRENCY` | 200 / 8 | worker |
| `SEED_ON_START` | 1 | seed fresh DB |
| `SKYWAY_TEST_HOOKS` | 0 | enables unauthenticated fault-injection endpoint (tests only) |
| `LOG_LEVEL` | info | `debug`/`info`/`warn`/`error`/`silent` |
| `SKYWAY_DEMO` | 0 | `config.demoMode` (demo helpers, e.g. demo TOTP display by security) |
| `SKYWAY_LOADTEST` | 0 | `config.loadtest`; security honours `X-Skyway-Client` header for per-client rate-limit buckets |
| `RATE_LIMIT_<NAME>_PER_MIN` | preset | per-limiter override, e.g. `RATE_LIMIT_SEARCH_PER_MIN`, `RATE_LIMIT_LOGIN_PER_MIN` (0 = off); `RATE_LIMIT_DISABLED=1`; `RATE_LIMIT_TRUST_PROXY` |
| `SKYWAY_SEED_DEMO_USERS` | 1 | 0 = never seed demo accounts (security) |
| `SEC_SCRYPT_LOG_N`, `SEC_SESSION_TTL_MS`, `SEC_TICKET_TTL_MS`, `SEC_LOCKOUT_ATTEMPTS`, `SEC_LOCKOUT_MS` | 15 / 12 h / 5 min / 5 / 15 min | security tuning |
| `HOTEL_WALK_ALLOWANCE` | hotels default | max price uplift hotels absorb when walking a guest to another hotel |
| `PAY_FINAL_PAYMENT_ATTEMPTS` | 4 | payments final-payment retries |
| `FLIGHTS_SEED_DAYS` | 120 | flights schedule horizon |
