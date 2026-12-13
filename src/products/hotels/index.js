// OWNED BY AGENT 4 (Hotels) — ProductPlugin (ARCHITECTURE.md §5.1).
//
// Basket params for POST /api/baskets/:id/items { product: 'hotels', params }:
//   { hotelId, roomTypeId, board: 'RO'|'BB'|'HB'|'AI', ratePlan: 'flex'|'nonref', checkIn: 'YYYY-MM-DD', checkOut: 'YYYY-MM-DD', rooms, guests }
// (the room picker GET /api/hotels/:hotelId returns ready-made `holdParams` for every option).
import { migrations, seed, ensureInventory } from './schema.js';
import { suppliers } from './suppliers.js';
import { mountRoutes } from './routes.js';
import { holdItem, extendHold, releaseHold, confirmItem, cancelItem, shiftDates } from './booking.js';
import { listAffected, handleDisruption } from './disruption.js';
import { sweepExpired } from './store.js';
import { testkit } from './testkit.js';

export { testkit };

const plugin = {
  name: 'hotels',
  label: { en: 'Hotels', ar: 'فنادق' },
  migrations,
  suppliers,

  seed(ctx) { return seed(ctx); },

  init(ctx) {
    for (const s of suppliers) {
      if (ctx.suppliers?.get?.(s.name) !== s) {
        try { ctx.suppliers?.register?.(s); } catch (e) { ctx.logger?.warn?.('hotels: supplier register skipped', { supplier: s.name, error: e.message }); }
      }
      if (!s.ctx) s.ctx = ctx;
    }
    // The core seeds only a fresh DB; if hotels were added to an existing DB, seed our catalogue now (idempotent).
    if (ctx.config?.seedOnStart !== false && !ctx.db.get('SELECT COUNT(*) AS n FROM htl_hotels').n) seed(ctx);
    else if (ctx.db.get('SELECT COUNT(*) AS n FROM htl_room_types').n) ensureInventory(ctx);
    ctx.jobs?.every?.('hotels.sweepExpiredHolds', 30_000, () => { sweepExpired(ctx); });
    ctx.jobs?.every?.('hotels.rollInventory', 6 * 3_600_000, () => { ensureInventory(ctx); });
  },

  routes(router, ctx) { mountRoutes(router, ctx); },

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
};

/** Self-service date change: free on flexible rates, not allowed on non-refundable rates. */
plugin.changePolicy = (ctx, item) => {
  const h = ctx.db.get('SELECT rate_plan FROM htl_holds WHERE hold_ref = ?', String(item.data?.hotelHoldRef || item.holdRef || ''));
  if (h?.rate_plan === 'nonref') return { allowed: false, reason: 'Non-refundable rates cannot be changed. Ask us for help.' };
  return { allowed: true, feeAedMinor: 0, note: 'Free date change on this flexible rate (subject to availability).' };
};

export default plugin;
