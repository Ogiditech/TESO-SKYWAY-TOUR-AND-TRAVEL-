// OWNED BY AGENT 9 (Operations) — ops_ tables. Migration ids are prefixed 'ops-'.

export const migrations = [
  {
    id: 'ops-001-init',
    up(db) {
      db.exec(`
        -- Markup rules. scope: default | supplier | destination | route. match '' for default.
        CREATE TABLE ops_markups (
          id TEXT PRIMARY KEY,
          product TEXT NOT NULL,
          scope TEXT NOT NULL DEFAULT 'default',
          match TEXT NOT NULL DEFAULT '',
          percent REAL NOT NULL DEFAULT 0,
          fixed_minor INTEGER NOT NULL DEFAULT 0,
          note TEXT,
          updated_by TEXT,
          updated_at INTEGER NOT NULL,
          UNIQUE (product, scope, match)
        );

        -- Promo codes. kind: percent (value = percent) | fixed (value = AED minor).
        CREATE TABLE ops_promos (
          code TEXT PRIMARY KEY,
          kind TEXT NOT NULL,
          value REAL NOT NULL,
          label TEXT,
          products_json TEXT NOT NULL DEFAULT '[]',
          min_spend_minor INTEGER NOT NULL DEFAULT 0,
          max_discount_minor INTEGER,
          valid_from INTEGER,
          valid_to INTEGER,
          usage_limit INTEGER,
          used_count INTEGER NOT NULL DEFAULT 0,
          active INTEGER NOT NULL DEFAULT 1,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        );

        -- One usage reservation per (code, basket); released when the basket expires/fails or drops the code.
        CREATE TABLE ops_promo_redemptions (
          id TEXT PRIMARY KEY,
          code TEXT NOT NULL,
          basket_id TEXT NOT NULL,
          user_id TEXT,
          discount_minor INTEGER NOT NULL DEFAULT 0,
          created_at INTEGER NOT NULL,
          released_at INTEGER,
          UNIQUE (code, basket_id)
        );

        -- Persisted supplier simulation overrides (applied to the in-memory MockSupplier objects).
        CREATE TABLE ops_suppliers (
          name TEXT PRIMARY KEY,
          enabled INTEGER NOT NULL DEFAULT 1,
          failure_rate REAL,
          delay_min_ms INTEGER,
          delay_max_ms INTEGER,
          fault_json TEXT,
          updated_by TEXT,
          updated_at INTEGER NOT NULL
        );

        -- Ops-side state of queue entries (help requests and trip items needing a person).
        -- key = 'hlp:<help_request id>' | 'itm:<trip_item id>'
        CREATE TABLE ops_queue_state (
          key TEXT PRIMARY KEY,
          status TEXT NOT NULL DEFAULT 'assigned',
          assignee TEXT,
          assignee_name TEXT,
          note TEXT,
          updated_at INTEGER NOT NULL
        );
      `);
    },
  },
];
