// OWNED BY AGENT 3 (Flights) — ProductPlugin 'flights' (ARCHITECTURE.md §5.1).
//
// Basket params for POST /api/baskets/:id/items { product:'flights', params }:
//   { flightIds: ['FA001-20270115', 'FA002-20270122'],      // one-way: 1 id; return / multi-city / connection: all ids
//     fare: 'Basic' | 'Standard' | 'Flex',                   // default Standard
//     passengers: 1-9,                                        // default 1
//     cabin: 'economy' | 'business',                          // default economy
//     seats?: ['12A','12B'] (first flight) | { 'FA001-…': ['12A','12B'], 'FA002-…': ['30C','30D'] } }
//   Search results carry ready-made `holdParams`. Without seats, the party is auto-seated together.
import { migrations } from './schema.js';
import { seed } from './seed.js';
import { routes } from './routes.js';
import { airlineSuppliers } from './suppliers.js';
import { holdItem, extendHold, releaseHold, confirmItem, cancelItem, expireHolds } from './inventory.js';
import { listAffected, handleDisruption, shiftDates } from './disruption.js';
import { testkit } from './testkit.js';
import { AIRPORTS } from './data.js';

const plugin = {
  name: 'flights',
  label: { en: 'Flights', ar: 'رحلات' },
  migrations,
  seed,
  suppliers: airlineSuppliers,

  init(ctx) {
    for (const s of airlineSuppliers) s.attach(ctx);
    // The worldwide network grew after this DB was first seeded: add the new airports, routes and their schedule.
    try {
      const have = ctx.db.get('SELECT COUNT(*) AS n FROM flt_airports').n;
      if (have > 0 && have < AIRPORTS.length) seed(ctx, {});
    } catch (e) { ctx.logger?.warn?.('flights network top-up failed', { error: e.message }); }
    ctx.jobs?.every?.('flights.expireHolds', 30_000, () => expireHolds(ctx));
  },

  routes,
  jobs: {},

  holdItem,
  extendHold,
  releaseHold,
  confirmItem,
  cancelItem,
  listAffected,
  handleDisruption,
  shiftDates,
  testkit,

  /** Self-service date change rules (fare family): Basic not allowed, Standard fee per passenger, Flex free. */
  changePolicy(ctx, item) {
    const b = ctx.db.get('SELECT fare, passengers FROM flt_holds WHERE hold_ref = ?', String(item.holdRef ?? ''));
    const fare = b?.fare || item.data?.fare || 'Standard';
    if (fare === 'Basic') return { allowed: false, reason: 'Basic fares cannot be changed. You can cancel or ask us for help.' };
    const fee = fare === 'Flex' ? 0 : 15000 * Math.max(1, Number(b?.passengers) || 1);
    return { allowed: true, feeAedMinor: fee, note: fare === 'Flex' ? 'Flex fare: free changes.' : 'Standard fare: AED 150 change fee per passenger + 5% VAT.' };
  },

  /** Arrival airport + time of one operating flight (used by cars to time pick-up). → { airport, at, flightNo } | null */
  arrivalOf(ctx, flightId) {
    const r = ctx.db.get('SELECT dest, arrive_at, flight_no FROM flt_flights WHERE id = ?', String(flightId));
    return r ? { airport: r.dest, at: r.arrive_at, flightNo: r.flight_no } : null;
  },
};

export { testkit };
export default plugin;
