# Payments (Agent 7) → Lead Architect: change requests for src/core

1. **Schedule cruise final payments at checkout.** Only the core holds the `paymentToken`. In `booking.finalizePhase`,
   for each confirmed cruise item whose `confirmItem` result / meta carries `{ finalPayment: { amountAedMinor, dueAt } }`,
   call `ctx.payments.scheduleFinalPayment?.({ idempotencyKey: 'fp:'+tripItemId, tripItemId, userId, amountAedMinor, dueAt, paymentToken })`.
   (Idempotent; safe to call on resume.) Needs agreement with Agent 6 on the field name.
2. **Cancel scheduled final payment when a cruise item is cancelled/refunded.** In `trips.cancelItem` / `acceptRefund`
   (product `cruises`): `await ctx.payments.cancelFinalPayment?.({ tripItemId })`.
3. **`trip_items.paid_aed_minor` after later payments.** Final payments and adjustments (change fee / fare difference)
   move money after checkout. Please add `ctx.trips.addPaid(tripItemId, deltaAedMinor, historyEntry)` (or let
   `updateItem` accept `paidAedMinor`) so refund caps stay correct; payments will call it. Today payments only appends a
   history entry via `ctx.trips.updateItem(itemId, {}, {...})`.
4. **Contract §5.2 additions (backwards compatible):**
   * `refund()` may return `status: 'pending'` when TestPay is down: the amount is reserved and a `payments.refundRetry`
     job completes it (receipt + notification then). Core treats it like success-in-progress.
   * `charge()` accepts optional `purpose` (`checkout`|`final_payment`|`change_fee`|`fare_difference`), `tripItemId`.
   * Line objects may carry `product` (already set by `money.totals`) — cruise item lines are booked as `deposit` in the ledger.
   * `charge()` throws `PAYMENT_NETWORK_ERROR` (504) on a dropped connection — core already handles this via `getCharge(key)`.
   * Extra provider functions: `getRefund(key)`, `cancelFinalPayment({scheduleId|tripItemId})`, `adjust({...})`, `testkit`.
5. **Ops dashboard summary** — Agent 9 can read `GET /api/payments/summary?day=YYYY-MM-DD` (finance/ops/admin).
