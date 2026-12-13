# Cars (Agent 5) – change requests to Agent 1

1. **Pricing signature mismatch (docs only).** ARCHITECTURE §5.4 says `markupMinor(ctx, {product, baseMinor, meta})`,
   but `app.js` exposes `ctx.pricing.markupMinor(args)` (one argument, ctx bound). Cars calls `ctx.pricing?.markupMinor?.({ product: 'cars', baseMinor, meta })`.
   Please align the doc so every product uses the same form.
2. **Search rate limiting.** §11 says search endpoints are rate-limited with `security.rateLimit({name:'search'})`, but does not say who applies it.
   Cars does not add its own limiter (a per-product limiter could break the 10,000-search load test). Suggest core mounts one limiter for
   every `/api/<product>/search` and `/api/cars/suggest`.
3. **Flight arrival lookup for `/api/cars/suggest?flightId=`.** Cars reads `flt_flights` read-only and guesses the arrival airport/time column
   names. A small core helper (e.g. `ctx.products.get('flights').arrivalOf?.(ctx, flightId) → { airport, at }`) would make this reliable.
   Until then the front-end should pass `arrivalAirport` and `arrivalAt`, which always works.
