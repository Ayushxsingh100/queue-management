CREATE TABLE queue_feedback (
  business_id TEXT NOT NULL,
  entry_id TEXT NOT NULL,
  rating INTEGER NOT NULL CHECK(rating BETWEEN 1 AND 5),
  comment TEXT NOT NULL CHECK(length(comment)<=500),
  recorded_at INTEGER NOT NULL CHECK(recorded_at>=0),
  PRIMARY KEY(business_id,entry_id),
  FOREIGN KEY(business_id,entry_id) REFERENCES queue_entries(business_id,id)
) STRICT;

CREATE TRIGGER queue_feedback_completed_only BEFORE INSERT ON queue_feedback
WHEN NOT EXISTS(
  SELECT 1 FROM queue_entries e WHERE e.business_id=NEW.business_id AND e.id=NEW.entry_id AND e.status='completed'
)
BEGIN
  SELECT RAISE(ABORT,'feedback_visit_unavailable');
END;

CREATE TABLE crm_merge_history (
  business_id TEXT NOT NULL,
  id TEXT NOT NULL,
  source_id TEXT NOT NULL,
  target_id TEXT NOT NULL,
  audit_id TEXT NOT NULL UNIQUE REFERENCES security_events(id),
  PRIMARY KEY(business_id,id),
  FOREIGN KEY(business_id,source_id) REFERENCES crm_customers(business_id,id),
  FOREIGN KEY(business_id,target_id) REFERENCES crm_customers(business_id,id),
  CHECK(source_id<>target_id)
) STRICT;
CREATE INDEX crm_merge_source ON crm_merge_history(business_id,source_id);
CREATE INDEX crm_merge_target ON crm_merge_history(business_id,target_id);

CREATE TABLE crm_merge_reversals (
  business_id TEXT NOT NULL,
  merge_id TEXT NOT NULL,
  audit_id TEXT NOT NULL UNIQUE REFERENCES security_events(id),
  PRIMARY KEY(business_id,merge_id),
  FOREIGN KEY(business_id,merge_id) REFERENCES crm_merge_history(business_id,id)
) STRICT;

CREATE VIEW crm_active_merges AS
SELECT m.business_id,m.id,m.source_id,m.target_id
FROM crm_merge_history m LEFT JOIN crm_merge_reversals r ON r.business_id=m.business_id AND r.merge_id=m.id
WHERE r.merge_id IS NULL;

CREATE TRIGGER crm_merge_conflict BEFORE INSERT ON crm_merge_history
WHEN EXISTS (SELECT 1 FROM crm_active_merges m WHERE m.business_id=NEW.business_id
  AND (m.source_id IN(NEW.source_id,NEW.target_id) OR m.target_id=NEW.source_id))
  OR (SELECT count(*) FROM crm_active_merges m WHERE m.business_id=NEW.business_id AND m.target_id=NEW.target_id)>=20
  OR (SELECT count(*) FROM crm_merge_history m WHERE m.business_id=NEW.business_id AND m.source_id=NEW.source_id)>=40
  OR NOT EXISTS (SELECT 1 FROM security_events a WHERE a.id=NEW.audit_id AND a.business_id=NEW.business_id AND a.event='crm.customer.merged')
BEGIN
  SELECT RAISE(ABORT,'crm_merge_conflict');
END;

CREATE TRIGGER crm_merge_reverse_audit BEFORE INSERT ON crm_merge_reversals
WHEN NOT EXISTS (SELECT 1 FROM security_events a WHERE a.id=NEW.audit_id AND a.business_id=NEW.business_id AND a.event='crm.customer.merge-reversed')
BEGIN
  SELECT RAISE(ABORT,'crm_merge_conflict');
END;

CREATE TRIGGER crm_merge_history_immutable_update BEFORE UPDATE ON crm_merge_history BEGIN SELECT RAISE(ABORT,'crm_merge_immutable'); END;
CREATE TRIGGER crm_merge_history_immutable_delete BEFORE DELETE ON crm_merge_history BEGIN SELECT RAISE(ABORT,'crm_merge_immutable'); END;
CREATE TRIGGER crm_merge_reverse_immutable_update BEFORE UPDATE ON crm_merge_reversals BEGIN SELECT RAISE(ABORT,'crm_merge_immutable'); END;
CREATE TRIGGER crm_merge_reverse_immutable_delete BEFORE DELETE ON crm_merge_reversals BEGIN SELECT RAISE(ABORT,'crm_merge_immutable'); END;

CREATE INDEX finance_attribution_customer ON finance_posting_attribution(business_id,customer_id,posting_id)
WHERE customer_id IS NOT NULL;

UPDATE foundation_config SET value='28',version=28 WHERE key='schema_version';
