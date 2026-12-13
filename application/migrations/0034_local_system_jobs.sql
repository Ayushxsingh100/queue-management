CREATE TABLE local_system_job_grants (
  business_id TEXT NOT NULL,
  branch_id TEXT NOT NULL,
  capability TEXT NOT NULL CHECK(capability IN ('appointment-no-show','waitlist-match','waitlist-expire','waitlist-replace',
    'notification-dispatch','queue-outbox-repair','webhook-mock','expired-record-maintenance')),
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
CREATE INDEX local_system_job_ready ON local_system_job_grants(capability,next_at,business_id,branch_id) WHERE enabled=1;

CREATE TRIGGER local_system_cancel_changed_policy AFTER UPDATE ON appointment_job_policy
WHEN OLD.mark_no_show<>NEW.mark_no_show
BEGIN
  UPDATE local_system_job_grants SET generation=generation+1,lease=NULL,lease_until=NULL
    WHERE business_id=NEW.business_id AND branch_id=NEW.branch_id AND capability='appointment-no-show';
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

CREATE TABLE local_system_job_runs (
  business_id TEXT NOT NULL,
  branch_id TEXT NOT NULL,
  capability TEXT NOT NULL,
  generation INTEGER NOT NULL,
  actor TEXT NOT NULL CHECK(actor='system:local-scheduler'),
  finished_at INTEGER NOT NULL,
  outcome TEXT NOT NULL CHECK(outcome IN ('completed','retry')),
  PRIMARY KEY(business_id,branch_id,capability,generation),
  FOREIGN KEY(business_id,branch_id,capability) REFERENCES local_system_job_grants(business_id,branch_id,capability)
) STRICT;

UPDATE foundation_config SET value='34',version=34 WHERE key='schema_version';
