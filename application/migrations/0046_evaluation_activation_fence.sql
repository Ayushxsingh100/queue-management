CREATE TABLE evaluation_activation (
  singleton INTEGER PRIMARY KEY CHECK (singleton=1),
  generation INTEGER NOT NULL CHECK (generation>0),
  access_secret_digest TEXT NOT NULL,
  suspended INTEGER NOT NULL CHECK (suspended IN (0,1))
) STRICT;

CREATE TABLE evaluation_retired_secrets (
  access_secret_digest TEXT PRIMARY KEY NOT NULL
) STRICT;

CREATE TRIGGER evaluation_activation_retire_secret
BEFORE UPDATE OF access_secret_digest ON evaluation_activation
WHEN NEW.access_secret_digest<>OLD.access_secret_digest
BEGIN
  SELECT CASE WHEN EXISTS(
    SELECT 1 FROM evaluation_retired_secrets WHERE access_secret_digest=NEW.access_secret_digest
  ) THEN RAISE(ABORT,'evaluation_secret_retired') END;
  INSERT INTO evaluation_retired_secrets VALUES(OLD.access_secret_digest);
END;

ALTER TABLE evaluation_invitations ADD COLUMN activation_generation INTEGER NOT NULL DEFAULT 0;
ALTER TABLE evaluation_sessions ADD COLUMN activation_generation INTEGER NOT NULL DEFAULT 0;

-- Pre-activation authority is retained for history only. A v46 installation
-- issues fresh invitations after the maintainer initialises the activation row.
UPDATE evaluation_sessions SET revoked_at=unixepoch()*1000 WHERE revoked_at IS NULL;
UPDATE evaluation_invitations SET revoked_at=unixepoch()*1000 WHERE revoked_at IS NULL;

CREATE TRIGGER evaluation_session_redeems_invitation
AFTER INSERT ON evaluation_sessions
WHEN NEW.invitation_id IS NOT NULL
BEGIN
  UPDATE evaluation_invitations SET uses_count=uses_count+1
  WHERE id=NEW.invitation_id
    AND revoked_at IS NULL AND expires_at>NEW.created_at AND uses_count<max_uses
    AND access_secret_digest=NEW.access_secret_digest
    AND activation_generation=NEW.activation_generation;
  SELECT CASE WHEN changes()<>1 THEN RAISE(ABORT,'evaluation_invitation_unavailable') END;
END;

UPDATE foundation_config SET value='46', version=46 WHERE key='schema_version';
