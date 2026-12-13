// OWNED BY AGENT 6 (CRUISES) — helpers for QA (Agent 10) and own verification.
//   createScenarioSailing(ctx, { cabins = 5, category = 'balcony', departInDays = 200, routeCode = 'AG7', lineCode = 'ACC', maxGuests = 4 })
//     → { sailingId, cabinIds, shipId }   a sailing on a dedicated scenario ship with EXACTLY `cabins` sellable cabins
//   soldCounts(ctx, sailingId) → { capacity, sold, held, duplicates }   (duplicates must always be 0)
//   holdParams(sailingId, cabinId, guests = 2) → basket `params` for POST /api/baskets/:id/items { product: 'cruises' }
import { newId } from '../../core/ids.js';
import { LINES, ROUTES, CATEGORIES } from './data.js';
import { insertShip, insertSailing } from './seed.js';

const DAY = 86_400_000;
const nowOf = (ctx) => (typeof ctx.now === 'function' ? ctx.now() : Date.now());

function ensureLines(db) {
  for (const l of LINES) {
    db.run(`INSERT OR IGNORE INTO crz_lines (id, code, name, supplier, gratuity_minor, price_factor, color) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      l.id, l.code, l.name, l.supplier, l.gratuityAed * 100, l.factor, l.color);
  }
}

export function createScenarioSailing(ctx, { cabins = 5, category = 'balcony', departInDays = 200, routeCode = 'AG7', lineCode = 'ACC', maxGuests = 4, sizeM2 = 22 } = {}) {
  if (!CATEGORIES.includes(category)) throw new Error(`category must be one of ${CATEGORIES.join(', ')}`);
  if (!ROUTES[routeCode]) throw new Error(`unknown routeCode ${routeCode}`);
  const { db } = ctx;
  const now = nowOf(ctx);
  return ctx.tx(() => {
    ensureLines(db);
    const line = db.get('SELECT * FROM crz_lines WHERE code = ?', lineCode);
    if (!line) throw new Error(`unknown lineCode ${lineCode}`);
    const shipId = newId('crz_ship_scn');
    const cabinRows = insertShip(db, {
      id: shipId, lineId: line.id, name: `Scenario ${shipId.slice(-6)}`, layout: [{ deck: 7, name: 'Scenario', rows: [[category, cabins, sizeM2, maxGuests, 1.0]] }], scenario: 1,
    });
    const d = new Date(now + departInDays * DAY);
    const day0 = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
    const sailingId = newId('crzs_scn');
    insertSailing(db, { id: sailingId, line, shipId, routeCode, day0, now });
    return { sailingId, shipId, cabinIds: cabinRows.map((c) => c.id) };
  });
}

export function soldCounts(ctx, sailingId) {
  const { db } = ctx;
  const now = nowOf(ctx);
  const s = db.get('SELECT ship_id FROM crz_sailings WHERE id = ?', sailingId);
  if (!s) throw new Error('unknown sailing');
  const capacity = db.get('SELECT COUNT(*) AS n FROM crz_cabins WHERE ship_id = ?', s.ship_id).n;
  const sold = db.get(`SELECT COUNT(*) AS n FROM crz_cabin_holds WHERE sailing_id = ? AND status = 'sold'`, sailingId).n;
  const held = db.get(`SELECT COUNT(*) AS n FROM crz_cabin_holds WHERE sailing_id = ? AND status = 'held' AND expires_at > ?`, sailingId, now).n;
  const duplicates = db.get(`SELECT COUNT(*) AS n FROM (SELECT cabin_id FROM crz_cabin_holds WHERE sailing_id = ?
      AND (status = 'sold' OR (status = 'held' AND expires_at > ?)) GROUP BY cabin_id HAVING COUNT(*) > 1)`, sailingId, now).n;
  return { capacity, sold, held, duplicates };
}

export const holdParams = (sailingId, cabinId, guests = 2) => ({ sailingId, cabinId, guests });

export const testkit = { createScenarioSailing, soldCounts, holdParams };
export default testkit;
