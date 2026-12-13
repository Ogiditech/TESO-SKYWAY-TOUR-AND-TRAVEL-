// OWNED BY AGENT 6 (CRUISES) — read helpers over crz_ tables (no writes here except where noted).
import { PORTS, DESTINATIONS, CATEGORY_RANK } from './data.js';

/** SQL fragment: cabin c is taken on sailing s (sold, or held and not expired). Params: (now). */
export const TAKEN_SQL = `EXISTS (SELECT 1 FROM crz_cabin_holds h WHERE h.sailing_id = s.id AND h.cabin_id = c.id
  AND (h.status = 'sold' OR (h.status = 'held' AND h.expires_at > ?)))`;

export function sailing(db, id) { return db.get('SELECT * FROM crz_sailings WHERE id = ?', String(id)); }
export function line(db, id) { return db.get('SELECT * FROM crz_lines WHERE id = ?', id); }
export function ship(db, id) { return db.get('SELECT * FROM crz_ships WHERE id = ?', id); }
export function cabin(db, id) { return db.get('SELECT * FROM crz_cabins WHERE id = ?', String(id)); }
export function fare(db, sailingId, category) {
  return db.get('SELECT fare_minor FROM crz_sailing_prices WHERE sailing_id = ? AND category = ?', sailingId, category)?.fare_minor ?? null;
}
export function holdByRef(db, holdRef) { return db.get('SELECT * FROM crz_cabin_holds WHERE hold_ref = ?', holdRef); }

/** The current sold/active row behind a basket item or trip item. */
export function currentHoldFor(db, item) {
  if (item?.tripId || item?.basketItemId) {
    const byTrip = db.get(`SELECT * FROM crz_cabin_holds WHERE trip_item_id = ? ORDER BY CASE status WHEN 'sold' THEN 0 ELSE 1 END, created_at DESC LIMIT 1`, item.id);
    if (byTrip) return byTrip;
  }
  return item?.holdRef ? holdByRef(db, item.holdRef) : null;
}

export function itinerary(s) { return JSON.parse(s.itinerary_json || '[]'); }
export function portName(code) { return code ? (PORTS[code]?.name ?? code) : 'At sea'; }
export function destName(code) { return DESTINATIONS[code]?.name ?? code; }

/**
 * Free cabins per category for many sailings at once.
 * @returns {Map<string, Map<string,{free:number, minFactor:number}>>}
 */
export function availability(db, sailingIds, { guests = 1, now = Date.now() } = {}) {
  const out = new Map();
  if (!sailingIds.length) return out;
  for (let i = 0; i < sailingIds.length; i += 400) {
    const chunk = sailingIds.slice(i, i + 400);
    const rows = db.all(`SELECT s.id AS sid, c.category AS cat, COUNT(*) AS free, MIN(c.price_factor) AS minf
      FROM crz_sailings s JOIN crz_cabins c ON c.ship_id = s.ship_id
      WHERE s.id IN (${chunk.map(() => '?').join(',')}) AND c.max_guests >= ? AND NOT ${TAKEN_SQL}
      GROUP BY s.id, c.category`, ...chunk, guests, now);
    for (const r of rows) {
      if (!out.has(r.sid)) out.set(r.sid, new Map());
      out.get(r.sid).set(r.cat, { free: r.free, minFactor: r.minf });
    }
  }
  return out;
}

/** Cabins of a sailing's ship with state free/held/sold (expired holds count as free). */
export function deckCabins(db, s, now = Date.now()) {
  return db.all(`SELECT c.*,
      (SELECT h.status FROM crz_cabin_holds h WHERE h.sailing_id = ? AND h.cabin_id = c.id
         AND (h.status = 'sold' OR (h.status = 'held' AND h.expires_at > ?)) LIMIT 1) AS hstate
    FROM crz_cabins c WHERE c.ship_id = ? ORDER BY c.deck, c.number`, s.id, now, s.ship_id);
}

/** Find one free cabin of a category on a sailing (used by automatic rebooking). Call inside tx. */
export function freeCabin(db, s, { category, guests, minFactor = 0, now = Date.now() }) {
  return db.get(`SELECT c.* FROM crz_cabins c JOIN crz_sailings s ON s.id = ?
     WHERE c.ship_id = s.ship_id AND c.category = ? AND c.max_guests >= ? AND NOT ${TAKEN_SQL}
     ORDER BY (c.price_factor >= ?) DESC, c.price_factor ASC, c.number LIMIT 1`, s.id, category, guests, now, minFactor);
}

export const rank = (cat) => CATEGORY_RANK[cat] ?? -1;
