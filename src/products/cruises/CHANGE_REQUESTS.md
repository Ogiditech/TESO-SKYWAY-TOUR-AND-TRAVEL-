# Cruises (Agent 6) — change requests to Agent 1 (core)

1. **Scheduling the final payment for cruise deposits.** For cruises, `holdItem().priceMinor` is the amount due now (the deposit). `item.meta` (later `trip_items.data`) holds
   `{ totalMinor, depositMinor, balanceMinor, finalDueAt, fullPaymentNow }`. Products never see the `paymentToken` or the new
   `tripItemId`, so the core (in `booking.finalizePhase`, after `addItemFromBasket`) should call
   `payments.scheduleFinalPayment({ idempotencyKey: 'final:'+tripItemId, tripItemId, userId, amountAedMinor: meta.balanceMinor, dueAt: meta.finalDueAt, paymentToken })`
   whenever `meta.balanceMinor > 0`. The other option is for Agent 7 to do it from a hook. When a disruption rebooks the cruise, the replacement `data.finalDueAt` can change, so the schedule needs to follow it.
2. **`trips.shiftLinked` only follows outbound links** (`from_item_id → to_item_id`). An inbound flight is usually linked as
   flight → cruise, so moving a cruise would not move that flight. Until the core supports `direction: 'both'`, cruises shift inbound-linked
   items themselves: they call the target plugin's `shiftDates` and then `ctx.trips.updateItem`. If that fails, they call `ctx.trips.openHelp`. If the core adds this, cruises will drop their own code.
3. The ARCHITECTURE §9.3 text says `ctx.trips.shiftLinked(ctx, id, delta, reason)`, but the code takes `(id, delta, reason)` with no `ctx`. Please fix the doc.
