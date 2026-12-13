// OWNED BY AGENT 1 — SQLite access (node:sqlite), WAL, migrations, transactions.
//
// RULES FOR EVERY MODULE
//  * Inventory changes MUST run inside tx(): BEGIN IMMEDIATE takes the write lock up-front, so two
//    transactions can never both read "1 left" and both sell it.
//  * The function passed to tx() MUST be synchronous (DatabaseSync is synchronous). Never await inside it;
//    do supplier calls before/after the transaction.
//  * Use conditional UPDATEs (`... WHERE sold + held < capacity`) and check `changes === 1`, or UNIQUE keys.
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const sleepBuf = new Int32Array(new SharedArrayBuffer(4));
function sleepSync(ms) { Atomics.wait(sleepBuf, 0, 0, ms); }

function isBusy(err) {
  const m = String(err?.message || '');
  return err?.errcode === 5 || err?.errcode === 6 || /SQLITE_BUSY|database is locked|SQLITE_LOCKED/i.test(m);
}

/**
 * Open the database.
 * @param {string} file path or ':memory:'
 * @returns {import('./contracts.js').Db}
 */
export function openDb(file) {
  if (file !== ':memory:') fs.mkdirSync(path.dirname(path.resolve(file)), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec('PRAGMA synchronous = NORMAL;');
  db.exec('PRAGMA busy_timeout = 5000;');
  db.exec('PRAGMA foreign_keys = ON;');
  db.exec('PRAGMA temp_store = MEMORY;');

  const stmtCache = new Map();
  /** Cached prepared statement. */
  db.stmt = (sql) => {
    let s = stmtCache.get(sql);
    if (!s) { s = db.prepare(sql); stmtCache.set(sql, s); }
    return s;
  };
  db.get = (sql, ...params) => db.stmt(sql).get(...params);
  db.all = (sql, ...params) => db.stmt(sql).all(...params);
  db.run = (sql, ...params) => db.stmt(sql).run(...params);
  return db;
}

/**
 * Create a transaction helper bound to a db.
 * tx(fn) runs fn(db) inside BEGIN IMMEDIATE ... COMMIT, retrying on SQLITE_BUSY with backoff.
 * Nested calls use SAVEPOINTs, so a module can call tx() from inside another tx().
 * @param {import('./contracts.js').Db} db
 * @returns {<T>(fn:(db:any)=>T, opts?:{retries?:number})=>T}
 */
export function createTx(db) {
  let depth = 0;
  let sp = 0;
  return function tx(fn, { retries = 8 } = {}) {
    if (depth > 0) {
      const name = `sp_${++sp}`;
      db.exec(`SAVEPOINT ${name}`);
      depth++;
      try {
        const r = fn(db);
        guardSync(r);
        db.exec(`RELEASE ${name}`);
        return r;
      } catch (e) {
        db.exec(`ROLLBACK TO ${name}`);
        db.exec(`RELEASE ${name}`);
        throw e;
      } finally { depth--; }
    }
    for (let attempt = 0; ; attempt++) {
      try {
        db.exec('BEGIN IMMEDIATE');
      } catch (e) {
        if (isBusy(e) && attempt < retries) { sleepSync(Math.min(200, 5 * 2 ** attempt) + Math.random() * 5); continue; }
        throw e;
      }
      depth = 1;
      try {
        const r = fn(db);
        guardSync(r);
        db.exec('COMMIT');
        return r;
      } catch (e) {
        try { db.exec('ROLLBACK'); } catch { /* already rolled back */ }
        if (isBusy(e) && attempt < retries) { depth = 0; sleepSync(Math.min(200, 5 * 2 ** attempt)); continue; }
        throw e;
      } finally { depth = 0; }
    }
  };
}

function guardSync(r) {
  if (r && typeof r.then === 'function') {
    throw new Error('tx() callback must be synchronous (do not await inside a transaction)');
  }
}

/**
 * Apply migrations not yet recorded in schema_migrations, in order, each in its own transaction.
 * @param {any} db
 * @param {(fn:Function)=>any} tx
 * @param {{id:string, up:(db:any)=>void}[]} migrations
 * @returns {string[]} applied ids
 */
export function runMigrations(db, tx, migrations) {
  db.exec('CREATE TABLE IF NOT EXISTS schema_migrations (id TEXT PRIMARY KEY, applied_at INTEGER NOT NULL)');
  const applied = [];
  for (const m of migrations) {
    if (!m || !m.id || typeof m.up !== 'function') throw new Error('Invalid migration (need {id, up})');
    if (db.get('SELECT id FROM schema_migrations WHERE id = ?', m.id)) continue;
    tx(() => {
      m.up(db);
      db.run('INSERT INTO schema_migrations (id, applied_at) VALUES (?, ?)', m.id, Date.now());
    });
    applied.push(m.id);
  }
  return applied;
}

/** Core schema. Module tables live in their own migrations with their own prefixes. */
export const coreMigrations = [
  {
    id: 'core-001-init',
    up(db) {
      db.exec(`
        CREATE TABLE baskets (
          id TEXT PRIMARY KEY,
          user_id TEXT NOT NULL,
          status TEXT NOT NULL DEFAULT 'open',
          currency TEXT NOT NULL DEFAULT 'AED',
          promo_code TEXT,
          trip_id TEXT,
          expires_at INTEGER,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        );
        CREATE INDEX idx_baskets_user ON baskets(user_id, status);

        CREATE TABLE basket_items (
          id TEXT PRIMARY KEY,
          basket_id TEXT NOT NULL REFERENCES baskets(id),
          product TEXT NOT NULL,
          status TEXT NOT NULL DEFAULT 'held',
          hold_ref TEXT NOT NULL,
          supplier TEXT,
          price_minor INTEGER NOT NULL,
          fee_minor INTEGER NOT NULL DEFAULT 0,
          vat_minor INTEGER NOT NULL DEFAULT 0,
          title TEXT NOT NULL,
          summary_json TEXT,
          params_json TEXT,
          meta_json TEXT,
          start_at INTEGER,
          end_at INTEGER,
          hold_expires_at INTEGER NOT NULL,
          linked_to_item_id TEXT,
          client_request_id TEXT,
          supplier_ref TEXT,
          confirm_json TEXT,
          error TEXT,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL,
          UNIQUE (basket_id, client_request_id)
        );
        CREATE INDEX idx_bitems_basket ON basket_items(basket_id);
        CREATE INDEX idx_bitems_expiry ON basket_items(status, hold_expires_at);

        CREATE TABLE checkouts (
          id TEXT PRIMARY KEY,
          basket_id TEXT NOT NULL REFERENCES baskets(id),
          user_id TEXT NOT NULL,
          idempotency_key TEXT NOT NULL UNIQUE,
          request_hash TEXT NOT NULL,
          status TEXT NOT NULL,
          on_partial_failure TEXT NOT NULL DEFAULT 'ask',
          currency TEXT NOT NULL DEFAULT 'AED',
          amount_aed_minor INTEGER,
          amount_minor INTEGER,
          charge_id TEXT,
          trip_id TEXT,
          request_json TEXT,
          result_json TEXT,
          error TEXT,
          decision_deadline INTEGER,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        );
        -- At most ONE non-failed checkout per basket, whatever idempotency key is used (hard rule 2).
        CREATE UNIQUE INDEX uq_checkout_live_per_basket ON checkouts(basket_id) WHERE status <> 'failed';
        CREATE INDEX idx_checkouts_status ON checkouts(status, updated_at);

        CREATE TABLE trips (
          id TEXT PRIMARY KEY,
          ref TEXT NOT NULL UNIQUE,
          user_id TEXT NOT NULL,
          status TEXT NOT NULL DEFAULT 'confirmed',
          currency TEXT NOT NULL DEFAULT 'AED',
          total_aed_minor INTEGER NOT NULL DEFAULT 0,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        );
        CREATE INDEX idx_trips_user ON trips(user_id);

        CREATE TABLE trip_items (
          id TEXT PRIMARY KEY,
          trip_id TEXT NOT NULL REFERENCES trips(id),
          basket_item_id TEXT UNIQUE,
          product TEXT NOT NULL,
          status TEXT NOT NULL DEFAULT 'confirmed',
          supplier TEXT,
          supplier_ref TEXT,
          hold_ref TEXT,
          title TEXT NOT NULL,
          start_at INTEGER,
          end_at INTEGER,
          price_minor INTEGER NOT NULL,
          fee_minor INTEGER NOT NULL DEFAULT 0,
          vat_minor INTEGER NOT NULL DEFAULT 0,
          paid_aed_minor INTEGER NOT NULL DEFAULT 0,
          charge_id TEXT,
          params_json TEXT,
          data_json TEXT,
          documents_json TEXT,
          history_json TEXT NOT NULL DEFAULT '[]',
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        );
        CREATE INDEX idx_titems_trip ON trip_items(trip_id);
        CREATE INDEX idx_titems_supplier_ref ON trip_items(product, supplier_ref);

        CREATE TABLE trip_item_links (
          from_item_id TEXT NOT NULL,
          to_item_id TEXT NOT NULL,
          kind TEXT NOT NULL DEFAULT 'follows',
          PRIMARY KEY (from_item_id, to_item_id)
        );

        CREATE TABLE trip_travellers (
          id TEXT PRIMARY KEY,
          trip_id TEXT NOT NULL REFERENCES trips(id),
          idx INTEGER NOT NULL,
          type TEXT NOT NULL DEFAULT 'adult',
          first_name TEXT,
          last_name TEXT,
          dob TEXT,
          nationality TEXT,
          passport_enc TEXT,
          passport_expiry TEXT,
          licence_enc TEXT,
          extra_json TEXT,
          created_at INTEGER NOT NULL
        );
        CREATE INDEX idx_travellers_trip ON trip_travellers(trip_id);

        CREATE TABLE jobs (
          id TEXT PRIMARY KEY,
          type TEXT NOT NULL,
          payload_json TEXT NOT NULL DEFAULT '{}',
          status TEXT NOT NULL DEFAULT 'queued',
          attempts INTEGER NOT NULL DEFAULT 0,
          max_attempts INTEGER NOT NULL DEFAULT 5,
          run_at INTEGER NOT NULL,
          locked_until INTEGER,
          last_error TEXT,
          dedupe_key TEXT UNIQUE,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        );
        CREATE INDEX idx_jobs_due ON jobs(status, run_at);

        CREATE TABLE notifications (
          id TEXT PRIMARY KEY,
          user_id TEXT NOT NULL,
          kind TEXT NOT NULL,
          severity TEXT NOT NULL DEFAULT 'info',
          title TEXT NOT NULL,
          body TEXT,
          data_json TEXT,
          created_at INTEGER NOT NULL,
          read_at INTEGER
        );
        CREATE INDEX idx_notifications_user ON notifications(user_id, created_at);

        CREATE TABLE disruptions (
          id TEXT PRIMARY KEY,
          product TEXT NOT NULL,
          kind TEXT NOT NULL,
          resource_json TEXT NOT NULL,
          details_json TEXT,
          status TEXT NOT NULL DEFAULT 'processing',
          reported_by TEXT,
          affected_count INTEGER,
          stats_json TEXT,
          created_at INTEGER NOT NULL,
          completed_at INTEGER
        );

        CREATE TABLE disruption_outcomes (
          id TEXT PRIMARY KEY,
          disruption_id TEXT NOT NULL REFERENCES disruptions(id),
          trip_item_id TEXT NOT NULL,
          trip_id TEXT NOT NULL,
          outcome TEXT NOT NULL,
          detail_json TEXT,
          notified_at INTEGER,
          created_at INTEGER NOT NULL,
          UNIQUE (disruption_id, trip_item_id)
        );

        CREATE TABLE refund_offers (
          id TEXT PRIMARY KEY,
          trip_item_id TEXT NOT NULL,
          user_id TEXT NOT NULL,
          amount_aed_minor INTEGER NOT NULL,
          status TEXT NOT NULL DEFAULT 'offered',
          refund_id TEXT,
          created_at INTEGER NOT NULL,
          decided_at INTEGER
        );
        CREATE UNIQUE INDEX uq_refund_offer_open ON refund_offers(trip_item_id) WHERE status = 'offered';

        CREATE TABLE help_requests (
          id TEXT PRIMARY KEY,
          trip_id TEXT,
          trip_item_id TEXT,
          user_id TEXT,
          reason TEXT NOT NULL,
          source TEXT NOT NULL DEFAULT 'system',
          status TEXT NOT NULL DEFAULT 'open',
          assignee TEXT,
          note TEXT,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        );
        CREATE INDEX idx_help_status ON help_requests(status, created_at);
      `);
    },
  },
  {
    id: 'core-002-seeds-markup',
    up(db) {
      db.exec(`
        -- Per-module seed ledger: a module added to an existing DB is seeded once on its first boot.
        CREATE TABLE IF NOT EXISTS module_seeds (module TEXT PRIMARY KEY, seeded_at INTEGER NOT NULL);
        -- Applied markup per item (from holdItem's markupMinor / meta.markupMinor) for exact margin reporting.
        ALTER TABLE basket_items ADD COLUMN markup_minor INTEGER NOT NULL DEFAULT 0;
        ALTER TABLE trip_items ADD COLUMN markup_minor INTEGER NOT NULL DEFAULT 0;
        CREATE INDEX IF NOT EXISTS idx_titems_hold_ref ON trip_items(product, hold_ref);
      `);
    },
  },
];
