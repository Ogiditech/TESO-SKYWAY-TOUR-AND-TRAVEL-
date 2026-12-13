// OWNED BY AGENT 3 (Flights) — migrations. Every table is prefixed flt_ (ARCHITECTURE.md §3.2).
//
// Hard rule 1: flt_seat_holds has a partial UNIQUE index on (flight_id, seat) over ACTIVE rows
// (status 'held' or 'sold'). Two travellers can never hold or own the same seat, whatever the code path.
// Expired holds are flipped to 'expired' inside the same BEGIN IMMEDIATE transaction before new holds are
// inserted, so a stale (unswept) hold never blocks a seat.

export const migrations = [
  {
    id: 'flights-001-init',
    up(db) {
      db.exec(`
        CREATE TABLE flt_airports (
          code TEXT PRIMARY KEY,
          name TEXT NOT NULL,
          city TEXT NOT NULL,
          country TEXT NOT NULL,
          tz_offset_min INTEGER NOT NULL DEFAULT 0,
          lat REAL, lon REAL
        );

        CREATE TABLE flt_airlines (
          code TEXT PRIMARY KEY,
          name TEXT NOT NULL,
          hub TEXT,
          supplier TEXT NOT NULL,
          ticket_prefix TEXT NOT NULL,
          price_factor REAL NOT NULL DEFAULT 1
        );

        CREATE TABLE flt_routes (
          id TEXT PRIMARY KEY,                 -- e.g. DXB-LHR
          origin TEXT NOT NULL REFERENCES flt_airports(code),
          dest TEXT NOT NULL REFERENCES flt_airports(code),
          duration_min INTEGER NOT NULL,
          base_fare_minor INTEGER NOT NULL,
          UNIQUE (origin, dest)
        );

        CREATE TABLE flt_flights (
          id TEXT PRIMARY KEY,                 -- FA0001-20270115 style, unique per operating flight
          flight_no TEXT NOT NULL,
          airline TEXT NOT NULL REFERENCES flt_airlines(code),
          origin TEXT NOT NULL,
          dest TEXT NOT NULL,
          depart_at INTEGER NOT NULL,
          arrive_at INTEGER NOT NULL,
          duration_min INTEGER NOT NULL,
          stops INTEGER NOT NULL DEFAULT 0,
          via TEXT,
          aircraft TEXT NOT NULL,
          capacity INTEGER NOT NULL,           -- sellable seats (first N seats of the layout)
          base_fare_minor INTEGER NOT NULL,    -- economy Basic, per passenger, before markup
          status TEXT NOT NULL DEFAULT 'scheduled',   -- scheduled | cancelled | departed
          scenario INTEGER NOT NULL DEFAULT 0, -- created by the QA testkit
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        );
        CREATE INDEX idx_flt_flights_route ON flt_flights(origin, dest, depart_at);
        CREATE INDEX idx_flt_flights_airline ON flt_flights(airline, depart_at);

        CREATE TABLE flt_codeshares (
          flight_id TEXT NOT NULL REFERENCES flt_flights(id),
          airline TEXT NOT NULL REFERENCES flt_airlines(code),
          flight_no TEXT NOT NULL,
          PRIMARY KEY (flight_id, airline)
        );
        CREATE INDEX idx_flt_codeshares_airline ON flt_codeshares(airline);

        -- One row per held/sold seat. hold_ref groups the seats of one basket item (all segments).
        CREATE TABLE flt_seat_holds (
          id TEXT PRIMARY KEY,
          hold_ref TEXT NOT NULL,
          flight_id TEXT NOT NULL REFERENCES flt_flights(id),
          seat TEXT NOT NULL,
          cabin TEXT NOT NULL,
          pax_idx INTEGER NOT NULL,
          status TEXT NOT NULL,                -- held | sold | released | expired | cancelled | moved
          expires_at INTEGER,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        );
        CREATE UNIQUE INDEX uq_flt_seat_active ON flt_seat_holds(flight_id, seat) WHERE status IN ('held', 'sold');
        CREATE INDEX idx_flt_seat_flight ON flt_seat_holds(flight_id, status);
        CREATE INDEX idx_flt_seat_hold_ref ON flt_seat_holds(hold_ref, status);

        CREATE TABLE flt_holds (
          hold_ref TEXT PRIMARY KEY,
          basket_id TEXT,
          user_id TEXT,
          status TEXT NOT NULL,                -- held | confirmed | released | expired | cancelled
          fare TEXT NOT NULL,
          cabin TEXT NOT NULL,
          passengers INTEGER NOT NULL,
          segments_json TEXT NOT NULL,         -- [{flightId, seats:[...]}]
          suppliers_json TEXT NOT NULL,        -- {supplierName: supplierHoldRef}
          price_minor INTEGER NOT NULL,
          price_json TEXT,
          expires_at INTEGER NOT NULL,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        );
        CREATE INDEX idx_flt_holds_status ON flt_holds(status, expires_at);

        -- Confirmed booking (PNR). hold_ref stays the stable key across rebookings (trip_items.hold_ref).
        CREATE TABLE flt_bookings (
          id TEXT PRIMARY KEY,
          hold_ref TEXT NOT NULL UNIQUE,
          pnr TEXT NOT NULL UNIQUE,
          status TEXT NOT NULL,                -- confirmed | cancelled
          airline TEXT NOT NULL,
          supplier TEXT NOT NULL,
          supplier_refs_json TEXT NOT NULL,
          fare TEXT NOT NULL,
          cabin TEXT NOT NULL,
          passengers INTEGER NOT NULL,
          segments_json TEXT NOT NULL,
          pax_json TEXT NOT NULL,              -- [{idx, firstName, lastName, type}] (names only, never passports)
          price_minor INTEGER NOT NULL,
          checkout_id TEXT,
          history_json TEXT NOT NULL DEFAULT '[]',
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        );

        CREATE TABLE flt_tickets (
          number TEXT PRIMARY KEY,             -- 13 digits
          booking_id TEXT NOT NULL REFERENCES flt_bookings(id),
          pnr TEXT NOT NULL,
          pax_idx INTEGER NOT NULL,
          status TEXT NOT NULL DEFAULT 'open', -- open | void | exchanged
          created_at INTEGER NOT NULL
        );
        CREATE INDEX idx_flt_tickets_booking ON flt_tickets(booking_id);

        -- Disruption handling: one batch plan per disruption, one row per affected booking (idempotent).
        CREATE TABLE flt_rebookings (
          disruption_id TEXT NOT NULL,
          hold_ref TEXT NOT NULL,
          outcome TEXT NOT NULL,               -- rebooked | refund_offered | needs_human
          from_flight_id TEXT,
          to_flight_id TEXT,
          supplier_status TEXT NOT NULL DEFAULT 'pending',   -- pending | confirmed | not_needed
          data_json TEXT NOT NULL,
          created_at INTEGER NOT NULL,
          PRIMARY KEY (disruption_id, hold_ref)
        );
      `);
    },
  },
];
