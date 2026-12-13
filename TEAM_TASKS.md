# Teso Skyway — Team Tasks

Read `ARCHITECTURE.md` first (contracts in §5, data model §6, API §7, hard rules §14, ownership §15).
JSDoc types: `src/core/contracts.js`. Reference implementations of every contract (fake product, fake payments,
fake security): `src/core/testing.js` — copy its patterns (atomic hold, conditional confirm, idempotent release).

**Golden rules for everyone**
1. Edit only the files you own (§15). Need a core change or new dependency? Write it in `<your-dir>/CHANGE_REQUESTS.md`
   and Agent 1 will action it. Never edit `src/core/**`, `src/app.js`, `package.json`.
2. No `console.log` in server code — use `ctx.logger`. No PII in logs, errors or notification text.
3. Money = integer AED minor units (fils). Time = epoch ms. Errors = `throw new AppError(code, msg, status)`.
4. Inventory writes only inside `ctx.tx(fn)` with a synchronous `fn` and conditional UPDATE / UNIQUE keys.
5. Suppliers extend `MockSupplier` (`src/core/supplierBase.js`); never bypass `_call` (delay, 5% failure, fault injection).
6. Your module must load with the others absent (the core substitutes fallbacks). Run `npm test` before handing in.

Run: `npm install && npm start` → http://localhost:3000. Tests: `npm test`. Tests that boot the app use
`createApp({ config: { dataDir: <tmp>, dbPath: ':memory:', supplier: { delayMaxMs: 0, failureRate: 0 } }, modules: {...} })`.

---

## Agent 2 — Front-end (`public/**` except `public/ops/**`, `public/report/**`)
Interfaces: REST API §7, SSE `GET /api/events/stream?access_token=` (events `notification`, `basket`, `booking`), auth via `/api/auth/*` (Agent 8).
Theme tokens in `public/css/theme.css` (header `#0B4F8A`, buttons `#FF6B35`, white cards, status green/yellow/red) — ops and report pages link to it.
1. App shell: `public/index.html`, ES-module hash router (`public/js/`), header with logo, currency switcher (AED/USD/EUR/GBP from `/api/meta`), language toggle en/ar (`dir="rtl"`), notifications bell.
2. Search hub (screen 1): tabs Flights / Hotels / Cars / Cruises / Flight+Hotel; calls `/api/<product>/search`; shows `partial` banner when some suppliers were slow.
3. Results pages (screens 2–5): filters + sort (price, rating, time, stops, distance); flight price calendar and cruise month calendar; seat map, room picker, car extras, cruise deck plan — from product endpoints.
4. Basket + checkout (screen 6): `POST /api/baskets/:id/items` with `clientRequestId`; one AED total with fee + VAT lines (from `totals`); 15-min countdown from `expiresAt`/`serverTime`; traveller, driver, cruise guest forms; card tokenized at `/api/payments/tokenize` (card never sent to core); checkout with a per-attempt `Idempotency-Key` (uuid) reused on retry; handle 202 (poll `GET /api/checkouts/:id`), `awaiting_decision` (keep rest / cancel all → `/decision`), `failed`.
5. My Trips + alerts (screen 7): itinerary with e-ticket / vouchers / cruise docs, change/cancel/add buttons, one-tap refund button for `refundOffers`, live status via SSE without refresh, receipts from payments.
6. Accessibility: semantic HTML, labels, focus states, `aria-live` for alerts and countdown; phone-first layout; full ar translation.
**Acceptance:** double-click on Pay sends the same Idempotency-Key (rule 2); countdown matches server; alerts appear without refresh (rule 4); no PII in `localStorage`; Arabic renders RTL; Lighthouse a11y ≥ 90 on search and checkout.

## Agent 3 — Flights (`src/products/flights/**`)
Implements **ProductPlugin** `name: 'flights'` (all required methods + `shiftDates` not needed, `finalizeItem` for e-ticket numbers, `testkit`).
1. Migrations `flights-0xx` (`flt_` tables): airports, airlines, routes, flights, seat layouts, seats (free/taken/extra-legroom/exit-row), fares Basic/Standard/Flex with inclusions, seat holds (`UNIQUE(flight_id, seat)` among active holds).
2. Seed realistic data (DXB hub, several mock airlines, ~2 weeks of schedules) incl. a 180-seat flight used by the QA disruption test.
3. Suppliers: one `MockSupplier` subclass per airline; search one-way / return / multi-city across all airlines via `ctx.search.fanOut`, merged without duplicates (codeshares).
4. Routes `/api/flights/search`, `/api/flights/calendar`, `/api/flights/:id/seatmap`.
5. `holdItem` params `{ flightId, fareType, seats:[..], passengers }`: all seats held in one tx or none; 15-min hold; `confirmItem` → 6-letter PNR; `finalizeItem` → one e-ticket number per passenger.
6. `listAffected` / `handleDisruption` for `{flightId}` cancel/change: rebook every affected trip on the next flight with enough free seats in same-or-better cabin, keeping all passengers of a trip together; return `replacement.startAt` so the core shifts linked hotel/car; otherwise `refund_offered`.
**Acceptance:** 1,000 concurrent holds on 50 seats → ≤50 sold, no seat twice (rule 1); 180-pax cancel → every trip rebooked or refund offered within 60 s (rule 4).

## Agent 4 — Hotels (`src/products/hotels/**`)
Implements **ProductPlugin** `name: 'hotels'` incl. `shiftDates` (move stay when the linked flight moves).
1. `htl_` tables: hotels (stars, guest rating, lat/lng, landmark, photos), room types, board types (RO/BB/HB/AI), inventory per room type **per night** (`capacity, held, sold`), holds, cancellation policy (free-until date or non-refundable).
2. Seed hotels in Dubai, Abu Dhabi, London, Paris, etc.
3. Search by city or landmark, dates, rooms, guests → total for whole stay; via `ctx.search.fanOut`.
4. `holdItem` holds every night of the stay in one tx (all or nothing). `cancelItem` returns `refundableMinor` per policy.
5. Voucher document with supplier confirmation number.
6. Disruption (overbook/close): move to same-or-better star hotel nearby at no extra cost (`priceDeltaMinor ≤ 0`), else refund offer.
**Acceptance:** each room-night sold at most `capacity` times under 1,000 concurrent attempts on 20 rooms (rule 1); `shiftDates` keeps nights count.

## Agent 5 — Cars (`src/products/cars/**`)
Implements **ProductPlugin** `name: 'cars'` incl. `shiftDates`.
1. `car_` tables: companies, branches (airport/city), groups (economy, compact, SUV, luxury, van), extras, inventory per group per branch per **day**, holds.
2. Search by pick-up/drop-off branch, dates & times, driver age; one-way and young-driver fees.
3. `holdItem` decrements every day of the rental in one tx → no overlapping double rental. One car per basket item.
4. When `linkedItem` is a flight, default pick-up = arrival + 45 min at the arrival airport branch; route `/api/cars/suggest?flightItemId=`.
5. Voucher listing what to bring (driving licence, passport, card used to pay); `validateTravellers` requires a driver with licence.
6. Disruption (no car at branch): upgrade to next group free, else refund offer.
**Acceptance:** 10 cars under 1,000 concurrent attempts → ≤10 per day (rule 1); licence number stored only encrypted (rule 5).

## Agent 6 — Cruises (`src/products/cruises/**`)
Implements **ProductPlugin** `name: 'cruises'`.
1. `crz_` tables: lines, ships, decks, cabins (category inside/oceanview/balcony/suite, size, max guests), sailings, ports, day-by-day itinerary, cabin holds (`UNIQUE(sailing_id, cabin_id)` among active).
2. Search by destination, month, length, departure port, line; month price calendar; deck-plan endpoint.
3. Price per cabin incl. port taxes & gratuities; deposit now + final payment due 90 days before sailing (call `ctx.payments.scheduleFinalPayment` if available, in `finalizeItem`).
4. `validateTravellers`: passport for every guest, valid ≥ 6 months after sailing end (throw VALIDATION, no PII in message).
5. Disruption (port change/cancel): alert every guest, offer new itinerary/different sailing (rebooked) or refund; shift linked flights via `ctx.trips.shiftLinked` when dates change.
**Acceptance:** 5 cabins, 1,000 concurrent attempts → each cabin sold once (rule 1).

## Agent 7 — Payments (`src/payments/**`)
Implements **PaymentsProvider** (§5.2) + `setDown(bool)` kill switch.
1. `pay_` tables: tokens (brand, last4, fingerprint — never full PAN/CVC), charges (`UNIQUE(idempotency_key)`), refunds (`UNIQUE(idempotency_key)`), ledger (every money movement, AED + charge currency), schedules.
2. `tokenize` route `POST /api/payments/tokenize` (Luhn check, test cards e.g. `4000 0000 0000 0002` = decline).
3. `charge` / `refund` idempotent by key, AED/USD/EUR/GBP; separate ledger lines for item, service fee, VAT 5% on fee, discount.
4. Cruise deposits & scheduled final payments (job `payments.finalPayment`), change fees, fare differences.
5. In-app receipts per payment/refund + downloadable PDF (`GET /api/payments/receipts/:id.pdf`, hand-built PDF, no deps).
**Acceptance:** 20 parallel charges with one key → one ledger debit (rule 2); `setDown(true)` → charge throws/fails and core charges nothing; DB has no 13–19 digit card numbers (rule 5).

## Agent 8 — Security & identity (`src/security/**`)
Implements **SecurityModule** (§5.3) + `issueSessionFor(ctx, userId)` and `demoAccounts()` for QA/demo.
1. `sec_` tables: users (roles traveller, consultant, ops, finance, admin), password hashes (scrypt), TOTP secrets (encrypted), sessions, audit log, rate-limit buckets.
2. Sign-up, login (password + TOTP 2-step), logout, password reset via authenticator code, admin resets staff accounts — routes under `/api/auth`.
3. `encrypt/decrypt` AES-256-GCM (key from `SKYWAY_DATA_KEY` or `data/keys`), `redact` (stricter than core default), `mask`.
4. `requireRole`, `rateLimit` (login + search), `canViewPII` (owner; consultant/admin with audit; finance/ops not passport), `audit`.
5. Seed demo users for each role.
**Acceptance:** grep of logs + DB finds no plaintext passport/licence/card (rule 5); traveller B gets 403 on A's PII; every PII view audited; brute-force login gets 429.

## Agent 9 — Operations (`src/ops/**`, `public/ops/**`)
Implements **OpsModule** (§5.4): `routes` at `/api/ops` (staff roles only) + `pricing.markupMinor`, `pricing.promo`.
1. `ops_` tables: markups per product/route, promotions & promo codes, supplier settings.
2. Dashboard API: today's bookings by product, revenue, margin, cancellations, refunds, supplier failure rate (`ctx.suppliers.stats()`).
3. One-click supplier cancellation → `ctx.disruptions.report(...)`; live view via SSE topic `ops` (`/api/events/stream?topics=ops`).
4. Help queue (core table `help_requests`) + trip search by ref, traveller name, product, supplier, date; book on behalf (`POST /api/baskets` with `forUserId`).
5. `public/ops/` desktop UI (screens 8 & 9) using `public/css/theme.css`.
**Acceptance:** cancelling a flight on the dashboard shows outcomes streaming live (rule 4); traveller PII shown only to permitted roles (rule 5).

## Agent 10 — QA & load (`tests/**` except `tests/core.smoke.test.js`, `scripts/loadtest/**`, `public/report/**`)
1. `tests/rule1.oversell.test.js` … `tests/rule5.pii.test.js` as described in ARCHITECTURE.md §14; product `testkit` exports for stock inspection.
2. `scripts/loadtest/holiday-sale.js` (`npm run loadtest`): 10,000 searches + 1,000 bookings in one minute, supplier slowed; 1,000 buyers for last 50 seats / 20 rooms / 10 cars / 5 cabins.
3. Kill payments (`payments.setDown`) and a supplier (`POST /api/suppliers/:name/fault`) mid-basket → no charge without confirmed booking.
4. Cancel a full 180-pax flight with hotels + cars → all rebooked/refund offered + alert < 60 s.
5. E2E journeys per product and mixed trip (search, basket, pay, change, cancel, refund).
6. `public/report/index.html` reading `public/report/results.json` (rule, what the test did, result, PASS/FAIL).
**Acceptance:** all five rules PASS; bugs filed in the owner's `CHANGE_REQUESTS.md`/bug list and re-tested.

---

## Change requests to Agent 1
Each agent appends to `<your-dir>/CHANGE_REQUESTS.md` (date, what, why). Agent 1 records the decision here.

| # | From | Request | Decision (2026-12-13) |
|---|---|---|---|
| 1 | Coordinator / cars / hotels / cruises | Seed modules added to an existing DB | DONE — `module_seeds` ledger (core-002); every module seeded once on first boot; `npm run seed` forces all. Seeds must stay idempotent. Cars/hotels may drop their init() seeding workaround. |
| 2 | Payments #1–2, Cruises #1 | Schedule / cancel cruise final payments | DONE — finalize calls `scheduleFinalPayment({idempotencyKey:'fin:'+tripItemId, …, dueAt: meta.finalDueAt, paymentToken, currency})` when `meta.balanceMinor > 0` (also on resume; failure → help queue). Traveller cancel / accepted refund → `cancelFinalPayment({tripItemId})`. Rebook/shift changing `finalDueAt` → `payments.rescheduleFinalPayment` (new CR to Agent 7 below). |
| 3 | Payments #3 | Update paid_aed_minor after later payments | DONE — `ctx.trips.recordPayment(tripItemId, deltaAedMinor, note)`. |
| 4 | Payments #4 | refund 'pending', charge purpose/tripItemId, extra functions | ACCEPTED — documented in ARCHITECTURE §5.2; core records `refundStatus` in item history. |
| 5 | Cars #2 | Central search rate limit | DONE — core mounts `security.rateLimit({name:'search'})` on `GET /api/<product>/search|calendar|suggest`. |
| 6 | Cars #1, Cruises #3 | Doc mismatches (markupMinor form, shiftLinked signature) | DONE — §5.4 / §9.3 fixed. One-arg `ctx.pricing.markupMinor({…})`; `ctx.trips.shiftLinked(id, delta, reason)`. |
| 7 | Cruises #2, Flights #2 | shiftLinked both directions; return-leg (end) moves | DONE — links followed both ways; `delta` = number or `{startDeltaMs, endDeltaMs}`; plugins get `{deltaMs (=start), startDeltaMs, endDeltaMs}`; returned `supplierRef` replaces the old one. Pipeline computes both deltas from `replacement.startAt/endAt`. |
| 8 | Flights #1 | Who calls shiftLinked after rebooking | CONFIRMED — the pipeline does; plugins must not (or return `skipLinkedShift: true`). |
| 9 | Flights #3 | Index trip_items(product, hold_ref) | DONE (core-002). |
| 10 | Flights #4 | cache.delPrefix under load | OK — O(entries), ≤ 20k keys, sub-ms; keep the 2 s throttle. |
| 11 | Security #1–3 | config.demoMode, sanitizeError, env docs | DONE — `config.demoMode` (SKYWAY_DEMO), `config.loadtest` (SKYWAY_LOADTEST); error handler uses `security.sanitizeError`; §16 updated. |
| 12 | Ops #1 | ctx.trips.updateHelp | DONE — also used by core `POST /api/help-requests/:id`. |
| 13 | Ops #2 | Exact markup per item | DONE — `basket_items.markup_minor` → `trip_items.markup_minor` from holdItem's `markupMinor` / `meta.markupMinor`. **Products 3–6: return it.** |
| 14 | Coordinator | Basket add surfaced the 5% supplier failure | DONE — `addItem` retries transient SupplierErrors (CONFIRM_RETRIES, 100/200 ms backoff); clientRequestId idempotency unchanged. |
| 15 | Core (rule 5) | Audit staff views of a traveller's trip | DONE — `trips.get` by non-owner staff writes `view_trip` audit. |

**Open CRs to other agents (raised by Agent 1)**
- Agent 7: add `rescheduleFinalPayment({ tripItemId, dueAt, amountAedMinor })` (core calls it); call `ctx.trips.recordPayment` after final payments / change fees / fare differences.
- Agent 8: expose `findUserByEmail(ctx, email) → publicUser` (ops "book on behalf").
- Agent 3: expose `arrivalOf(ctx, flightId) → { airport, at }` on the flights plugin (cars suggest).
- Agents 3–6: return `markupMinor` from `holdItem`; honour `startDeltaMs/endDeltaMs` in `shiftDates`.
- Agent 6: remove own inbound-link shifting (core now walks both directions) — see review.
- Agent 9 / demo: car-branch "cancel" closes the branch group permanently → demo uses a scenario branch.
- Agent 10: `tests/rule1.oversell.test.js` currently fails (cabins sold 0/5; 68 ECONNREFUSED with 1,000 simultaneous sockets on Windows). Likely test data (cruise guests need passports + expiry ≥ 6 months after sailing) and client concurrency — cap in-flight fetches (e.g. 100–200) or use an undici Agent with `connections`. Raise a CR if a core change is needed.

## Review & approval (Agent 1)
Each module was reviewed against the five hard rules and its contract (code reading + the agents' verification scripts, run 2026-12-13).

| Agent | Module | Rule checks | Status | Notes |
|---|---|---|---|---|
| 2 | Front-end | 2 (idempotency key), 4 (live alerts), 5 (no PII stored client-side) | PENDING | still being built |
| 3 | Flights | 1, 4 | APPROVED | flt/flt2/flt3: 300 holds on 50 seats → exactly 50, 0 duplicates; confirm idempotent, PNR + 13-digit e-tickets; expired holds free seats; 180-pax cancel → 75/75 trips rebooked together, max alert 358 ms (1.5 s with real delays/failures); slow airline → partial search at 2.5 s. Note: flt.mjs needs `SUPPLIER_FAILURE_RATE=0` (it calls confirmItem directly, without the core's retry). Follow-ups: arrivalOf, markupMinor, endDeltaMs. |
| 4 | Hotels | 1, 4 | APPROVED | hotels-check: 200 parallel holds → 20, 0 oversold per night; atomic multi-night holds and shifts; expired holds reclaimed; supplier failure rolls back; overbook → 20/20 moved to same-or-better nearby, alert 164 ms; no-alternative → refund offer. Follow-ups: drop init seed workaround, markupMinor, start/end deltas. |
| 5 | Cars | 1, 4, 5 | APPROVED | cars-verify: 200 overlapping rentals → 10 held, max 10/10 per day, 0 oversold; idempotent confirm; voucher lists what to bring; disruption → upgrades / other company / refund, alert 29 ms; licence not stored by the product (core encrypts). Follow-ups as hotels; demo uses a scenario branch. |
| 6 | Cruises | 1, 4, 5 | CHANGES-REQUESTED | crz-verify passes (cabin holds, passport 6-month rule without PII in errors, rebook with upgrade, alert < 3 s). **Required:** `disruption.js` shifts inbound-linked items itself (line ~95–106) AND the core now follows links both ways after a rebook → linked flights would move twice. Remove that code, or return `skipLinkedShift: true` for outcomes where you shifted. Also honour start/end deltas in `shiftDates` and return `markupMinor`. |
| 7 | Payments | 2, 5 | APPROVED | pay-verify: 50 parallel charges with one key → 1 capture; kill switch → no charge, retry after revive → exactly 1; dropped connection → getCharge recovery; 20 parallel refunds → 1; pending refunds completed by job; balanced append-only ledger; fee and VAT lines; valid PDF; no PAN in DB, WAL or logs. Follow-ups: rescheduleFinalPayment, recordPayment. |
| 8 | Security | 5 | APPROVED | verify-security 17/17: scrypt, encrypted TOTP, hashed sessions, 2-step login, replay rejected, lockout, admin reset, canViewPII matrix, audit, AES-GCM tamper detection, redaction (cards/passports/licences/tokens), clean logs, rate limits. Follow-up: findUserByEmail. |
| 9 | Operations | 4, 5 | APPROVED | Code review (no verification script provided): every route is role-guarded; staff actions audited; trip view goes through core `trips.get` (no passport/licence; now audited); one-click cancel → `ctx.disruptions.report`. Follow-ups: use `trips.updateHelp` (auto-detected) and `trip_items.markup_minor`. |
| 10 | QA & load | 1–5 evidence | PENDING | rule1 test in progress (see open CR) |
