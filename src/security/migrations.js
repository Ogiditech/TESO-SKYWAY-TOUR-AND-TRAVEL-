// OWNED BY AGENT 8 (Security) — schema for sec_ tables. Migration ids are prefixed 'security-'.

export const migrations = [
  {
    id: 'security-001-init',
    up(db) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS sec_users (
          id               TEXT PRIMARY KEY,
          email            TEXT NOT NULL UNIQUE COLLATE NOCASE,
          name             TEXT NOT NULL,
          role             TEXT NOT NULL CHECK (role IN ('traveller','consultant','ops','finance','admin')),
          password_hash    TEXT NOT NULL,              -- scrypt$logN$r$p$salt$hash (per-user salt)
          totp_secret_enc  TEXT,                       -- AES-256-GCM envelope of the active base32 secret
          totp_pending_enc TEXT,                       -- envelope of a secret being enrolled (not yet confirmed)
          totp_enabled     INTEGER NOT NULL DEFAULT 0,
          last_totp_step   INTEGER,                    -- replay protection: last accepted 30 s step
          failed_attempts  INTEGER NOT NULL DEFAULT 0,
          locked_until     INTEGER,
          must_reset       INTEGER NOT NULL DEFAULT 0, -- temporary password: must be changed at next login
          is_demo          INTEGER NOT NULL DEFAULT 0,
          created_by       TEXT,
          created_at       INTEGER NOT NULL,
          updated_at       INTEGER NOT NULL,
          last_login_at    INTEGER
        );
        CREATE INDEX IF NOT EXISTS sec_users_role ON sec_users(role);

        -- Sessions and short-lived login tickets. Only the SHA-256 of a token is stored.
        CREATE TABLE IF NOT EXISTS sec_sessions (
          token_hash  TEXT PRIMARY KEY,
          kind        TEXT NOT NULL CHECK (kind IN ('session','mfa','enrol')),
          user_id     TEXT NOT NULL,
          created_at  INTEGER NOT NULL,
          expires_at  INTEGER NOT NULL,
          attempts    INTEGER NOT NULL DEFAULT 0,
          data_json   TEXT
        );
        CREATE INDEX IF NOT EXISTS sec_sessions_user ON sec_sessions(user_id, kind);
        CREATE INDEX IF NOT EXISTS sec_sessions_exp ON sec_sessions(expires_at);

        -- Who looked at / changed what. details_json is redacted before insert.
        CREATE TABLE IF NOT EXISTS sec_audit (
          id               TEXT PRIMARY KEY,
          at               INTEGER NOT NULL,
          actor_id         TEXT,
          actor_role       TEXT,
          action           TEXT NOT NULL,
          subject_user_id  TEXT,
          subject_ref      TEXT,
          route            TEXT,
          reason           TEXT,
          ip               TEXT,
          details_json     TEXT
        );
        CREATE INDEX IF NOT EXISTS sec_audit_subject ON sec_audit(subject_user_id, at);
        CREATE INDEX IF NOT EXISTS sec_audit_actor ON sec_audit(actor_id, at);
        CREATE INDEX IF NOT EXISTS sec_audit_at ON sec_audit(at);
      `);
    },
  },
];
