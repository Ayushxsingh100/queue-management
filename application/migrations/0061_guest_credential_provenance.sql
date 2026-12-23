ALTER TABLE candidate_guest_pending_exchanges ADD COLUMN beneficiary_verified INTEGER NOT NULL DEFAULT 0
  CHECK(beneficiary_verified IN (0,1));
ALTER TABLE candidate_guest_access ADD COLUMN beneficiary_verified INTEGER NOT NULL DEFAULT 0
  CHECK(beneficiary_verified IN (0,1));
UPDATE foundation_config SET value='61',version=61 WHERE key='schema_version';
