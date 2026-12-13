// OWNED BY AGENT 5 (Cars) — migrations and idempotent seed. Tables use the car_ prefix.
import { COMPANIES, LOCATIONS, PRESENCE, FLEET, GROUPS, OPENING_HOURS } from './data.js';
import { dayOf, DAY_MS } from './util.js';

export const migrations = [
  {
    id: 'cars-001-init',
    up(db) {
      db.exec(`
        CREATE TABLE car_companies (
          id TEXT PRIMARY KEY,
          code TEXT NOT NULL,
          name TEXT NOT NULL,
          supplier TEXT NOT NULL,
          rating REAL,
          price_factor REAL NOT NULL DEFAULT 1,
          phone TEXT,
          active INTEGER NOT NULL DEFAULT 1
        );
        CREATE TABLE car_branches (
          id TEXT PRIMARY KEY,
          company_id TEXT NOT NULL REFERENCES car_companies(id),
          location_key TEXT NOT NULL,
          kind TEXT NOT NULL,              -- airport | city
          iata TEXT,
          city TEXT NOT NULL,
          country TEXT NOT NULL,
          name TEXT NOT NULL,
          address TEXT NOT NULL,
          opening_hours TEXT,
          active INTEGER NOT NULL DEFAULT 1
        );
        CREATE INDEX idx_car_branches_iata ON car_branches(iata);
        CREATE INDEX idx_car_branches_loc ON car_branches(location_key);
        CREATE INDEX idx_car_branches_city ON car_branches(city);

        CREATE TABLE car_groups (
          code TEXT PRIMARY KEY,
          rank INTEGER NOT NULL UNIQUE,
          label TEXT NOT NULL,
          seats INTEGER NOT NULL,
          bags INTEGER NOT NULL,
          doors INTEGER NOT NULL,
          transmission TEXT NOT NULL,
          base_day_minor INTEGER NOT NULL,
          models_json TEXT NOT NULL
        );

        -- Fleet size per branch and group = default capacity of a day row (rows are created lazily outside the seeded window).
        CREATE TABLE car_fleet (
          branch_id TEXT NOT NULL REFERENCES car_branches(id),
          group_code TEXT NOT NULL REFERENCES car_groups(code),
          cars INTEGER NOT NULL CHECK (cars >= 0),
          PRIMARY KEY (branch_id, group_code)
        );

        -- Stock per group per branch per day (hard rule 1). The CHECK is a last line of defence behind the
        -- conditional UPDATE ... WHERE sold + held < capacity used by every hold.
        CREATE TABLE car_inventory (
          branch_id TEXT NOT NULL,
          group_code TEXT NOT NULL,
          day TEXT NOT NULL,               -- 'YYYY-MM-DD' (UTC)
          capacity INTEGER NOT NULL,
          held INTEGER NOT NULL DEFAULT 0,
          sold INTEGER NOT NULL DEFAULT 0,
          PRIMARY KEY (branch_id, group_code, day),
          CHECK (held >= 0 AND sold >= 0 AND held + sold <= capacity)
        ) WITHOUT ROWID;

        -- Supplier-reported unavailability (disruption 'cancel'): no new rentals on these rows.
        CREATE TABLE car_closures (
          branch_id TEXT NOT NULL,
          group_code TEXT NOT NULL,        -- '*' = every group
          day TEXT NOT NULL,               -- '*' = every day
          disruption_id TEXT,
          created_at INTEGER NOT NULL,
          PRIMARY KEY (branch_id, group_code, day)
        );

        CREATE TABLE car_holds (
          id TEXT PRIMARY KEY,             -- = holdRef
          basket_id TEXT,
          user_id TEXT,
          company_id TEXT NOT NULL,
          branch_id TEXT NOT NULL,
          dropoff_branch_id TEXT NOT NULL,
          group_code TEXT NOT NULL,
          pick_up_at INTEGER NOT NULL,
          drop_off_at INTEGER NOT NULL,
          days_json TEXT NOT NULL,         -- inventory days currently counted for this hold
          driver_age INTEGER NOT NULL,
          extras_json TEXT NOT NULL DEFAULT '[]',
          price_minor INTEGER NOT NULL,
          quote_json TEXT NOT NULL,
          status TEXT NOT NULL,            -- held | sold | released | expired | cancelled
          supplier TEXT NOT NULL,
          supplier_hold_ref TEXT,
          supplier_ref TEXT,
          rebook_event TEXT,               -- disruption id that last moved this booking (idempotent retries)
          history_json TEXT NOT NULL DEFAULT '[]',
          expires_at INTEGER NOT NULL,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        );
        CREATE INDEX idx_car_holds_status ON car_holds(status, expires_at);
        CREATE INDEX idx_car_holds_branch ON car_holds(branch_id, group_code, status);
      `);
    },
  },
];

const SIZE_FACTOR = { tiny: 0.25, small: 0.5, demo: 1, large: 3 };

/**
 * Idempotent seed: companies, branches, groups, fleet and ~120 days of inventory.
 * @param {any} ctx @param {{size?:string, days?:number}} [opts]
 */
export function seed(ctx, { size = 'demo', days = 120 } = {}) {
  const { db } = ctx;
  const factor = SIZE_FACTOR[size] ?? 1;
  ctx.tx(() => {
    for (const g of GROUPS) {
      db.run(`INSERT OR IGNORE INTO car_groups (code, rank, label, seats, bags, doors, transmission, base_day_minor, models_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        g.code, g.rank, g.label, g.seats, g.bags, g.doors, g.transmission, g.baseDayMinor, JSON.stringify(g.models));
    }
    for (const c of COMPANIES) {
      db.run(`INSERT OR IGNORE INTO car_companies (id, code, name, supplier, rating, price_factor, phone) VALUES (?, ?, ?, ?, ?, ?, ?)`,
        c.id, c.code, c.name, c.supplier, c.rating, c.priceFactor, c.phone);
      for (const key of PRESENCE[c.id]) {
        const loc = LOCATIONS.find((l) => l.key === key);
        const id = branchId(c.id, key);
        db.run(`INSERT OR IGNORE INTO car_branches (id, company_id, location_key, kind, iata, city, country, name, address, opening_hours)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          id, c.id, key, loc.kind, loc.iata, loc.city, loc.country, `${c.name} – ${loc.name}`, `${loc.area}, ${loc.name}, ${loc.city}`, OPENING_HOURS[loc.kind]);
        for (const g of GROUPS) {
          const cars = Math.max(1, Math.round(FLEET[loc.kind][g.code] * factor));
          db.run('INSERT OR IGNORE INTO car_fleet (branch_id, group_code, cars) VALUES (?, ?, ?)', id, g.code, cars);
        }
      }
    }
    seedInventory(db, ctx.now(), days);
  });
}

export function branchId(companyId, locationKey) {
  return `cb_${companyId}_${locationKey.toLowerCase().replace(/[^a-z0-9]+/g, '_')}`;
}

/** Create day rows (capacity = fleet size) for the next `days` days for every fleet row (or one branch). */
export function seedInventory(db, now, days, onlyBranchId = null) {
  const fleet = onlyBranchId
    ? db.all('SELECT branch_id, group_code, cars FROM car_fleet WHERE branch_id = ?', onlyBranchId)
    : db.all('SELECT branch_id, group_code, cars FROM car_fleet');
  const start = Date.parse(`${dayOf(now)}T00:00:00Z`);
  const ins = db.prepare('INSERT OR IGNORE INTO car_inventory (branch_id, group_code, day, capacity, held, sold) VALUES (?, ?, ?, ?, 0, 0)');
  for (let d = 0; d < days; d++) {
    const day = dayOf(start + d * DAY_MS);
    for (const f of fleet) ins.run(f.branch_id, f.group_code, day, f.cars);
  }
}
