ALTER TABLE visit_document_intents ADD COLUMN credential_generation INTEGER;
ALTER TABLE visit_document_intents ADD COLUMN security_generation INTEGER;
ALTER TABLE visit_document_intents ADD COLUMN requested_at INTEGER;
ALTER TABLE visit_document_intents ADD COLUMN purpose TEXT CHECK(purpose='external-collection');
DROP INDEX visit_document_current_intent;
CREATE INDEX visit_document_intent_history
  ON visit_document_intents(business_id,appointment_id,document_id,revision,requested_at DESC,id);
CREATE INDEX visit_document_intent_recent
  ON visit_document_intents(business_id,appointment_id,document_id,requested_at DESC);

CREATE TABLE assistant_reception_requests (
  business_id TEXT NOT NULL,
  id TEXT NOT NULL,
  appointment_id TEXT NOT NULL,
  branch_id TEXT NOT NULL,
  reason TEXT NOT NULL CHECK(reason IN ('booking','availability','collection','administrative')),
  state TEXT NOT NULL CHECK(state IN ('pending','acknowledged','resolved','revoked')),
  revision INTEGER NOT NULL CHECK(revision>0),
  consent_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  credential_generation INTEGER NOT NULL,
  security_generation INTEGER NOT NULL,
  PRIMARY KEY(business_id,id),
  FOREIGN KEY(business_id,appointment_id) REFERENCES appointments(business_id,id),
  FOREIGN KEY(business_id,branch_id) REFERENCES operation_branches(business_id,id)
) STRICT;
CREATE INDEX assistant_reception_by_visit ON assistant_reception_requests(business_id,appointment_id,consent_at DESC,id);
CREATE INDEX assistant_reception_by_branch ON assistant_reception_requests(business_id,branch_id,consent_at DESC,id);
CREATE TRIGGER assistant_reception_request_transition BEFORE UPDATE ON assistant_reception_requests
WHEN NEW.business_id<>OLD.business_id OR NEW.id<>OLD.id OR NEW.appointment_id<>OLD.appointment_id
  OR NEW.branch_id<>OLD.branch_id OR NEW.reason<>OLD.reason OR NEW.consent_at<>OLD.consent_at
  OR NEW.expires_at<>OLD.expires_at OR NEW.credential_generation<>OLD.credential_generation
  OR NEW.security_generation<>OLD.security_generation OR NEW.revision<>OLD.revision+1
  OR NOT ((OLD.state='pending' AND NEW.state IN ('acknowledged','revoked'))
    OR (OLD.state='acknowledged' AND NEW.state IN ('resolved','revoked')))
BEGIN SELECT RAISE(ABORT,'handoff_transition_invalid'); END;

UPDATE foundation_config SET value='62',version=62 WHERE key='schema_version';
