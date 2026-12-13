CREATE TABLE business_profiles (
  business_id TEXT PRIMARY KEY NOT NULL REFERENCES businesses(id),
  profile_json TEXT NOT NULL CHECK (json_valid(profile_json)),
  published INTEGER NOT NULL DEFAULT 0 CHECK (published IN (0,1)),
  version INTEGER NOT NULL DEFAULT 1 CHECK (version>0),
  updated_at INTEGER NOT NULL
) STRICT;

CREATE TABLE onboarding_receipts (
  user_id TEXT NOT NULL REFERENCES users(id),
  request_key TEXT NOT NULL,
  request_hash TEXT NOT NULL,
  command_id TEXT NOT NULL UNIQUE,
  business_id TEXT NOT NULL,
  slug TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  PRIMARY KEY(user_id,request_key)
) STRICT;
CREATE INDEX onboarding_receipts_by_expiry ON onboarding_receipts (expires_at);

CREATE TABLE invitations (
  id TEXT PRIMARY KEY NOT NULL,
  code_digest TEXT NOT NULL UNIQUE,
  business_id TEXT NOT NULL,
  branch_id TEXT,
  role_id TEXT NOT NULL CHECK (role_id IN ('administrator','receptionist','staff','branch-member')),
  issuer_id TEXT NOT NULL,
  recipient_id TEXT REFERENCES users(id),
  expires_at INTEGER NOT NULL,
  consumed_at INTEGER,
  revoked_at INTEGER,
  CHECK (role_id <> 'administrator' OR recipient_id IS NOT NULL),
  CHECK (role_id <> 'branch-member' OR branch_id IS NOT NULL),
  CHECK (role_id <> 'administrator' OR branch_id IS NULL),
  FOREIGN KEY(business_id, role_id) REFERENCES roles(business_id, id),
  FOREIGN KEY(business_id, branch_id) REFERENCES branches(business_id, id),
  FOREIGN KEY(business_id, issuer_id) REFERENCES memberships(business_id, user_id)
) STRICT;
CREATE INDEX invitations_by_business ON invitations(business_id,expires_at);
CREATE INDEX invitations_by_expiry ON invitations(expires_at);
CREATE INDEX invitations_cleanup ON invitations(min(expires_at,coalesce(consumed_at,expires_at),coalesce(revoked_at,expires_at)));

CREATE TABLE business_media (
  business_id TEXT NOT NULL REFERENCES business_profiles(business_id),
  slot TEXT NOT NULL CHECK (slot IN ('logo','cover')),
  png BLOB NOT NULL,
  CHECK ((slot='logo' AND length(png) BETWEEN 45 AND 16384)
      OR (slot='cover' AND length(png) BETWEEN 45 AND 32768)),
  PRIMARY KEY(business_id,slot)
) STRICT;

CREATE INDEX membership_ownership ON memberships(business_id,role_id,status,user_id);
ALTER TABLE memberships ADD COLUMN authority_since INTEGER NOT NULL DEFAULT 0;

CREATE TRIGGER phase2_memberships_keep_history
BEFORE DELETE ON memberships
WHEN EXISTS (SELECT 1 FROM business_profiles p WHERE p.business_id=OLD.business_id)
BEGIN
  SELECT RAISE(ABORT,'managed_membership_requires_deactivation');
END;

CREATE TRIGGER phase2_memberships_immutable_scope
BEFORE UPDATE OF business_id, user_id ON memberships
WHEN NEW.business_id<>OLD.business_id OR NEW.user_id<>OLD.user_id
BEGIN
  SELECT RAISE(ABORT,'membership_scope_immutable');
END;

CREATE TRIGGER phase2_keep_last_owner
BEFORE UPDATE OF role_id,status ON memberships
WHEN OLD.role_id='owner' AND OLD.status='active'
  AND (NEW.role_id IS NOT 'owner' OR NEW.status<>'active')
  AND EXISTS (SELECT 1 FROM users u WHERE u.id=OLD.user_id AND u.status='active')
  AND EXISTS (SELECT 1 FROM business_profiles p WHERE p.business_id=OLD.business_id)
  AND NOT EXISTS (
    SELECT 1 FROM memberships m JOIN users u ON u.id=m.user_id
    WHERE m.business_id=OLD.business_id AND m.user_id<>OLD.user_id AND m.role_id='owner'
      AND m.status='active' AND u.status='active'
  )
BEGIN
  SELECT RAISE(ABORT,'last_active_owner');
END;

CREATE TRIGGER phase2_prevent_ownerless_account_disable
BEFORE UPDATE OF status ON users
WHEN OLD.status='active' AND NEW.status<>'active'
  AND EXISTS (
    SELECT 1 FROM memberships m JOIN business_profiles p ON p.business_id=m.business_id
    WHERE m.user_id=OLD.id AND m.role_id='owner' AND m.status='active'
      AND NOT EXISTS (
        SELECT 1 FROM memberships other JOIN users u ON u.id=other.user_id
        WHERE other.business_id=m.business_id AND other.user_id<>OLD.id AND other.role_id='owner'
          AND other.status='active' AND u.status='active'
      )
  )
BEGIN
  SELECT RAISE(ABORT,'last_active_owner');
END;

INSERT INTO permissions VALUES ('profile:manage'), ('membership:manage'), ('ownership:transfer');
UPDATE foundation_config SET value='4', version=4 WHERE key='schema_version';
