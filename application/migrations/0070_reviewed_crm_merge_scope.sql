CREATE TABLE crm_reviewed_merge_scope (
  business_id TEXT NOT NULL,
  merge_id TEXT NOT NULL,
  branch_id TEXT NOT NULL,
  PRIMARY KEY(business_id,merge_id),
  FOREIGN KEY(business_id,merge_id) REFERENCES crm_merge_history(business_id,id),
  FOREIGN KEY(business_id,branch_id) REFERENCES operation_branches(business_id,id)
) STRICT;

CREATE TRIGGER crm_reviewed_merge_scope_immutable_update
BEFORE UPDATE ON crm_reviewed_merge_scope BEGIN SELECT RAISE(ABORT,'crm_merge_immutable'); END;

CREATE TRIGGER crm_reviewed_merge_scope_immutable_delete
BEFORE DELETE ON crm_reviewed_merge_scope BEGIN SELECT RAISE(ABORT,'crm_merge_immutable'); END;

UPDATE foundation_config SET value='70',version=70 WHERE key='schema_version';
