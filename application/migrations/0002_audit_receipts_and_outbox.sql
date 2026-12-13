CREATE TABLE command_receipts (
  business_id TEXT NOT NULL,
  branch_id TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  operation TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  command_id TEXT NOT NULL,
  fingerprint TEXT NOT NULL,
  result_json TEXT NOT NULL CHECK (json_valid(result_json)),
  created_at INTEGER NOT NULL,
  PRIMARY KEY (business_id, actor_id, operation, idempotency_key),
  UNIQUE (business_id, branch_id, command_id),
  FOREIGN KEY (business_id, branch_id) REFERENCES branches(business_id, id),
  FOREIGN KEY (business_id, actor_id) REFERENCES memberships(business_id, user_id)
) STRICT;
CREATE INDEX receipts_by_age ON command_receipts (created_at);

CREATE TABLE audit_records (
  business_id TEXT NOT NULL,
  branch_id TEXT NOT NULL,
  command_id TEXT NOT NULL,
  action TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (business_id, branch_id, command_id),
  FOREIGN KEY (business_id, branch_id, command_id) REFERENCES command_receipts(business_id, branch_id, command_id)
    ON DELETE RESTRICT
) STRICT;
CREATE INDEX audit_scope_history ON audit_records (business_id, branch_id, created_at);

CREATE TABLE outbox (
  business_id TEXT NOT NULL,
  branch_id TEXT NOT NULL,
  event_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  payload_json TEXT NOT NULL CHECK (json_valid(payload_json)),
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'leased', 'sent', 'dead')),
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  available_at INTEGER NOT NULL,
  lease_id TEXT,
  lease_until INTEGER,
  PRIMARY KEY (business_id, branch_id, event_id),
  FOREIGN KEY (business_id, branch_id, event_id) REFERENCES command_receipts(business_id, branch_id, command_id)
    ON DELETE RESTRICT,
  CHECK ((status = 'leased' AND lease_id IS NOT NULL AND lease_until IS NOT NULL)
    OR (status <> 'leased' AND lease_id IS NULL AND lease_until IS NULL))
) STRICT;
CREATE INDEX outbox_dispatch ON outbox (status, available_at, business_id, branch_id, event_id);
CREATE INDEX outbox_lease_expiry ON outbox (status, lease_until);
UPDATE foundation_config SET value = '2', version = 2 WHERE key = 'schema_version';
