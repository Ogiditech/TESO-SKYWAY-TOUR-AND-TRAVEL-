// OWNED BY AGENT 6 (CRUISES) — supplier disruptions on a sailing (hard rule 4).
//   event.resource = { sailingId }
//   kind 'change' → itinerary updated (ports changed); every affected booking gets 'refund_offered' with three options:
//                   keep the new itinerary, move to an alternative sailing, or a one-tap full refund.
//   kind 'cancel' → whole trip moved to an alternative sailing (same line + destination, similar dates) in the
//                   same or a better category at no extra cost → 'rebooked'; otherwise 'refund_offered'.
// Applying the event to crz_sailings is idempotent (last_event_id), so fan-out retries are safe.
import { AppError } from '../../core/errors.js';
import { newId } from '../../core/ids.js';
import * as repo from './repo.js';
import { ALTERNATE_PORTS, PORTS, CATEGORIES, CATEGORY_LABEL } from './data.js';
import { supplierFor, buildConfirmation } from './booking.js';
import { DAY_MS, FINAL_PAYMENT_DAYS } from './pricing.js';

const nowOf = (ctx) => (typeof ctx.now === 'function' ? ctx.now() : Date.now());
const fmtDate = (ms) => new Date(ms).toISOString().slice(0, 10);
const catLabel = (c) => CATEGORY_LABEL[c]?.en ?? c;
class NoFit extends Error {}

/** Build the changed itinerary for a 'change' event. */
function changedItinerary(s, event) {
  const days = repo.itinerary(s);
  const det = event.details || {};
  const requested = Array.isArray(det.itinerary) ? det.itinerary : Array.isArray(det.changes) ? det.changes : null;
  const changes = new Map();
  if (requested) {
    for (const r of requested) {
      const day = Number(r.day);
      if (!Number.isInteger(day) || day < 1 || day > days.length) continue;
      const code = r.portCode !== undefined ? r.portCode : (r.port && PORTS[r.port] ? r.port : null);
      changes.set(day, code && PORTS[code] ? code : null);
    }
  } else {
    // Supplier gave no detail: drop the first intermediate port call and use a spare port (or a sea day).
    const target = days.find((d) => d.portCode && !d.embarkation && !d.disembarkation);
    if (target) {
      const used = new Set(days.map((d) => d.portCode));
      const alt = (ALTERNATE_PORTS[s.destination] || []).find((p) => !used.has(p)) || null;
      changes.set(target.day, alt);
    }
  }
  const out = days.map((d) => {
    if (!changes.has(d.day)) return d;
    const code = changes.get(d.day);
    if ((d.portCode ?? null) === code) return d;
    const base = { ...d, changedFrom: d.port, changeEventId: event.id };
    if (!code) return { ...base, port: 'At sea', portCode: null, arrive: null, depart: d.embarkation ? d.depart : null };
    return { ...base, port: PORTS[code].name, portCode: code, arrive: d.embarkation ? null : (d.arrive || '08:00'), depart: d.disembarkation ? null : (d.depart || '18:00') };
  });
  return out;
}

/** Apply the event to the sailing once. Returns the (current) sailing row. */
export function applyEvent(ctx, event) {
  const { db } = ctx;
  const sailingId = event?.resource?.sailingId;
  if (!sailingId) return null;
  const s = repo.sailing(db, sailingId);
  if (!s) return null;
  if (s.last_event_id === event.id) return s;
  ctx.tx(() => {
    const cur = repo.sailing(db, sailingId);
    if (cur.last_event_id === event.id) return;
    if (event.kind === 'cancel') {
      db.run(`UPDATE crz_sailings SET status = 'cancelled', last_event_id = ?, updated_at = ? WHERE id = ?`, event.id, nowOf(ctx), sailingId);
    } else {
      const it = changedItinerary(cur, event);
      db.run(`UPDATE crz_sailings SET itinerary_json = ?, version = version + 1, last_event_id = ?, updated_at = ? WHERE id = ?`,
        JSON.stringify(it), event.id, nowOf(ctx), sailingId);
    }
  });
  ctx.cache?.delPrefix?.('search:cruises');
  return repo.sailing(db, sailingId);
}

export async function listAffected(ctx, event) {
  const s = applyEvent(ctx, event);
  if (!s) return [];
  return ctx.db.all(`SELECT DISTINCT ti.id FROM crz_cabin_holds h
      JOIN trip_items ti ON (ti.id = h.trip_item_id OR (h.trip_item_id IS NULL AND ti.hold_ref = h.hold_ref))
      WHERE h.sailing_id = ? AND h.status = 'sold' AND ti.product = 'cruises' AND ti.status NOT IN ('cancelled','refunded')`, s.id).map((r) => r.id);
}

/** Alternative sailings: same line + destination, similar length, within ±28 days, preferring the same route and port. */
export function findAlternatives(db, s, { now = Date.now(), limit = 10 } = {}) {
  return db.all(`SELECT a.* FROM crz_sailings a JOIN crz_ships sh ON sh.id = a.ship_id
      WHERE a.line_id = ? AND a.destination = ? AND a.status = 'scheduled' AND a.id <> ? AND a.depart_at > ?
        AND ABS(a.depart_at - ?) <= ? AND ABS(a.nights - ?) <= 4
        AND sh.scenario = (SELECT scenario FROM crz_ships WHERE id = ?)
      ORDER BY (a.route_code = ?) DESC, (a.departure_port = ?) DESC, ABS(a.depart_at - ?) ASC, ABS(a.nights - ?) ASC LIMIT ?`,
  s.line_id, s.destination, s.id, now + 2 * DAY_MS, s.depart_at, 28 * DAY_MS, s.nights, s.ship_id,
  s.route_code, s.departure_port, s.depart_at, s.nights, limit);
}

function guestNamesOf(item) {
  const doc = (item.documents || []).find((d) => d.type === 'cruise-confirmation');
  return doc?.data?.guestNames || item.data?.guestNames || [];
}
function paidNowOf(item, hold) {
  const doc = (item.documents || []).find((d) => d.type === 'cruise-confirmation');
  return doc?.data?.depositPaidMinor ?? JSON.parse(hold.price_json || '{}').depositMinor ?? null;
}

async function withRetry(fn, attempts = 3) {
  for (let i = 0; ; i++) {
    try { return await fn(); } catch (e) { if (i + 1 >= attempts) throw e; await new Promise((r) => setTimeout(r, 100 * 2 ** i)); }
  }
}

export async function handleDisruption(ctx, { event, items }) {
  const { db } = ctx;
  const s = applyEvent(ctx, event);
  if (!s) return items.map((it) => ({ itemId: it.id, outcome: 'needs_human', message: 'The affected sailing could not be found' }));
  const now = nowOf(ctx);
  const ship = repo.ship(db, s.ship_id);
  const entries = items.map((item) => {
    // The booking row on THIS sailing (not a replacement created by an earlier attempt of this job).
    const hold = db.get(`SELECT * FROM crz_cabin_holds WHERE sailing_id = ? AND (trip_item_id = ? OR hold_ref = ?)
                         ORDER BY CASE status WHEN 'sold' THEN 0 WHEN 'cancelled' THEN 1 ELSE 2 END, created_at DESC LIMIT 1`, s.id, item.id, item.holdRef ?? '');
    if (hold && !hold.trip_item_id) db.run('UPDATE crz_cabin_holds SET trip_item_id = ? WHERE id = ? AND trip_item_id IS NULL', item.id, hold.id);
    return { item, hold };
  });
  const guestsTotal = entries.reduce((a, e) => a + (e.hold?.guests ?? e.item.data?.guests ?? 1), 0);
  const guestsText = guestsTotal === 1 ? 'the 1 guest' : `all ${guestsTotal} guests`;
  const alternatives = findAlternatives(db, s, { now, limit: 10 });

  if (event.kind === 'change') {
    const days = repo.itinerary(s);
    const changed = days.filter((d) => d.changeEventId === event.id);
    const changeText = changed.length ? changed.map((d) => `Day ${d.day}: ${d.changedFrom} → ${d.port}`).join(', ') : 'port times updated';
    const alts = alternatives.slice(0, 3).map((a) => ({ sailingId: a.id, departAt: a.depart_at, nights: a.nights, route: a.route_name, departurePort: repo.portName(a.departure_port) }));
    const altText = alts.length ? ` (e.g. ${alts.map((a) => `${fmtDate(a.departAt)}, ${a.nights} nights`).join('; ')})` : '';
    return entries.map(({ item, hold }) => {
      if (!hold) return { itemId: item.id, outcome: 'needs_human', message: 'Booking record not found for itinerary change' };
      const { data, documents } = buildConfirmation(db, { hold, supplierRef: item.supplierRef || hold.supplier_ref, guestNames: guestNamesOf(item), paidNowMinor: paidNowOf(item, hold) });
      const change = { disruptionId: event.id, at: now, changes: changed.map((d) => ({ day: d.day, from: d.changedFrom, to: d.port })), options: ['keep', 'alternative_sailing', 'refund'], alternatives: alts };
      ctx.trips.updateItem(item.id, { data: { itinerary: data.itinerary, itineraryVersion: data.itineraryVersion, itineraryChange: change }, documents },
        { event: 'itinerary_changed', disruptionId: event.id, changes: change.changes });
      return {
        itemId: item.id, outcome: 'refund_offered',
        replacement: { supplierRef: item.supplierRef, title: item.title, startAt: item.startAt, endAt: item.endAt, data: { ...data, itineraryChange: change }, documents, priceDeltaMinor: 0 },
        message: `${item.title}: the cruise line changed the itinerary (${changeText}). This affects ${guestsText} in your booking. `
          + `Choose one: keep the new itinerary (nothing to do), move to an alternative sailing at no extra cost${altText} via Help, or tap for a full refund.`,
      };
    });
  }

  // ---- cancel → rebook everyone in this trip on ONE alternative sailing, same-or-better category ----
  const live = entries.filter((e) => e.hold);
  let chosen = null; let placed = null;
  for (const alt of alternatives) {
    try {
      placed = ctx.tx(() => live.map(({ item, hold }) => {
        const existing = db.get(`SELECT * FROM crz_cabin_holds WHERE origin_event_id = ? AND trip_item_id = ? AND status = 'sold'`, event.id, item.id);
        if (existing) {
          if (existing.sailing_id !== alt.id) throw new NoFit('previous placement elsewhere');
          return { item, hold, next: existing };
        }
        const oldCabin = repo.cabin(db, hold.cabin_id);
        const startRank = repo.rank(oldCabin.category);
        let cab = null;
        for (const cat of CATEGORIES.filter((c) => repo.rank(c) >= startRank)) {
          cab = repo.freeCabin(db, alt, { category: cat, guests: hold.guests, minFactor: cat === oldCabin.category ? oldCabin.price_factor : 0, now });
          if (cab) break;
        }
        if (!cab) throw new NoFit('no cabin');
        const oldPrice = JSON.parse(hold.price_json || '{}');
        const finalDueAt = oldPrice.balanceMinor > 0 ? Math.max(now + DAY_MS, alt.depart_at - FINAL_PAYMENT_DAYS * DAY_MS) : null;
        const price = { ...oldPrice, finalDueAt, rebookedFrom: { sailingId: s.id, cabinId: hold.cabin_id } };
        const holdRef = newId('crzh');
        db.run(`INSERT INTO crz_cabin_holds (id, hold_ref, sailing_id, cabin_id, basket_id, user_id, guests, status, expires_at, price_json, supplier, trip_item_id, origin_event_id, created_at, updated_at)
                VALUES (?, ?, ?, ?, NULL, ?, ?, 'sold', ?, ?, ?, ?, ?, ?, ?)`,
          newId('crzr'), holdRef, alt.id, cab.id, hold.user_id, hold.guests, alt.return_at, JSON.stringify(price), hold.supplier, item.id, event.id, now, now);
        return { item, hold, next: repo.holdByRef(db, holdRef) };
      }));
      chosen = alt;
      break;
    } catch (e) {
      if (!(e instanceof NoFit) && !/UNIQUE/i.test(String(e.message))) throw e;
    }
  }

  // The cancelled sailing's cabins are void whatever happens next.
  const voidOld = () => ctx.tx(() => { for (const { hold } of live) db.run(`UPDATE crz_cabin_holds SET status = 'cancelled', updated_at = ? WHERE id = ? AND status IN ('held','sold')`, now, hold.id); });
  const refundAll = (why) => entries.map(({ item }) => ({ itemId: item.id, outcome: 'refund_offered',
    message: `${item.title} was cancelled by the cruise line. ${why} Tap for a one-tap full refund of everything paid for ${guestsText}, or ask us for other options.` }));

  if (!chosen || live.length < entries.length) {
    voidOld();
    return refundAll('We could not find another sailing of the same or a better cabin category with room for everyone.');
  }

  // Confirm the new cabins with the cruise line (idempotent per holdRef).
  const supplier = supplierFor(ctx, chosen.line_id);
  try {
    for (const p of placed) {
      if (p.next.supplier_ref) continue;
      const { supplierHoldRef } = await withRetry(() => supplier.hold({ holdRef: p.next.hold_ref, sailingId: chosen.id }));
      const { supplierRef } = await withRetry(() => supplier.confirm(supplierHoldRef));
      db.run('UPDATE crz_cabin_holds SET supplier_hold_ref = ?, supplier_ref = ?, updated_at = ? WHERE id = ?', supplierHoldRef, supplierRef, nowOf(ctx), p.next.id);
      p.next = repo.holdByRef(db, p.next.hold_ref);
    }
  } catch (e) {
    ctx.logger?.warn?.('cruise rebooking supplier confirm failed', { disruptionId: event.id, code: e.code });
    ctx.tx(() => { for (const p of placed) db.run(`UPDATE crz_cabin_holds SET status = 'cancelled', updated_at = ? WHERE id = ? AND status = 'sold'`, nowOf(ctx), p.next.id); });
    voidOld();
    return refundAll('The cruise line could not confirm an alternative sailing in time.');
  }
  voidOld();

  const newShip = repo.ship(db, chosen.ship_id);
  const deltaMs = chosen.depart_at - s.depart_at;
  const outcomes = [];
  for (const p of placed) {
    const { item, hold, next } = p;
    const cab = repo.cabin(db, next.cabin_id);
    const oldCab = repo.cabin(db, hold.cabin_id);
    const { data, documents } = buildConfirmation(db, { hold: next, supplierRef: next.supplier_ref, guestNames: guestNamesOf(item), paidNowMinor: paidNowOf(item, hold) });
    db.run('UPDATE crz_cabin_holds SET confirm_json = ? WHERE id = ?', JSON.stringify({ supplierRef: next.supplier_ref, documents, data }), next.id);
    const upgraded = repo.rank(cab.category) > repo.rank(oldCab.category);
    const title = `${newShip.name} · ${chosen.nights}-night ${chosen.route_name}`;
    const hasLinks = !!ctx.db.get('SELECT 1 AS x FROM trip_item_links WHERE to_item_id = ? OR from_item_id = ? LIMIT 1', item.id, item.id);
    // Linked flights (inbound and outbound) are moved by the core disruption pipeline via trips.shiftLinked,
    // which now walks links in both directions — shifting here as well would move them twice.
    outcomes.push({
      itemId: item.id, outcome: 'rebooked',
      replacement: {
        supplierRef: next.supplier_ref, title, startAt: chosen.depart_at, endAt: chosen.return_at, priceDeltaMinor: 0, documents,
        data: { ...data, cabinNumber: cab.number, departAt: chosen.depart_at, returnAt: chosen.return_at, finalDueAt: data.finalDueAt,
          rebookedFrom: { sailingId: s.id, cabin: oldCab.number, category: oldCab.category, disruptionId: event.id }, upgraded },
      },
      message: `${item.title} was cancelled by the cruise line. We moved ${guestsText} to ${title} departing ${fmtDate(chosen.depart_at)}, `
        + `cabin ${cab.number} (${catLabel(cab.category)}${upgraded ? ', upgraded' : ''}) at no extra cost.`
        + (deltaMs && hasLinks ? ' Linked flights are being moved to the new dates.' : '')
        + ' Prefer a refund? Ask us in the app.',
    });
  }
  // Items without a booking record (should not happen) go to a person.
  for (const { item, hold } of entries) if (!hold) outcomes.push({ itemId: item.id, outcome: 'needs_human', message: 'Booking record not found' });
  return outcomes;
}

/** A flight linked into a cruise moved: an earlier arrival is fine; a later one needs a person to check embarkation. */
export async function shiftDates(_ctx, { item, deltaMs }) {
  if (deltaMs <= 0) {
    return { startAt: item.startAt, endAt: item.endAt, message: 'Your cruise is unchanged — your new flight arrives earlier than before.' };
  }
  throw new AppError('NOT_SUPPORTED', 'Cruise departure cannot move with a later flight; a consultant will check your connection', 400);
}
