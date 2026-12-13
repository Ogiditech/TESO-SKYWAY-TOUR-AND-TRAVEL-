// OWNED BY AGENT 5 (Cars) — ProductPlugin 'cars' (ARCHITECTURE.md §5.1).
// Hard rule 1: stock per car group per branch per DAY (car_inventory). A hold takes one car on EVERY day of the
// rental inside one BEGIN IMMEDIATE transaction with `WHERE sold + held < capacity`, all-or-nothing, so the same car
// is never rented twice for overlapping dates. Expired holds are reclaimed before every hold, ignored by search,
// and swept every 15 s.
// Hard rule 4: "branch has no car" → free upgrade to the next group at the same branch → same-or-better car at
// another company at the same location → one-tap refund.
import { migrations, seed, seedInventory } from './schema.js';
import { suppliers } from './suppliers.js';
import { holdItem, extendHold, releaseHold, confirmItem, cancelItem, shiftDates } from './booking.js';
import { listAffected, handleDisruption } from './disruption.js';
import { routes } from './routes.js';
import { reclaimExpired } from './inventory.js';
import { testkit } from './testkit.js';

export { testkit };

const plugin = {
  name: 'cars',
  label: { en: 'Cars', ar: 'تأجير السيارات' },
  migrations,
  suppliers,
  seed(ctx, opts = {}) { seed(ctx, opts); },
  init(ctx) {
    // The DB may predate this module (core seeds only fresh DBs): seed our reference data if missing,
    // and keep ~120 days of inventory rows ahead of today (INSERT OR IGNORE, idempotent).
    try {
      if (!ctx.db.get('SELECT id FROM car_companies LIMIT 1')) seed(ctx, {});
      else ctx.tx((db) => seedInventory(db, ctx.now(), 120));
    } catch (e) { ctx.logger?.error?.('cars init seed failed', { error: e.message }); }
    ctx.jobs?.every?.('cars.sweep', 15_000, () => {
      const n = ctx.tx((db) => reclaimExpired(db, ctx.now()));
      if (n) ctx.logger?.debug?.('car holds expired', { count: n });
    });
  },
  routes,
  holdItem,
  extendHold,
  releaseHold,
  confirmItem,
  cancelItem,
  listAffected,
  handleDisruption,
  shiftDates,
  testkit,
};

/** Self-service date change: free, subject to cars being available on the new days. */
plugin.changePolicy = () => ({ allowed: true, feeAedMinor: 0, note: 'Free change, subject to availability.' });

export default plugin;
