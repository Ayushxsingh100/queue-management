CREATE TABLE account_profiles (
  user_id TEXT PRIMARY KEY NOT NULL REFERENCES users(id),
  login_name TEXT NOT NULL UNIQUE COLLATE NOCASE,
  user_handle TEXT NOT NULL UNIQUE,
  created_at INTEGER NOT NULL,
  recovery_epoch INTEGER NOT NULL DEFAULT 0
) STRICT;

ALTER TABLE credentials ADD COLUMN transports_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(transports_json));
ALTER TABLE credentials ADD COLUMN device_type TEXT;
ALTER TABLE credentials ADD COLUMN backed_up INTEGER CHECK (backed_up IN (0,1));
ALTER TABLE sessions ADD COLUMN public_id TEXT;
ALTER TABLE sessions ADD COLUMN auth_at INTEGER;
ALTER TABLE sessions ADD COLUMN idle_until INTEGER;
ALTER TABLE sessions ADD COLUMN touched_at INTEGER;
CREATE UNIQUE INDEX sessions_by_public_id ON sessions (public_id) WHERE public_id IS NOT NULL;
CREATE INDEX sessions_by_idle ON sessions (idle_until) WHERE idle_until IS NOT NULL;
CREATE INDEX sessions_cleanup ON sessions(min(expires_at,coalesce(idle_until,expires_at),coalesce(revoked_at,expires_at)))
  WHERE public_id IS NOT NULL;
CREATE INDEX recovery_by_expiry ON recovery_credentials (expires_at);
CREATE INDEX recovery_cleanup ON recovery_credentials(min(expires_at,coalesce(consumed_at,expires_at),coalesce(revoked_at,expires_at)));

CREATE TABLE webauthn_challenges (
  id TEXT PRIMARY KEY NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('signup','signin','add','recover')),
  challenge TEXT NOT NULL,
  origin TEXT NOT NULL,
  rp_id TEXT NOT NULL,
  user_id TEXT REFERENCES users(id),
  context_digest TEXT,
  login_name TEXT,
  user_handle TEXT,
  recovery_epoch INTEGER,
  expires_at INTEGER NOT NULL,
  claimed_at INTEGER
) STRICT;
CREATE INDEX challenges_by_expiry ON webauthn_challenges (expires_at);

CREATE TABLE security_events (
  id TEXT PRIMARY KEY NOT NULL,
  actor_id TEXT REFERENCES users(id),
  business_id TEXT REFERENCES businesses(id),
  subject_id TEXT REFERENCES users(id),
  event TEXT NOT NULL,
  happened_at INTEGER NOT NULL
) STRICT;
CREATE INDEX security_events_by_age ON security_events (happened_at);
CREATE INDEX security_events_by_business ON security_events (business_id,happened_at);

CREATE TABLE abuse_windows (
  subject TEXT NOT NULL,
  action TEXT NOT NULL,
  bucket INTEGER NOT NULL,
  hits INTEGER NOT NULL CHECK (hits > 0),
  PRIMARY KEY(subject, action, bucket)
) STRICT;
CREATE INDEX abuse_windows_by_age ON abuse_windows (bucket);

CREATE TRIGGER phase2_keep_last_passkey
BEFORE UPDATE OF revoked_at ON credentials
WHEN OLD.revoked_at IS NULL AND NEW.revoked_at IS NOT NULL
  AND EXISTS (
    SELECT 1 FROM account_profiles p JOIN users u ON u.id=p.user_id
    WHERE p.user_id=OLD.user_id AND u.status='active'
  )
  AND NOT EXISTS (SELECT 1 FROM credentials c WHERE c.user_id=OLD.user_id AND c.id<>OLD.id AND c.revoked_at IS NULL)
BEGIN
  SELECT RAISE(ABORT,'last_active_passkey');
END;

UPDATE foundation_config SET value='3', version=3 WHERE key='schema_version';
