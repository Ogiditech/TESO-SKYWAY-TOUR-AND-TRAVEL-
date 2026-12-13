// OWNED BY AGENT 4 (Hotels) — migrations (htl_ prefix), seed and rolling inventory horizon.
import { buildCatalogue } from './data.js';
import { addDays, todayUtc, INVENTORY_HORIZON_DAYS } from './util.js';

export const migrations = [
  {
    id: 'hotels-001-init',
    up(db) {
      db.exec(`
        CREATE TABLE htl_landmarks (
          id TEXT PRIMARY KEY,
          name TEXT NOT NULL,
          area TEXT,
          city TEXT NOT NULL,
          lat REAL NOT NULL,
          lng REAL NOT NULL
        );
        CREATE INDEX idx_htl_landmarks_city ON htl_landmarks(city);

        CREATE TABLE htl_hotels (
          id TEXT PRIMARY KEY,
          supplier TEXT NOT NULL,
          chain TEXT,
          name TEXT NOT NULL,
          city TEXT NOT NULL,
          area TEXT,
          near_landmark TEXT,
          address TEXT,
          lat REAL NOT NULL,
          lng REAL NOT NULL,
          stars INTEGER NOT NULL CHECK (stars BETWEEN 1 AND 5),
          guest_rating REAL,
          review_count INTEGER NOT NULL DEFAULT 0,
          tz_offset_min INTEGER NOT NULL DEFAULT 240,
          free_cancel_days INTEGER NOT NULL DEFAULT 2,
          boards_json TEXT NOT NULL DEFAULT '["RO"]',
          amenities_json TEXT NOT NULL DEFAULT '[]',
          photos_json TEXT NOT NULL DEFAULT '[]',
          description TEXT,
          active INTEGER NOT NULL DEFAULT 1,
          created_at INTEGER NOT NULL
        );
        CREATE INDEX idx_htl_hotels_city ON htl_hotels(city, active);

        CREATE TABLE htl_room_types (
          id TEXT PRIMARY KEY,
          hotel_id TEXT NOT NULL REFERENCES htl_hotels(id),
          code TEXT NOT NULL,
          name TEXT NOT NULL,
          max_occupancy INTEGER NOT NULL CHECK (max_occupancy >= 1),
          bed TEXT,
          size_sqm INTEGER,
          base_rate_minor INTEGER NOT NULL CHECK (base_rate_minor >= 0),
          capacity INTEGER NOT NULL CHECK (capacity >= 0),
          UNIQUE (hotel_id, code)
        );
        CREATE INDEX idx_htl_rt_hotel ON htl_room_types(hotel_id);

        -- One row per room type per night. held/sold are counters guarded by conditional UPDATEs inside
        -- BEGIN IMMEDIATE transactions; the CHECK is a last line of defence: the DB itself refuses an oversell.
        CREATE TABLE htl_inventory (
          room_type_id TEXT NOT NULL REFERENCES htl_room_types(id),
          night TEXT NOT NULL,
          capacity INTEGER NOT NULL,
          held INTEGER NOT NULL DEFAULT 0,
          sold INTEGER NOT NULL DEFAULT 0,
          PRIMARY KEY (room_type_id, night),
          CHECK (held >= 0 AND sold >= 0 AND capacity >= 0 AND held + sold <= capacity)
        ) WITHOUT ROWID;

        -- Every hold / booking. status: held → confirmed | released | expired ; confirmed → cancelled | moved.
        -- origin_ref = holdRef of the original basket item (trip_items.hold_ref) so rebooked/shifted rows stay traceable.
        CREATE TABLE htl_holds (
          hold_ref TEXT PRIMARY KEY,
          origin_ref TEXT NOT NULL,
          basket_id TEXT,
          user_id TEXT,
          supplier TEXT NOT NULL,
          hotel_id TEXT NOT NULL REFERENCES htl_hotels(id),
          room_type_id TEXT NOT NULL REFERENCES htl_room_types(id),
          board TEXT NOT NULL,
          rate_plan TEXT NOT NULL,
          check_in TEXT NOT NULL,
          check_out TEXT NOT NULL,
          nights INTEGER NOT NULL,
          rooms INTEGER NOT NULL CHECK (rooms >= 1),
          guests INTEGER NOT NULL CHECK (guests >= 1),
          price_minor INTEGER NOT NULL,
          net_minor INTEGER NOT NULL,
          free_cancel_until INTEGER,
          status TEXT NOT NULL DEFAULT 'held',
          expires_at INTEGER,
          supplier_hold_ref TEXT,
          supplier_ref TEXT,
          refundable_minor INTEGER,
          moved_to TEXT,
          moved_event TEXT,
          reason TEXT,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        );
        CREATE INDEX idx_htl_holds_active ON htl_holds(room_type_id, status, expires_at);
        CREATE INDEX idx_htl_holds_expiry ON htl_holds(status, expires_at);
        CREATE INDEX idx_htl_holds_hotel ON htl_holds(hotel_id, status, check_in);
        CREATE INDEX idx_htl_holds_origin ON htl_holds(origin_ref);

        -- Stop-sell periods (hotel closed / overbooked), recorded from disruption events. to_night exclusive.
        CREATE TABLE htl_closures (
          id TEXT PRIMARY KEY,
          hotel_id TEXT NOT NULL,
          room_type_id TEXT,
          from_night TEXT NOT NULL,
          to_night TEXT NOT NULL,
          reason TEXT,
          created_at INTEGER NOT NULL
        );
        CREATE INDEX idx_htl_closures_hotel ON htl_closures(hotel_id, from_night);
      `);
    },
  },
];

/**
 * Make sure every room type has inventory rows from today to today+horizon (INSERT OR IGNORE: never touches
 * existing counters). Called by seed, init and a recurring task so the horizon keeps rolling forward.
 */
export function ensureInventory(ctx, { horizonDays = INVENTORY_HORIZON_DAYS, roomTypeId = null } = {}) {
  const { db } = ctx;
  const start = todayUtc(ctx.now());
  const end = addDays(start, horizonDays + 1);
  const last = roomTypeId
    ? db.all('SELECT rt.id, rt.capacity, MAX(i.night) AS last FROM htl_room_types rt LEFT JOIN htl_inventory i ON i.room_type_id = rt.id WHERE rt.id = ? GROUP BY rt.id', roomTypeId)
    : db.all('SELECT rt.id, rt.capacity, MAX(i.night) AS last FROM htl_room_types rt LEFT JOIN htl_inventory i ON i.room_type_id = rt.id GROUP BY rt.id');
  let inserted = 0;
  ctx.tx(() => {
    const ins = db.prepare('INSERT OR IGNORE INTO htl_inventory (room_type_id, night, capacity, held, sold) VALUES (?, ?, ?, 0, 0)');
    for (const rt of last) {
      let night = rt.last && rt.last >= start ? addDays(rt.last, 1) : start;
      for (; night < end; night = addDays(night, 1)) inserted += ins.run(rt.id, night, rt.capacity).changes;
    }
  });
  return inserted;
}

/** Idempotent seed: catalogue once, inventory horizon always topped up. */
export function seed(ctx) {
  const { db } = ctx;
  const has = db.get('SELECT COUNT(*) AS n FROM htl_hotels').n;
  if (!has) {
    const { hotels, roomTypes, landmarks } = buildCatalogue();
    const t = ctx.now();
    ctx.tx(() => {
      const insL = db.prepare('INSERT OR IGNORE INTO htl_landmarks (id, name, area, city, lat, lng) VALUES (?, ?, ?, ?, ?, ?)');
      for (const l of landmarks) insL.run(l.id, l.name, l.area, l.city, l.lat, l.lng);
      const insH = db.prepare(`INSERT OR IGNORE INTO htl_hotels (id, supplier, chain, name, city, area, near_landmark, address, lat, lng, stars, guest_rating,
          review_count, tz_offset_min, free_cancel_days, boards_json, amenities_json, photos_json, description, active, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?)`);
      for (const h of hotels) {
        insH.run(h.id, h.supplier, h.chain, h.name, h.city, h.area, h.nearLandmark, h.address, h.lat, h.lng, h.stars, h.guestRating, h.reviewCount,
          h.tzOffsetMin, h.freeCancelDays, JSON.stringify(h.boards), JSON.stringify(h.amenities), JSON.stringify(h.photos), h.description, t);
      }
      const insR = db.prepare(`INSERT OR IGNORE INTO htl_room_types (id, hotel_id, code, name, max_occupancy, bed, size_sqm, base_rate_minor, capacity)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`);
      for (const r of roomTypes) insR.run(r.id, r.hotelId, r.code, r.name, r.maxOccupancy, r.bed, r.sizeSqm, r.baseRateMinor, r.capacity);
    });
    ctx.logger?.info?.('hotels seeded', { hotels: hotels.length, roomTypes: roomTypes.length, landmarks: landmarks.length });
  }
  const added = ensureInventory(ctx);
  return { inventoryRowsAdded: added };
}
