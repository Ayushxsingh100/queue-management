CREATE TABLE candidate_guest_pending_exchanges (
  business_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK(kind IN ('appointment','queue')),
  visit_id TEXT NOT NULL,
  exchange_digest TEXT NOT NULL UNIQUE CHECK(length(exchange_digest)=43),
  exchange_expires INTEGER NOT NULL CHECK(exchange_expires>=0),
  issued_reason TEXT NOT NULL CHECK(issued_reason IN ('exchange','staff-recovery')),
  actor_id TEXT,
  claim_id TEXT UNIQUE,
  claimed_at INTEGER,
  created_at INTEGER NOT NULL CHECK(created_at>=0),
  PRIMARY KEY(business_id,kind,visit_id),
  FOREIGN KEY(business_id,actor_id) REFERENCES memberships(business_id,user_id)
) STRICT;

CREATE TABLE guest_recovery_events (
  business_id TEXT NOT NULL,
  id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK(kind IN ('appointment','queue')),
  visit_id TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  verification_method TEXT NOT NULL CHECK(verification_method IN ('in-person-id','branch-reference-check','verified-callback-log')),
  verification_note TEXT NOT NULL CHECK(length(trim(verification_note)) BETWEEN 5 AND 200),
  status TEXT NOT NULL CHECK(status IN ('issued','consumed','revoked','expired')),
  expires_at INTEGER NOT NULL CHECK(expires_at>=0),
  created_at INTEGER NOT NULL CHECK(created_at>=0),
  PRIMARY KEY(business_id,id),
  FOREIGN KEY(business_id,actor_id) REFERENCES memberships(business_id,user_id)
) STRICT;
CREATE INDEX guest_recovery_by_visit ON guest_recovery_events(business_id,kind,visit_id,created_at DESC);

CREATE TABLE local_system_job_grants_next (
  business_id TEXT NOT NULL,
  branch_id TEXT NOT NULL,
  capability TEXT NOT NULL CHECK(capability IN (
    'appointment-no-show','waitlist-match','waitlist-expire','waitlist-replace',
    'upcoming-turn','customer-followup','notification-fanout','notification-dispatch',
    'queue-outbox-repair','webhook-mock','expired-record-maintenance')),
  enabled INTEGER NOT NULL DEFAULT 0 CHECK(enabled IN (0,1)),
  generation INTEGER NOT NULL DEFAULT 0 CHECK(generation>=0),
  lease TEXT,
  lease_until INTEGER,
  next_at INTEGER NOT NULL DEFAULT 0,
  failures INTEGER NOT NULL DEFAULT 0 CHECK(failures BETWEEN 0 AND 8),
  PRIMARY KEY(business_id,branch_id,capability),
  FOREIGN KEY(business_id,branch_id) REFERENCES operation_branches(business_id,id),
  CHECK((lease IS NULL)=(lease_until IS NULL))
) STRICT;
INSERT INTO local_system_job_grants_next SELECT * FROM local_system_job_grants;

CREATE TABLE local_system_job_runs_next (
  business_id TEXT NOT NULL,
  branch_id TEXT NOT NULL,
  capability TEXT NOT NULL,
  generation INTEGER NOT NULL,
  actor TEXT NOT NULL CHECK(actor='system:local-scheduler'),
  finished_at INTEGER NOT NULL,
  outcome TEXT NOT NULL CHECK(outcome IN ('completed','retry')),
  PRIMARY KEY(business_id,branch_id,capability,generation),
  FOREIGN KEY(business_id,branch_id,capability) REFERENCES local_system_job_grants_next(business_id,branch_id,capability)
) STRICT;
INSERT INTO local_system_job_runs_next SELECT * FROM local_system_job_runs;

DROP TRIGGER IF EXISTS local_system_cancel_changed_policy;
DROP TRIGGER IF EXISTS local_system_cancel_changed_business;
DROP TRIGGER IF EXISTS local_system_cancel_changed_grant;
DROP TABLE local_system_job_runs;
DROP TABLE local_system_job_grants;
ALTER TABLE local_system_job_grants_next RENAME TO local_system_job_grants;
ALTER TABLE local_system_job_runs_next RENAME TO local_system_job_runs;

CREATE INDEX local_system_job_ready ON local_system_job_grants(capability,next_at,business_id,branch_id) WHERE enabled=1;

CREATE TRIGGER local_system_cancel_changed_policy AFTER UPDATE ON appointment_job_policy
BEGIN
  UPDATE local_system_job_grants SET generation=generation+1,lease=NULL,lease_until=NULL
    WHERE business_id=NEW.business_id AND branch_id=NEW.branch_id
      AND ((OLD.mark_no_show<>NEW.mark_no_show AND capability='appointment-no-show')
        OR (OLD.match_waitlist<>NEW.match_waitlist AND capability IN ('waitlist-match','waitlist-expire','waitlist-replace')));
END;

CREATE TRIGGER local_system_cancel_changed_comms AFTER UPDATE ON communication_settings
BEGIN
  UPDATE local_system_job_grants SET generation=generation+1,lease=NULL,lease_until=NULL
    WHERE business_id=NEW.business_id AND capability IN ('upcoming-turn','customer-followup');
END;

CREATE TRIGGER local_system_cancel_changed_business AFTER UPDATE OF status ON businesses
WHEN OLD.status<>NEW.status
BEGIN
  UPDATE local_system_job_grants SET generation=generation+1,lease=NULL,lease_until=NULL WHERE business_id=NEW.id;
END;

CREATE TRIGGER local_system_cancel_changed_grant AFTER UPDATE OF enabled ON local_system_job_grants
WHEN OLD.enabled<>NEW.enabled
BEGIN
  UPDATE local_system_job_grants SET generation=generation+1,lease=NULL,lease_until=NULL
    WHERE business_id=NEW.business_id AND branch_id=NEW.branch_id AND capability=NEW.capability;
END;

UPDATE foundation_config SET value='41',version=41 WHERE key='schema_version';
