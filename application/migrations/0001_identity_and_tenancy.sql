CREATE TABLE users (
  id TEXT PRIMARY KEY NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('active', 'disabled'))
) STRICT;

CREATE TABLE businesses (
  id TEXT PRIMARY KEY NOT NULL,
  slug TEXT NOT NULL UNIQUE,
  status TEXT NOT NULL CHECK (status IN ('active', 'suspended'))
) STRICT;

CREATE TABLE branches (
  business_id TEXT NOT NULL REFERENCES businesses(id),
  id TEXT NOT NULL,
  display_name TEXT NOT NULL CHECK (length(trim(display_name)) BETWEEN 1 AND 80),
  version INTEGER NOT NULL DEFAULT 1 CHECK (version > 0),
  PRIMARY KEY (business_id, id)
) STRICT;

CREATE TABLE roles (
  business_id TEXT NOT NULL REFERENCES businesses(id),
  id TEXT NOT NULL,
  name TEXT NOT NULL,
  PRIMARY KEY (business_id, id),
  UNIQUE (business_id, name)
) STRICT;

CREATE TABLE permissions (id TEXT PRIMARY KEY NOT NULL) STRICT;
INSERT INTO permissions VALUES ('branch:read'), ('branch:manage');

CREATE TABLE role_permissions (
  business_id TEXT NOT NULL,
  role_id TEXT NOT NULL,
  permission_id TEXT NOT NULL REFERENCES permissions(id),
  PRIMARY KEY (business_id, role_id, permission_id),
  FOREIGN KEY (business_id, role_id) REFERENCES roles(business_id, id)
) STRICT;

CREATE TABLE memberships (
  business_id TEXT NOT NULL REFERENCES businesses(id),
  user_id TEXT NOT NULL REFERENCES users(id),
  role_id TEXT,
  status TEXT NOT NULL CHECK (status IN ('active', 'revoked')),
  PRIMARY KEY (business_id, user_id),
  FOREIGN KEY (business_id, role_id) REFERENCES roles(business_id, id)
) STRICT;
CREATE INDEX memberships_for_identity ON memberships (user_id, business_id);

CREATE TABLE branch_grants (
  business_id TEXT NOT NULL,
  branch_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  role_id TEXT NOT NULL,
  PRIMARY KEY (business_id, branch_id, user_id, role_id),
  FOREIGN KEY (business_id, branch_id) REFERENCES branches(business_id, id),
  FOREIGN KEY (business_id, user_id) REFERENCES memberships(business_id, user_id),
  FOREIGN KEY (business_id, role_id) REFERENCES roles(business_id, id)
) STRICT;

CREATE TABLE credentials (
  id TEXT PRIMARY KEY NOT NULL,
  user_id TEXT NOT NULL REFERENCES users(id),
  public_key BLOB NOT NULL,
  signature_counter INTEGER NOT NULL DEFAULT 0 CHECK (signature_counter >= 0),
  created_at INTEGER NOT NULL,
  revoked_at INTEGER
) STRICT;
CREATE INDEX credentials_for_identity ON credentials (user_id);

CREATE TABLE sessions (
  token_digest TEXT PRIMARY KEY NOT NULL,
  user_id TEXT NOT NULL REFERENCES users(id),
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL CHECK (expires_at > created_at),
  revoked_at INTEGER
) STRICT;
CREATE INDEX sessions_by_user_and_expiry ON sessions (user_id, expires_at);
CREATE INDEX sessions_by_expiry ON sessions (expires_at);

CREATE TABLE recovery_credentials (
  secret_digest TEXT PRIMARY KEY NOT NULL,
  user_id TEXT NOT NULL REFERENCES users(id),
  issued_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL CHECK (expires_at > issued_at),
  consumed_at INTEGER,
  revoked_at INTEGER
) STRICT;
CREATE INDEX recovery_by_identity ON recovery_credentials (user_id, expires_at);

CREATE TABLE foundation_config (
  key TEXT PRIMARY KEY NOT NULL,
  value TEXT NOT NULL,
  version INTEGER NOT NULL CHECK (version > 0)
) STRICT;
INSERT INTO foundation_config VALUES ('schema_version', '1', 1);
