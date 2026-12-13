// OWNED BY AGENT 6 (CRUISES) — migrations. Tables use the crz_ prefix (ARCHITECTURE §3.2).

export const migrations = [
  {
    id: 'cruises-001-init',
    up(db) {
      db.exec(`
        CREATE TABLE crz_lines (
          id TEXT PRIMARY KEY,
          code TEXT NOT NULL UNIQUE,
          name TEXT NOT NULL,
          supplier TEXT NOT NULL,
          gratuity_minor INTEGER NOT NULL,      -- per guest per night (AED fils)
          price_factor REAL NOT NULL DEFAULT 1,
          color TEXT
        );

        CREATE TABLE crz_ships (
          id TEXT PRIMARY KEY,
          line_id TEXT NOT NULL REFERENCES crz_lines(id),
          name TEXT NOT NULL,
          built INTEGER,
          tonnage INTEGER,
          decks_json TEXT NOT NULL DEFAULT '[]', -- [{deck, name}]
          scenario INTEGER NOT NULL DEFAULT 0    -- 1 = created by testkit
        );

        CREATE TABLE crz_cabins (
          id TEXT PRIMARY KEY,
          ship_id TEXT NOT NULL REFERENCES crz_ships(id),
          number TEXT NOT NULL,
          deck INTEGER NOT NULL,
          position TEXT NOT NULL,               -- fore | mid | aft
          side TEXT NOT NULL,                   -- port | starboard
          category TEXT NOT NULL,               -- inside | oceanview | balcony | suite
          size_m2 REAL NOT NULL,
          max_guests INTEGER NOT NULL,
          price_factor REAL NOT NULL DEFAULT 1,
          UNIQUE (ship_id, number)
        );
        CREATE INDEX idx_crz_cabins_ship ON crz_cabins(ship_id, category);

        CREATE TABLE crz_sailings (
          id TEXT PRIMARY KEY,
          line_id TEXT NOT NULL REFERENCES crz_lines(id),
          ship_id TEXT NOT NULL REFERENCES crz_ships(id),
          route_code TEXT NOT NULL,
          route_name TEXT NOT NULL,
          destination TEXT NOT NULL,
          departure_port TEXT NOT NULL,
          depart_at INTEGER NOT NULL,
          return_at INTEGER NOT NULL,
          nights INTEGER NOT NULL,
          port_tax_minor INTEGER NOT NULL,      -- per guest (AED fils)
          itinerary_json TEXT NOT NULL,
          status TEXT NOT NULL DEFAULT 'scheduled',  -- scheduled | cancelled
          version INTEGER NOT NULL DEFAULT 1,
          last_event_id TEXT,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        );
        CREATE INDEX idx_crz_sailings_dest ON crz_sailings(destination, depart_at);
        CREATE INDEX idx_crz_sailings_line ON crz_sailings(line_id, depart_at);
        CREATE INDEX idx_crz_sailings_port ON crz_sailings(departure_port, depart_at);

        CREATE TABLE crz_sailing_prices (
          sailing_id TEXT NOT NULL REFERENCES crz_sailings(id),
          category TEXT NOT NULL,
          fare_minor INTEGER NOT NULL,          -- supplier net cabin fare (2 guests) before cabin factor + markup
          PRIMARY KEY (sailing_id, category)
        );

        -- One row per hold. A cabin on a sailing can have at most ONE active row (held or sold): hard rule 1.
        -- Expired 'held' rows are flipped to 'expired' inside the same BEGIN IMMEDIATE transaction before a new insert.
        CREATE TABLE crz_cabin_holds (
          id TEXT PRIMARY KEY,
          hold_ref TEXT NOT NULL UNIQUE,
          sailing_id TEXT NOT NULL REFERENCES crz_sailings(id),
          cabin_id TEXT NOT NULL REFERENCES crz_cabins(id),
          basket_id TEXT,
          user_id TEXT,
          guests INTEGER NOT NULL,
          status TEXT NOT NULL,                 -- held | sold | released | expired | cancelled
          expires_at INTEGER NOT NULL,
          price_json TEXT NOT NULL,
          supplier TEXT NOT NULL,
          supplier_hold_ref TEXT,
          supplier_ref TEXT,
          confirm_json TEXT,
          trip_item_id TEXT,
          origin_event_id TEXT,                 -- disruption id when created by an automatic rebooking
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        );
        CREATE UNIQUE INDEX uq_crz_cabin_active ON crz_cabin_holds(sailing_id, cabin_id) WHERE status IN ('held','sold');
        CREATE INDEX idx_crz_holds_sailing ON crz_cabin_holds(sailing_id, status);
        CREATE INDEX idx_crz_holds_trip_item ON crz_cabin_holds(trip_item_id);
      `);
    },
  },
];
