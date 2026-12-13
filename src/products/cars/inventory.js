// OWNED BY AGENT 5 (Cars) — atomic per-day inventory operations (hard rule 1).
// Every function here is SYNCHRONOUS and must run inside ctx.tx() (BEGIN IMMEDIATE): a rental holds one car on
// EVERY day it touches via a conditional UPDATE ... WHERE sold + held < capacity; if any single day fails the
// whole transaction rolls back, so the same car can never be rented twice for overlapping dates.
import { AppError, Codes } from '../../core/errors.js';
import { json } from './util.js';

export function soldOut(details) {
  return new AppError(Codes.SOLD_OUT, 'No car of this group is available for every day of the rental', 409, details);
}

/** Create missing day rows (outside the seeded window) with capacity = fleet size. */
export function ensureRows(db, branchId, group, days) {
  const fleet = db.get('SELECT cars FROM car_fleet WHERE branch_id = ? AND group_code = ?', branchId, group);
  const cars = fleet ? fleet.cars : 0;
  for (const d of days) {
    db.run('INSERT OR IGNORE INTO car_inventory (branch_id, group_code, day, capacity, held, sold) VALUES (?, ?, ?, ?, 0, 0)', branchId, group, d, cars);
  }
}

export function isClosed(db, branchId, group, days) {
  const rows = db.all(`SELECT day FROM car_closures WHERE branch_id = ? AND (group_code = ? OR group_code = '*')`, branchId, group);
  if (!rows.length) return false;
  const set = new Set(days);
  return rows.some((r) => r.day === '*' || set.has(r.day));
}

/**
 * Expired holds never strand stock: return their cars to the pool (status → 'expired').
 * Scoped to one branch/group when given (called at the start of every hold), or global (sweep).
 * @returns {number} holds reclaimed
 */
export function reclaimExpired(db, now, scope = null) {
  const rows = scope
    ? db.all(`SELECT id FROM car_holds WHERE status = 'held' AND expires_at < ? AND branch_id = ? AND group_code = ?`, now, scope.branchId, scope.group)
    : db.all(`SELECT id FROM car_holds WHERE status = 'held' AND expires_at < ? LIMIT 500`, now);
  let n = 0;
  for (const { id } of rows) if (endHold(db, id, 'held', 'expired', now, { expiredBefore: now })) n++;
  return n;
}

/** Add one car on each day (column 'held' or 'sold'); throws SOLD_OUT if any day is full or closed. */
export function takeDays(db, branchId, group, days, col) {
  if (col !== 'held' && col !== 'sold') throw new Error('bad column');
  if (isClosed(db, branchId, group, days)) throw soldOut({ branchId, group, reason: 'closed' });
  ensureRows(db, branchId, group, days);
  for (const d of days) {
    const r = db.run(`UPDATE car_inventory SET ${col} = ${col} + 1
                       WHERE branch_id = ? AND group_code = ? AND day = ? AND sold + held < capacity`, branchId, group, d);
    if (r.changes !== 1) throw soldOut({ branchId, group, day: d });
  }
}

/** Remove one car on each day from a column (never below zero). */
export function giveDays(db, branchId, group, days, col) {
  if (col !== 'held' && col !== 'sold') throw new Error('bad column');
  let missing = 0;
  for (const d of days) {
    const r = db.run(`UPDATE car_inventory SET ${col} = ${col} - 1 WHERE branch_id = ? AND group_code = ? AND day = ? AND ${col} > 0`, branchId, group, d);
    if (r.changes !== 1) missing++;
  }
  return missing;
}

export function holdRow(db, id) {
  const h = db.get('SELECT * FROM car_holds WHERE id = ?', id);
  if (!h) return null;
  return {
    id: h.id, basketId: h.basket_id, userId: h.user_id, companyId: h.company_id, branchId: h.branch_id, dropOffBranchId: h.dropoff_branch_id,
    group: h.group_code, pickUpAt: h.pick_up_at, dropOffAt: h.drop_off_at, days: json(h.days_json, []), driverAge: h.driver_age,
    extras: json(h.extras_json, []), priceMinor: h.price_minor, quote: json(h.quote_json, {}), status: h.status, supplier: h.supplier,
    supplierHoldRef: h.supplier_hold_ref, supplierRef: h.supplier_ref, rebookEvent: h.rebook_event, history: json(h.history_json, []),
    expiresAt: h.expires_at, createdAt: h.created_at, updatedAt: h.updated_at,
  };
}

/** Insert a hold and take one car on every day (inside tx). */
export function createHold(db, now, h) {
  reclaimExpired(db, now, { branchId: h.branchId, group: h.group });
  takeDays(db, h.branchId, h.group, h.days, 'held');
  db.run(`INSERT INTO car_holds (id, basket_id, user_id, company_id, branch_id, dropoff_branch_id, group_code, pick_up_at, drop_off_at, days_json,
            driver_age, extras_json, price_minor, quote_json, status, supplier, history_json, expires_at, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'held', ?, ?, ?, ?, ?)`,
    h.id, h.basketId ?? null, h.userId ?? null, h.companyId, h.branchId, h.dropOffBranchId, h.group, h.pickUpAt, h.dropOffAt, JSON.stringify(h.days),
    h.driverAge, JSON.stringify(h.extras || []), h.priceMinor, JSON.stringify(h.quote || {}), h.supplier,
    JSON.stringify([{ at: now, event: 'held' }]), h.expiresAt, now, now);
}

/**
 * Conditional status transition that gives the hold's cars back. Exactly one caller wins.
 * @param {'held'|'sold'} from @param {string} to
 * @returns {boolean} true if this call made the transition
 */
export function endHold(db, id, from, to, now, { expiredBefore } = {}) {
  const r = expiredBefore != null
    ? db.run(`UPDATE car_holds SET status = ?, updated_at = ? WHERE id = ? AND status = ? AND expires_at < ?`, to, now, id, from, expiredBefore)
    : db.run(`UPDATE car_holds SET status = ?, updated_at = ? WHERE id = ? AND status = ?`, to, now, id, from);
  if (r.changes !== 1) return false;
  const h = holdRow(db, id);
  giveDays(db, h.branchId, h.group, h.days, from);
  appendHistory(db, id, now, { event: to });
  return true;
}

/** held → sold for every day (inside tx). Returns false if the hold is not 'held' any more. */
export function sellHold(db, id, supplierRef, now) {
  const r = db.run(`UPDATE car_holds SET status = 'sold', supplier_ref = ?, updated_at = ? WHERE id = ? AND status = 'held'`, supplierRef, now, id);
  if (r.changes !== 1) return false;
  const h = holdRow(db, id);
  for (const d of h.days) {
    const u = db.run(`UPDATE car_inventory SET held = held - 1, sold = sold + 1 WHERE branch_id = ? AND group_code = ? AND day = ? AND held > 0`, h.branchId, h.group, d);
    if (u.changes !== 1) throw new AppError(Codes.CONFLICT, 'Car inventory is inconsistent for this hold', 409);
  }
  appendHistory(db, id, now, { event: 'sold', supplierRef });
  return true;
}

/**
 * Move a held/sold booking to another branch / group / company / dates atomically (inside tx):
 * give the old days back, then take the new ones; if any new day is unavailable the caller's tx rolls back.
 */
export function moveHold(db, id, now, to, event) {
  const h = holdRow(db, id);
  const col = h.status === 'sold' ? 'sold' : h.status === 'held' ? 'held' : null;
  if (!col) throw new AppError(Codes.CONFLICT, `Car booking is ${h.status}`, 409);
  giveDays(db, h.branchId, h.group, h.days, col);
  reclaimExpired(db, now, { branchId: to.branchId, group: to.group });
  takeDays(db, to.branchId, to.group, to.days, col);
  db.run(`UPDATE car_holds SET company_id = ?, branch_id = ?, dropoff_branch_id = ?, group_code = ?, pick_up_at = ?, drop_off_at = ?, days_json = ?,
            supplier = ?, supplier_ref = COALESCE(?, supplier_ref), rebook_event = COALESCE(?, rebook_event), updated_at = ? WHERE id = ?`,
    to.companyId, to.branchId, to.dropOffBranchId, to.group, to.pickUpAt, to.dropOffAt, JSON.stringify(to.days),
    to.supplier, to.supplierRef ?? null, to.rebookEvent ?? null, now, id);
  appendHistory(db, id, now, { ...event, from: { companyId: h.companyId, branchId: h.branchId, group: h.group, pickUpAt: h.pickUpAt, supplierRef: h.supplierRef } });
  return holdRow(db, id);
}

export function appendHistory(db, id, now, entry) {
  const row = db.get('SELECT history_json FROM car_holds WHERE id = ?', id);
  const hist = json(row?.history_json, []);
  hist.push({ at: now, ...entry });
  db.run('UPDATE car_holds SET history_json = ? WHERE id = ?', JSON.stringify(hist.slice(-50)), id);
}
