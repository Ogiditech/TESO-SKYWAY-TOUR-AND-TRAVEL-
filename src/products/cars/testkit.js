// OWNED BY AGENT 5 (Cars) — helpers for QA (Agent 10) and our own scratch checks.
import { randomBytes } from 'node:crypto';
import { GROUP_BY_CODE } from './data.js';
import { seedInventory } from './schema.js';
import { reclaimExpired } from './inventory.js';
import { json } from './util.js';

/**
 * Create an isolated branch with EXACTLY `cars` cars of `group` on every day (other groups: `extraGroups` or 0).
 * @param {any} ctx
 * @param {{cars?:number, group?:string, days?:number, companyId?:string, locationKey?:string, extraGroups?:Record<string,number>, kind?:'airport'|'city', iata?:string}} [opts]
 *   locationKey: share a location with another scenario branch (to test switching company on disruption).
 * @returns {{branchId:string, group:string, companyId:string, locationKey:string, iata:string|null}}
 */
export function createScenarioBranch(ctx, { cars = 10, group = 'economy', days = 120, companyId = 'drs', locationKey, extraGroups = {}, kind = 'city', iata = null } = {}) {
  if (!GROUP_BY_CODE.has(group)) throw new Error(`unknown group ${group}`);
  const { db } = ctx;
  const company = db.get('SELECT id, name FROM car_companies WHERE id = ?', companyId);
  if (!company) throw new Error(`unknown company ${companyId} (seed cars first)`);
  const tag = randomBytes(4).toString('hex');
  const branchId = `cb_${companyId}_test_${tag}`;
  const loc = locationKey || `TEST-${tag.toUpperCase()}`;
  ctx.tx(() => {
    db.run(`INSERT INTO car_branches (id, company_id, location_key, kind, iata, city, country, name, address, opening_hours)
            VALUES (?, ?, ?, ?, ?, 'Testville', 'AE', ?, ?, '24 hours')`,
      branchId, companyId, loc, kind, iata, `${company.name} – Scenario ${tag}`, `Scenario Rd ${tag}, Testville`);
    for (const code of GROUP_BY_CODE.keys()) {
      const n = code === group ? cars : Math.max(0, Number(extraGroups[code] || 0));
      db.run('INSERT INTO car_fleet (branch_id, group_code, cars) VALUES (?, ?, ?)', branchId, code, n);
    }
    seedInventory(db, ctx.now(), days, branchId);
  });
  return { branchId, group, companyId, locationKey: loc, iata };
}

/**
 * Per-day stock of one branch/group, cross-checked against the holds ledger.
 * oversold = sold + held > capacity, or more live bookings (held/sold rows in car_holds) than capacity on that day.
 * @returns {{day:string, capacity:number, sold:number, held:number, activeBookings:number, oversold:boolean}[]}
 */
export function soldCounts(ctx, branchId, group) {
  const { db } = ctx;
  const rows = db.all('SELECT day, capacity, held, sold FROM car_inventory WHERE branch_id = ? AND group_code = ? ORDER BY day', branchId, group);
  const ledger = new Map();
  for (const h of db.all(`SELECT days_json FROM car_holds WHERE branch_id = ? AND group_code = ? AND status IN ('held', 'sold')`, branchId, group)) {
    for (const d of json(h.days_json, [])) ledger.set(d, (ledger.get(d) || 0) + 1);
  }
  return rows.map((r) => {
    const activeBookings = ledger.get(r.day) || 0;
    return { day: r.day, capacity: r.capacity, sold: r.sold, held: r.held, activeBookings,
      oversold: r.sold + r.held > r.capacity || activeBookings > r.capacity };
  });
}

/** Release every expired hold now (what the recurring sweep does). */
export function sweep(ctx) { return ctx.tx((db) => reclaimExpired(db, ctx.now())); }

/** Lift supplier closures on a branch (after a simulated "no car" disruption). */
export function reopenBranch(ctx, branchId) { return ctx.db.run('DELETE FROM car_closures WHERE branch_id = ?', branchId).changes; }

export const testkit = { createScenarioBranch, soldCounts, sweep, reopenBranch };
