# TesoSkyway — Agents Layer

Ten agents build Teso Skyway. Each agent owns its own files (see ARCHITECTURE.md §15), so no two agents edit the same file.
The Lead Architect approves every part against the five hard rules before it is merged.

| # | Agent | Owns | Builds | Hard rules it protects | Status |
|---|---|---|---|---|---|
| 1 | Lead Architect | `src/core/**`, `src/app.js`, `src/server.js`, `package.json`, `ARCHITECTURE.md`, `TEAM_TASKS.md` | Architecture, shared trip basket + booking core, job runner, alerts (SSE), search cache, mock-supplier base, reviews | All five | ARCHITECTURE.md done; core in progress |
| 2 | Front end | `public/**` (except `public/ops`, `public/report`) | Screens 1–7: search hub, flight results + seat map, hotel room picker, cars, cruise cabin picker, basket checkout, My Trips + alerts panel; en/ar (RTL); AED/USD/EUR/GBP | 2 (double-tap safe), 3 (fast UI) | Building |
| 3 | Flights | `src/products/flights/**` | Airports, airlines, fares Basic/Standard/Flex, search (one-way/return/multi-city), seat map, 15-min seat holds, PNR + e-tickets, cancellation rebooking (families together, linked hotel/car dates shift) | 1, 4 | Building |
| 4 | Hotels | `src/products/hotels/**` | Hotels, room/board types, per-night stock, cancellation rules, vouchers, overbooking moves to same-or-better hotel | 1, 4 | Building |
| 5 | Car rental | `src/products/cars/**` | Companies, branches, car groups, extras, per-day stock, one-way/young-driver fees, car suggested at flight arrival, vouchers, free upgrade on shortage | 1, 4 | Building |
| 6 | Cruises | `src/products/cruises/**` | Lines, ships, deck plans, sailings, itineraries, cabin holds, deposit + final payment 90 days out, passport 6-month rule, itinerary change/cancel handling | 1, 4 | Building |
| 7 | Payments | `src/payments/**` | Test-mode card gateway, tokenization, idempotent charges/refunds, ledger, deposits & scheduled final payments, fee + 5% VAT lines, PDF receipts | 2, 5 | Building |
| 8 | Security & identity | `src/security/**` | Sign-up/login with authenticator-app 2-step, password reset by TOTP, roles, AES-256-GCM PII encryption, log redaction, rate limits, audit log | 5, 3 (rate limits) | Building |
| 9 | Operations | `src/ops/**`, `public/ops/**` | Screens 8–9: ops dashboard (KPIs, suppliers, markups, promos, simulate cancellation live), help queue + trip search, book on behalf | 4 (watched live), 5 (role-gated data) | Building |
| 10 | QA & load test | `tests/**`, `scripts/loadtest/**`, `public/report/**` | Tests for every hard rule, holiday-sale load test, payment/supplier kill test, 180-passenger cancellation, PII scan, E2E journeys, Screen 10 test report | Proves all five | Starts when core + modules are in |

## How the agents connect

```
                     ┌──────────── Agent 1: shared core (src/core) ─────────────┐
 Agent 2 (public/) ─►│ REST API · basket · checkout · trips · jobs · SSE alerts │◄─ Agent 9 (ops)
                     │ cache/search fan-out · disruptions · mock-supplier base  │
                     └───┬─────────┬─────────┬─────────┬──────────┬──────────┬──┘
                ProductPlugin interface (holdItem/confirmItem/handleDisruption…)
                     Agent 3   Agent 4   Agent 5   Agent 6   Agent 7     Agent 8
                     flights   hotels    cars      cruises   payments    security
                                          ▲
                               Agent 10 (QA) tests everything via testkits + HTTP
```

Change requests to the core: each agent writes `<its-dir>/CHANGE_REQUESTS.md`; Agent 1 applies them.
