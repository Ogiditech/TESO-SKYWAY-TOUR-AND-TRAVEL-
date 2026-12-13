# Teso Skyway — bugs found by QA (Agent 10)

Each bug: id, owner agent, hard rule, repro, expected / actual. The failing test is left failing on purpose
(assertions are never weakened to hide a bug). Re-test after the fix with the command shown.

---

## BUG-002 — Cancelling an item after a change fee fails with REFUND_EXCEEDS_CHARGE and leaves it stuck in `cancelling` (supplier booking already cancelled, no refund)
- **Owner:** Agent 1 (`src/core/trips.js` `cancelItem`) — with Agent 7 (`src/payments` refund across the original + adjustment charges)
- **Rule:** 2 (refund automatically / charge exactly once) and BRD "change / cancel / refund"
- **Repro:** `node --test --test-name-pattern="cancel after a change fee" tests/e2e.journeys.test.js`
  1. Book a cruise (deposit plan, sailing 150 days out) in any currency, checkout completes.
  2. `POST /api/payments/adjustments {tripRef, itemId, kind:'change_fee', amountAedMinor:5000}` → 201 (separate charge; `trips.recordPayment` raises `trip_items.paid_aed_minor` by 52.50 AED).
  3. `POST /api/trips/:ref/items/:itemId/cancel`.
- **Expected:** 200; the item becomes `refunded` (refund drawn from the charges that actually paid for it, or capped at the original charge + a separate refund of the adjustment charge).
- **Actual:** 409 `REFUND_EXCEEDS_CHARGE` in AED, USD, EUR and GBP. `trips.cancelItem` refunds `min(paid_aed_minor, refundable)` against `it.chargeId` (the original checkout charge only), which is smaller than `paid_aed_minor` after the adjustment. Worse: the supplier cancel (`plugin.cancelItem`) already ran, the refund throws outside the try/catch, so the trip item stays in status `cancelling` forever — booking cancelled at the supplier, traveller not refunded, item can no longer be cancelled (`cancelling` is excluded by the claim UPDATE).
- **Suggested fix:** in `cancelItem`, split the refund over the item's charges (original + adjustment charge ids), or cap at the original charge and refund the adjustment charge separately; wrap the refund so a failure records `refund_failed` + opens a help request / retries via a job instead of leaving `cancelling`.

## BUG-003 — Missing static assets are answered with `index.html` (200 text/html) instead of 404
- **Owner:** Agent 1 (`src/app.js`, SPA catch-all `app.get('/{*rest}')`)
- **Rule:** — (robustness of every screen; hides broken asset references)
- **Repro:** `curl -i http://localhost:3000/js/does-not-exist.js` → `200`, `Content-Type: text/html`, body = SPA shell.
- **Expected:** 404 for paths with a file extension (`.js`, `.css`, `.png`, `.json`, …) that are not in `public/`; only extension-less routes should fall back to the SPA.
- **Actual:** 200 + HTML. A browser then reports a confusing MIME-type error for an ES module and the e2e asset check can only detect it by syntax-checking the body.

## BUG-001 — Shutdown race: a job tick runs after `db.close()` and crashes the process (`ERR_STREAM_WRITE_AFTER_END`)
- **Owner:** Agent 1 (`src/core/jobs.js` `tick()` / `src/app.js` `close()`)
- **Rule:** — (graceful shutdown / test stability)
- **Repro:** `const {close} = await createApp({...}); await close();` immediately after boot (no await between). `start()` queued `setImmediate(tick)`; `close()` stops workers and closes the DB and logger; the queued `tick()` (which does not check `stopped`) calls `claim()` → "database is not open" → `logger.error` writes to the ended log stream → unhandled `ERR_STREAM_WRITE_AFTER_END` kills the process.
- **Expected:** `close()` resolves cleanly at any time.
- **Actual:** process crash. Workaround used by QA helpers: `await ctx.jobs.stop(); await sleep(150); await close();`.
- **Suggested fix:** `if (stopped) return;` at the top of `tick()` and of the `every()` callbacks; make the logger ignore writes after `close()`.

---
## Status update — 2026-12-13 (team lead)
- **BUG-001 FIXED** — `src/core/jobs.js`: deferred ticks re-check `stopped`; tick errors after stop are not logged; `src/core/logger.js` ignores writes after the log stream ends.
- **BUG-002 FIXED** — `src/core/trips.js` `refundAcrossCharges()` spreads an item refund over every charge that paid for it (original checkout charge first, then final-payment / change-fee / fare-difference charges via `payments.refundSources()`), one idempotency key per part; a refund failure now marks the item `needs_human`, opens a help request and alerts the traveller instead of leaving it in `cancelling`. Same for one-tap refunds.
- **BUG-003 FIXED** — `src/app.js`: paths with a file extension that do not exist return 404; SPA routes still return index.html.
- Verified: `npm test` 53/53 pass; `node scripts/loadtest/run-all.js` → all five rules PASS.
- **Gap CLOSED (self-service change)** — `GET/POST /api/trips/:ref/items/:itemId/change` + `changePolicy()` per product (flights: Basic not allowed, Standard AED 150/pax + VAT, Flex free; hotels: flex free / non-refundable refused; cars free; cruises → consultant). My Trips "Change dates" dialog shows the quote and uses one Idempotency-Key per dialog. Tests: `tests/e2e.change.test.js` (4/4).
