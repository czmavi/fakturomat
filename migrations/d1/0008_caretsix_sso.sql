CREATE TABLE sso_identities (
  issuer TEXT NOT NULL,
  subject TEXT NOT NULL,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  PRIMARY KEY (issuer, subject),
  UNIQUE (issuer, user_id)
);

CREATE TABLE sso_login_transactions (
  browser_id TEXT PRIMARY KEY NOT NULL,
  state TEXT NOT NULL,
  verifier TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  link_user_id TEXT REFERENCES users(id) ON DELETE CASCADE
);
CREATE INDEX sso_login_expiry ON sso_login_transactions(expires_at);

-- Existing and password-created Better Auth sessions have a NULL subject.
ALTER TABLE auth_sessions ADD COLUMN sso_subject TEXT;
ALTER TABLE auth_sessions ADD COLUMN sso_tokens TEXT;
ALTER TABLE auth_sessions ADD COLUMN sso_verified INTEGER NOT NULL DEFAULT 0;
ALTER TABLE auth_sessions ADD COLUMN sso_refresh_until INTEGER NOT NULL DEFAULT 0;
