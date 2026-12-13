# Operations (Agent 9): change requests

None of these block the ops module. It works today with the core and modules as they are.

1. **Core (Agent 1): a help-request service.** Please add `ctx.trips.updateHelp(id, { status, assignee, note })`.
   The core has no service for this today (only the inline UPDATE in `routes.js`), and modules must not write core
   tables. So ops keeps assign/resolve state in `ops_queue_state`, and `help_requests.status` stays `open`.
   As a result, the core `GET /api/help-requests` shows stale status. Once the function exists, ops calls it
   automatically (`syncHelpRequest` already looks for `trips.updateHelp`).
2. **Core / products: record the markup on each booked item.** For example, the product returns
   `hold.meta.markupMinor` and the core copies it into `trip_items.data_json`. Without it, today's margin KPI is
   *estimated* from the current markup rules (it is labelled "est." in the UI).
3. **Security (Agent 8): look up a user by email.** Please expose `findUserByEmail(ctx, email)` → `publicUser`, for
   "Book on behalf". Until then, ops reads `sec_users` (id, role, name) read-only by email.
4. **Products (Agents 3–6), optional:** `opsResources(ctx, { limit, q })` → `[{ id, label, startAt, booked, capacity,
   supplier, resource }]`, for the "simulate cancellation" picker. Without it, ops reads `flt_flights`, `htl_hotels`,
   `car_branches` and `crz_sailings` read-only and builds `resource` as `{flightId}`, `{hotelId}`, `{branchId}` or
   `{sailingId}`. Flights: please confirm that `listAffected` accepts `{ flightId }`.
5. **Payments (Agent 7), optional:** `summary({ since })` for the KPI panel. If present, ops shows it.
