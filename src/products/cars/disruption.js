// OWNED BY AGENT 5 (Cars) — "branch has no car" disruptions (hard rule 4).
// resource = { branchId, day?, group? }   (day: 'YYYY-MM-DD' or epoch ms; no group = the whole branch is out)
// Order of preference, always at no extra cost (priceDeltaMinor = 0):
//   1. upgrade to the next car group available at the same branch for every day of the rental;
//   2. the same-or-better group at another company at the same location;
//   3. one-tap full refund.
import { validation } from '../../core/errors.js';
import { allGroups, getBranch, getGroup, getCompany, branchAvailability, branchFromRow } from './quote.js';
import { supplierFor } from './suppliers.js';
import { holdRow, moveHold } from './inventory.js';
import { describe, voucherFor, titleFor } from './booking.js';
import { dayOf, json } from './util.js';

function normResource(resource = {}) {
  const branchId = resource.branchId || resource.branch;
  if (!branchId) throw validation('cars disruption needs resource.branchId');
  let day = resource.day ?? null;
  if (day != null && day !== '') day = typeof day === 'number' || /^\d{10,14}$/.test(String(day)) ? dayOf(Number(day)) : String(day).slice(0, 10);
  else day = null;
  return { branchId: String(branchId), day, group: resource.group || resource.groupCode || null };
}

/** Trip items hit by the event. A 'cancel' also closes the branch/group/day for new rentals. */
export async function listAffected(ctx, event) {
  const { db } = ctx;
  const r = normResource(event.resource);
  if (event.kind === 'cancel') {
    db.run(`INSERT OR IGNORE INTO car_closures (branch_id, group_code, day, disruption_id, created_at) VALUES (?, ?, ?, ?, ?)`,
      r.branchId, r.group || '*', r.day || '*', event.id ?? null, ctx.now());
  }
  const holds = db.all(`SELECT id, days_json FROM car_holds WHERE status = 'sold' AND branch_id = ? ${r.group ? 'AND group_code = ?' : ''}`,
    ...(r.group ? [r.branchId, r.group] : [r.branchId]))
    .filter((h) => !r.day || json(h.days_json, []).includes(r.day));
  if (!holds.length) return [];
  const ids = [];
  for (let i = 0; i < holds.length; i += 400) {
    const chunk = holds.slice(i, i + 400).map((h) => h.id);
    for (const row of db.all(`SELECT id FROM trip_items WHERE product = 'cars' AND hold_ref IN (${chunk.map(() => '?').join(',')})
                               AND status NOT IN ('cancelled', 'refunded')`, ...chunk)) ids.push(row.id);
  }
  return ids;
}

/** Candidate replacements in order of preference. */
function candidates(ctx, h, r) {
  const { db } = ctx;
  const groups = allGroups(db);
  const cur = getGroup(db, h.group);
  const branch = getBranch(db, h.branchId);
  const drop = getBranch(db, h.dropOffBranchId);
  const roundTrip = h.branchId === h.dropOffBranchId;
  const out = [];
  // 1. same branch, next groups up (only if the event is limited to one group).
  if (r.group) {
    for (const g of groups.filter((x) => x.rank > cur.rank)) {
      out.push({ kind: 'upgrade', companyId: h.companyId, branch, dropBranch: drop, group: g });
    }
  }
  // 2. other companies at the same location, same-or-better group.
  const others = db.all(`SELECT b.*, c.rating AS c_rating, c.price_factor AS c_pf FROM car_branches b JOIN car_companies c ON c.id = b.company_id
                         WHERE b.location_key = ? AND b.company_id <> ? AND b.active = 1 AND c.active = 1
                         ORDER BY c.rating DESC, c.price_factor ASC`, branch.locationKey, h.companyId);
  for (const g of groups.filter((x) => x.rank >= cur.rank)) {
    for (const o of others) {
      const ob = branchFromRow(o);
      let od = ob;
      if (!roundTrip) {
        const dr = db.get('SELECT * FROM car_branches WHERE company_id = ? AND location_key = ? AND active = 1', o.company_id, drop.locationKey);
        if (!dr) continue;
        od = branchFromRow(dr);
      }
      out.push({ kind: 'switch', companyId: o.company_id, branch: ob, dropBranch: od, group: g });
    }
  }
  return out;
}

function rebookedOutcome(ctx, item, h, message) {
  const d = describe(ctx, h);
  return {
    itemId: item.id, outcome: 'rebooked', message,
    replacement: { supplierRef: h.supplierRef, title: d.title, startAt: h.pickUpAt, endAt: h.dropOffAt, data: { car: d, holdRef: h.id },
      documents: [voucherFor(ctx, h)], priceDeltaMinor: 0 },
  };
}

async function handleOne(ctx, event, item) {
  const { db } = ctx;
  const h = holdRow(db, item.holdRef);
  if (!h) return { itemId: item.id, outcome: 'needs_human', message: 'Car booking record not found' };
  if (h.rebookEvent && h.rebookEvent === event.id) {
    return rebookedOutcome(ctx, item, h, 'Your car booking was changed at no extra cost.'); // retry of a finished move
  }
  if (h.status !== 'sold') return { itemId: item.id, outcome: 'needs_human', message: `Car booking is ${h.status}` };
  const r = normResource(event.resource);
  const oldGroup = getGroup(db, h.group);
  const oldBranch = getBranch(db, h.branchId);
  let supplierFailures = 0;
  for (const c of candidates(ctx, h, r)) {
    // Cheap read-only pre-check, then the authoritative atomic move.
    const free = branchAvailability(db, c.branch.id, h.days, ctx.now()).get(c.group.code) || 0;
    if (free <= 0) continue;
    const supplier = supplierFor(ctx, c.companyId);
    let supplierRef;
    try {
      ({ supplierRef } = await supplier.confirm(`${h.id}:${event.id}`)); // idempotent per (booking, event)
    } catch (e) {
      supplierFailures++;
      ctx.logger?.warn?.('car rebook supplier confirm failed', { supplier: supplier.name, code: e.code });
      continue;
    }
    let moved;
    try {
      moved = ctx.tx((tdb) => moveHold(tdb, h.id, ctx.now(), {
        companyId: c.companyId, branchId: c.branch.id, dropOffBranchId: c.dropBranch.id, group: c.group.code,
        pickUpAt: h.pickUpAt, dropOffAt: h.dropOffAt, days: h.days, supplier: supplier.name, supplierRef, rebookEvent: event.id,
      }, { event: 'disruption_rebooked', disruptionId: event.id, kind: c.kind }));
    } catch (e) {
      if (e.code !== 'SOLD_OUT') throw e;
      supplier.cancel(supplierRef).catch(() => {});
      continue; // lost a race for the last car → next candidate
    }
    if (c.companyId !== h.companyId && h.supplierRef) {
      supplierFor(ctx, h.companyId)?.cancel(h.supplierRef).catch(() => {});
    }
    const company = getCompany(db, c.companyId);
    const message = c.kind === 'upgrade'
      ? `Your ${oldGroup.label} car at ${oldBranch.name} is not available. We upgraded you to ${c.group.label} (${c.group.models[0]} or similar) at no extra cost.`
      : `${oldBranch.name} has no car for your dates. We moved your rental to ${company.name} at the same location: ${titleFor(company, c.group)}, at no extra cost.`;
    return rebookedOutcome(ctx, item, moved, message);
  }
  if (supplierFailures > 0) {
    // Some alternative was only blocked by a supplier error: let the job retry (core falls back to needs_human).
    const e = new Error('Car rental suppliers unavailable during rebooking'); e.code = 'SUPPLIER_ERROR'; throw e;
  }
  return { itemId: item.id, outcome: 'refund_offered',
    message: `${oldBranch.name} has no ${oldGroup.label} car for your dates and no same-or-better car is available nearby. Tap for a full refund.` };
}

export async function handleDisruption(ctx, { event, items }) {
  const out = [];
  for (const item of items) out.push(await handleOne(ctx, event, item));
  return out;
}
