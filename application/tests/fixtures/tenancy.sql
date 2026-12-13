INSERT OR IGNORE INTO users VALUES ('fixture-owner', 'active'), ('fixture-reception', 'active'),
  ('fixture-beta', 'active'), ('fixture-revoked', 'active');
INSERT OR IGNORE INTO businesses VALUES ('alpha', 'alpha-fixture', 'active'), ('beta', 'beta-fixture', 'active');
INSERT OR IGNORE INTO branches (business_id, id, display_name)
VALUES ('alpha', 'north', 'North Synthetic'), ('alpha', 'west', 'West Synthetic'),
  ('beta', 'north', 'Beta Synthetic'), ('alpha', 'rollback', 'Rollback Synthetic');
INSERT OR IGNORE INTO roles VALUES ('alpha', 'owner', 'Owner'), ('alpha', 'reception', 'Reception'),
  ('beta', 'owner', 'Owner'), ('beta', 'beta-only', 'Beta Only');
INSERT OR IGNORE INTO role_permissions VALUES ('alpha', 'owner', 'branch:read'), ('alpha', 'owner', 'branch:manage'),
  ('alpha', 'reception', 'branch:read'), ('beta', 'owner', 'branch:read'), ('beta', 'owner', 'branch:manage');
INSERT OR IGNORE INTO memberships (business_id,user_id,role_id,status) VALUES ('alpha', 'fixture-owner', 'owner', 'active'),
  ('alpha', 'fixture-reception', NULL, 'active'), ('alpha', 'fixture-revoked', 'owner', 'revoked'),
  ('beta', 'fixture-beta', 'owner', 'active');
INSERT OR IGNORE INTO branch_grants VALUES ('alpha', 'north', 'fixture-reception', 'reception');

CREATE TRIGGER IF NOT EXISTS fixture_outbox_failure
BEFORE INSERT ON outbox WHEN NEW.branch_id = 'rollback'
BEGIN
  SELECT RAISE(ABORT, 'fixture-internal-do-not-expose');
END;
