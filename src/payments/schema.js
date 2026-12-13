// OWNED BY AGENT 7 (Payments) — pay_* tables. Full card numbers (PAN) and CVC are NEVER stored anywhere.
//
// pay_tokens      card vault: token, brand, last4, expiry, holder, test behaviour. No PAN, no CVC.
// pay_gw_txns     the simulated TestPay gateway's own record of money movements (idempotent per key).
// pay_charges     provider-side charges, UNIQUE(idempotency_key) + request hash.
// pay_refunds     provider-side refunds, UNIQUE(idempotency_key) + request hash; amount reserved on the charge
//                 with a conditional UPDATE so refunds can never exceed the charge.
// pay_ledger      append-only, double-entry journal of every money movement (UPDATE/DELETE blocked by triggers).
// pay_schedules   cruise final payments (deposit now, balance later).
// pay_receipts    in-app receipt for every payment and refund.
export const migrations = [
  {
    id: 'payments-001-init',
    up(db) {
      db.exec(`
        CREATE TABLE pay_tokens (
          token TEXT PRIMARY KEY,
          user_id TEXT,
          brand TEXT NOT NULL,
          last4 TEXT NOT NULL,
          exp_month INTEGER NOT NULL,
          exp_year INTEGER NOT NULL,
          holder TEXT,
          behaviour TEXT NOT NULL DEFAULT 'ok',
          fingerprint TEXT NOT NULL,
          created_at INTEGER NOT NULL
        );
        CREATE INDEX idx_pay_tokens_user ON pay_tokens(user_id);

        CREATE TABLE pay_gw_txns (
          id TEXT PRIMARY KEY,
          idem_key TEXT NOT NULL UNIQUE,
          type TEXT NOT NULL,              -- capture | refund
          status TEXT NOT NULL,            -- succeeded | declined
          decline_code TEXT,
          token TEXT,
          parent_id TEXT,                  -- capture id for refunds
          checkout_id TEXT,
          currency TEXT NOT NULL,
          amount_minor INTEGER NOT NULL,
          created_at INTEGER NOT NULL
        );
        CREATE INDEX idx_pay_gw_checkout ON pay_gw_txns(checkout_id);

        CREATE TABLE pay_charges (
          id TEXT PRIMARY KEY,
          idempotency_key TEXT NOT NULL UNIQUE,
          request_hash TEXT NOT NULL,
          purpose TEXT NOT NULL DEFAULT 'checkout',  -- checkout | final_payment | change_fee | fare_difference
          status TEXT NOT NULL,                      -- pending | succeeded | failed | error (retryable, no money moved)
          user_id TEXT,
          checkout_id TEXT,
          trip_item_id TEXT,
          currency TEXT NOT NULL,
          amount_minor INTEGER NOT NULL,
          amount_aed_minor INTEGER NOT NULL,
          refunded_minor INTEGER NOT NULL DEFAULT 0,
          refunded_aed_minor INTEGER NOT NULL DEFAULT 0,
          token TEXT,
          brand TEXT,
          last4 TEXT,
          gw_txn_id TEXT,
          failure_reason TEXT,
          lines_json TEXT NOT NULL DEFAULT '[]',
          attempts INTEGER NOT NULL DEFAULT 0,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL,
          CHECK (refunded_minor >= 0 AND refunded_minor <= amount_minor),
          CHECK (refunded_aed_minor >= 0)
        );
        CREATE INDEX idx_pay_charges_checkout ON pay_charges(checkout_id);
        CREATE INDEX idx_pay_charges_status ON pay_charges(status, updated_at);
        CREATE INDEX idx_pay_charges_user ON pay_charges(user_id, created_at);

        CREATE TABLE pay_refunds (
          id TEXT PRIMARY KEY,
          idempotency_key TEXT NOT NULL UNIQUE,
          request_hash TEXT NOT NULL,
          charge_id TEXT NOT NULL REFERENCES pay_charges(id),
          status TEXT NOT NULL,            -- pending | succeeded | failed
          purpose TEXT NOT NULL DEFAULT 'refund',
          user_id TEXT,
          currency TEXT NOT NULL,
          amount_minor INTEGER NOT NULL,
          amount_aed_minor INTEGER NOT NULL,
          reason TEXT,
          gw_txn_id TEXT,
          failure_reason TEXT,
          lines_json TEXT NOT NULL DEFAULT '[]',
          attempts INTEGER NOT NULL DEFAULT 0,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        );
        CREATE INDEX idx_pay_refunds_charge ON pay_refunds(charge_id);
        CREATE INDEX idx_pay_refunds_status ON pay_refunds(status, updated_at);

        CREATE TABLE pay_ledger (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          entry_id TEXT NOT NULL,          -- journal entry (one money movement); debits = credits per entry
          kind TEXT NOT NULL,              -- charge | refund | deposit | final_payment | change_fee | fare_difference
          account TEXT NOT NULL,           -- gateway_clearing | supplier_payable | fee_revenue | vat_payable | discounts
          direction TEXT NOT NULL CHECK (direction IN ('debit','credit')),
          currency TEXT NOT NULL,
          amount_minor INTEGER NOT NULL,
          amount_aed_minor INTEGER NOT NULL,
          line_kind TEXT,
          line_ref TEXT,
          description TEXT,
          charge_id TEXT,
          refund_id TEXT,
          checkout_id TEXT,
          trip_item_id TEXT,
          user_id TEXT,
          created_at INTEGER NOT NULL
        );
        CREATE INDEX idx_pay_ledger_entry ON pay_ledger(entry_id);
        CREATE INDEX idx_pay_ledger_time ON pay_ledger(created_at);
        CREATE INDEX idx_pay_ledger_kind ON pay_ledger(kind, created_at);
        CREATE TRIGGER pay_ledger_no_update BEFORE UPDATE ON pay_ledger
          BEGIN SELECT RAISE(ABORT, 'pay_ledger is append-only'); END;
        CREATE TRIGGER pay_ledger_no_delete BEFORE DELETE ON pay_ledger
          BEGIN SELECT RAISE(ABORT, 'pay_ledger is append-only'); END;

        CREATE TABLE pay_schedules (
          id TEXT PRIMARY KEY,
          idempotency_key TEXT NOT NULL UNIQUE,
          trip_item_id TEXT NOT NULL,
          user_id TEXT NOT NULL,
          currency TEXT NOT NULL DEFAULT 'AED',
          amount_aed_minor INTEGER NOT NULL,
          due_at INTEGER NOT NULL,
          payment_token TEXT,
          status TEXT NOT NULL DEFAULT 'scheduled',   -- scheduled | paid | failed | cancelled
          charge_id TEXT,
          job_id TEXT,
          attempts INTEGER NOT NULL DEFAULT 0,
          last_error TEXT,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        );
        CREATE INDEX idx_pay_schedules_due ON pay_schedules(status, due_at);
        CREATE INDEX idx_pay_schedules_item ON pay_schedules(trip_item_id);

        CREATE TABLE pay_receipts (
          id TEXT PRIMARY KEY,
          number TEXT NOT NULL UNIQUE,
          kind TEXT NOT NULL,              -- payment | refund
          purpose TEXT,
          user_id TEXT,
          charge_id TEXT,
          refund_id TEXT UNIQUE,
          checkout_id TEXT,
          trip_item_id TEXT,
          currency TEXT NOT NULL,
          amount_minor INTEGER NOT NULL,
          amount_aed_minor INTEGER NOT NULL,
          lines_json TEXT NOT NULL,
          card_brand TEXT,
          card_last4 TEXT,
          description TEXT,
          created_at INTEGER NOT NULL
        );
        CREATE UNIQUE INDEX uq_pay_receipt_charge ON pay_receipts(charge_id) WHERE kind = 'payment';
        CREATE INDEX idx_pay_receipts_user ON pay_receipts(user_id, created_at);
      `);
    },
  },
];
