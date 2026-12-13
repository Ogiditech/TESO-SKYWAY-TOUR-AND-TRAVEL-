// OWNED BY AGENT 6 (CRUISES) — ProductPlugin 'cruises' (ARCHITECTURE §5.1).
//
// Basket params (POST /api/baskets/:id/items { product: 'cruises', params }):
//   { sailingId, cabinId, guests }        guests ≤ cabin max guests
// holdItem → priceMinor = amount payable NOW (20 % deposit, or the full total if departure < 90 days away).
// item.meta (copied to trip_items.data) = { totalMinor, depositMinor, balanceMinor, finalDueAt, fullPaymentNow, payNowMinor,
//   paymentPlan: 'deposit'|'full', breakdown{cabinFareMinor, portTaxesMinor, gratuitiesMinor, ...}, sailingId, cabinId, ... }
// Payments (Agent 7) schedules the final payment of meta.balanceMinor at meta.finalDueAt when balanceMinor > 0.
import { migrations } from './schema.js';
import { seed } from './seed.js';
import { routes } from './routes.js';
import { suppliers } from './suppliers.js';
import { holdItem, extendHold, releaseHold, confirmItem, cancelItem, validateTravellers } from './booking.js';
import { listAffected, handleDisruption, shiftDates } from './disruption.js';
import { testkit } from './testkit.js';

export { testkit };

const plugin = {
  name: 'cruises',
  label: { en: 'Cruises', ar: 'رحلات بحرية' },
  migrations,
  seed,
  suppliers,
  init(ctx) {
    for (const s of suppliers) {
      s.dbRef = ctx.db;
      try { if (ctx.suppliers?.get?.(s.name) !== s) ctx.suppliers?.register?.(s); } catch (e) { ctx.logger?.warn?.('cruise supplier register failed', { supplier: s.name, error: e.message }); }
      if (!s.ctx) s.ctx = ctx;
    }
  },
  routes,
  holdItem,
  extendHold,
  releaseHold,
  confirmItem,
  cancelItem,
  validateTravellers,
  listAffected,
  handleDisruption,
  shiftDates,
  testkit,
};

/** A cruise sails on fixed dates: moving it means a different sailing, handled by a consultant. */
plugin.changePolicy = () => ({ allowed: false, reason: 'A cruise sails on fixed dates. Ask us to move you to another sailing.' });

export default plugin;
