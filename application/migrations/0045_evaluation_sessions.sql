CREATE TABLE evaluation_invitations (
  id TEXT PRIMARY KEY NOT NULL,
  code_digest TEXT NOT NULL UNIQUE,
  audience TEXT NOT NULL CHECK (audience IN ('operator', 'tester', 'customer')),
  label TEXT NOT NULL CHECK (length(trim(label)) BETWEEN 1 AND 80),
  access_secret_digest TEXT NOT NULL,
  created_by TEXT REFERENCES users(id),
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL CHECK (expires_at > created_at),
  max_uses INTEGER NOT NULL DEFAULT 1 CHECK (max_uses BETWEEN 1 AND 100),
  uses_count INTEGER NOT NULL DEFAULT 0 CHECK (uses_count BETWEEN 0 AND max_uses),
  revoked_at INTEGER
) STRICT;
CREATE INDEX evaluation_invitations_by_expiry ON evaluation_invitations (expires_at);

CREATE TABLE evaluation_sessions (
  token_digest TEXT PRIMARY KEY NOT NULL,
  session_id TEXT NOT NULL UNIQUE,
  invitation_id TEXT REFERENCES evaluation_invitations(id),
  role TEXT NOT NULL CHECK (role IN ('operator', 'tester', 'customer')),
  label TEXT NOT NULL CHECK (length(trim(label)) BETWEEN 1 AND 80),
  access_secret_digest TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL CHECK (expires_at > created_at),
  revoked_at INTEGER
) STRICT;
CREATE INDEX evaluation_sessions_by_expiry ON evaluation_sessions (expires_at);

UPDATE foundation_config SET value='45', version=45 WHERE key='schema_version';
