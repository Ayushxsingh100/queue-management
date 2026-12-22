CREATE TABLE local_system_job_cycles (
  business_id TEXT NOT NULL,
  branch_id TEXT NOT NULL,
  capability TEXT NOT NULL,
  cycle INTEGER NOT NULL,
  operation TEXT NOT NULL,
  previous_cycle INTEGER,
  replayed_by TEXT,
  started_at INTEGER NOT NULL,
  deadline INTEGER NOT NULL,
  attempts INTEGER NOT NULL CHECK(attempts BETWEEN 1 AND 5),
  state TEXT NOT NULL CHECK(state IN ('leased','retry_due','succeeded','dead_letter','cancelled')),
  finished_at INTEGER,
  PRIMARY KEY(business_id,branch_id,capability,cycle),
  FOREIGN KEY(business_id,branch_id,capability) REFERENCES local_system_job_grants(business_id,branch_id,capability)
) STRICT;
CREATE UNIQUE INDEX local_system_open_cycle ON local_system_job_cycles(business_id,branch_id,capability)
  WHERE state IN ('leased','retry_due');
CREATE INDEX local_system_open_cycle_deadline ON local_system_job_cycles(deadline,business_id,branch_id,capability)
  WHERE state IN ('leased','retry_due');

CREATE TABLE local_system_job_attempts (
  business_id TEXT NOT NULL,
  branch_id TEXT NOT NULL,
  capability TEXT NOT NULL,
  generation INTEGER NOT NULL,
  cycle INTEGER NOT NULL,
  claimed_at INTEGER NOT NULL,
  finished_at INTEGER,
  outcome TEXT CHECK(outcome IN ('completed','retry','lease_expired','authority_changed')),
  PRIMARY KEY(business_id,branch_id,capability,generation),
  FOREIGN KEY(business_id,branch_id,capability,cycle)
    REFERENCES local_system_job_cycles(business_id,branch_id,capability,cycle)
) STRICT;

CREATE TABLE local_system_job_replays (
  business_id TEXT NOT NULL,
  branch_id TEXT NOT NULL,
  capability TEXT NOT NULL,
  cycle INTEGER NOT NULL,
  actor_id TEXT NOT NULL,
  requested_at INTEGER NOT NULL,
  consumed_at INTEGER,
  PRIMARY KEY(business_id,branch_id,capability,cycle),
  FOREIGN KEY(business_id,branch_id,capability,cycle)
    REFERENCES local_system_job_cycles(business_id,branch_id,capability,cycle)
) STRICT;

CREATE TABLE local_system_upcoming_cursor (
  business_id TEXT NOT NULL,
  branch_id TEXT NOT NULL,
  lane_id TEXT NOT NULL,
  PRIMARY KEY(business_id,branch_id),
  FOREIGN KEY(business_id,branch_id) REFERENCES operation_branches(business_id,id)
) STRICT;

CREATE TRIGGER local_system_bounded_claim AFTER UPDATE OF lease ON local_system_job_grants
WHEN NEW.lease IS NOT NULL AND NEW.lease IS NOT OLD.lease AND NEW.capability IN (
  'appointment-no-show','waitlist-match','waitlist-expire','waitlist-replace','upcoming-turn',
  'notification-fanout','notification-dispatch','queue-outbox-repair')
BEGIN
  UPDATE local_system_job_attempts SET finished_at=CAST(unixepoch('subsec')*1000 AS INTEGER),outcome='lease_expired'
    WHERE business_id=OLD.business_id AND branch_id=OLD.branch_id AND capability=OLD.capability
      AND generation=OLD.generation AND finished_at IS NULL;
  UPDATE local_system_job_cycles SET attempts=attempts+1,state='leased'
    WHERE business_id=NEW.business_id AND branch_id=NEW.branch_id AND capability=NEW.capability
      AND state IN ('leased','retry_due');
  INSERT INTO local_system_job_cycles
    SELECT NEW.business_id,NEW.branch_id,NEW.capability,NEW.generation,
      CASE WHEN NEW.capability='notification-dispatch' AND NEW.generation%2=1 AND EXISTS(
        SELECT 1 FROM appointment_reminder_reconciliation r
        WHERE r.business_id=NEW.business_id AND r.branch_id=NEW.branch_id AND r.done=0
      ) THEN 'reminder-reconciliation' ELSE NEW.capability END,
      (SELECT max(r.cycle) FROM local_system_job_replays r WHERE r.business_id=NEW.business_id AND r.branch_id=NEW.branch_id
        AND r.capability=NEW.capability AND r.consumed_at IS NULL),
      (SELECT r.actor_id FROM local_system_job_replays r WHERE r.business_id=NEW.business_id AND r.branch_id=NEW.branch_id
        AND r.capability=NEW.capability AND r.consumed_at IS NULL ORDER BY r.cycle DESC LIMIT 1),
      CAST(unixepoch('subsec')*1000 AS INTEGER),CAST(unixepoch('subsec')*1000 AS INTEGER)+86400000,1,'leased',NULL
    WHERE changes()=0;
  UPDATE local_system_job_replays SET consumed_at=CAST(unixepoch('subsec')*1000 AS INTEGER)
    WHERE business_id=NEW.business_id AND branch_id=NEW.branch_id AND capability=NEW.capability AND consumed_at IS NULL;
  INSERT INTO local_system_job_attempts
    SELECT business_id,branch_id,capability,NEW.generation,cycle,CAST(unixepoch('subsec')*1000 AS INTEGER),NULL,NULL
    FROM local_system_job_cycles
    WHERE business_id=NEW.business_id AND branch_id=NEW.branch_id AND capability=NEW.capability AND state='leased';
END;

CREATE TRIGGER local_system_bounded_finish AFTER INSERT ON local_system_job_runs
BEGIN
  UPDATE local_system_job_attempts SET finished_at=NEW.finished_at,outcome=NEW.outcome
    WHERE business_id=NEW.business_id AND branch_id=NEW.branch_id AND capability=NEW.capability
      AND generation=NEW.generation AND finished_at IS NULL;
  UPDATE local_system_job_cycles SET
    state=CASE WHEN NEW.outcome='completed' THEN 'succeeded'
      WHEN attempts>=5 OR NEW.finished_at+60000>=deadline THEN 'dead_letter' ELSE 'retry_due' END,
    finished_at=CASE WHEN NEW.outcome='completed' OR attempts>=5 OR NEW.finished_at+60000>=deadline
      THEN NEW.finished_at ELSE NULL END
    WHERE business_id=NEW.business_id AND branch_id=NEW.branch_id AND capability=NEW.capability AND state='leased'
      AND cycle=(SELECT a.cycle FROM local_system_job_attempts a WHERE a.business_id=NEW.business_id
        AND a.branch_id=NEW.branch_id AND a.capability=NEW.capability AND a.generation=NEW.generation);
END;

-- Existing business, grant and policy triggers already invalidate generations.
CREATE TRIGGER local_system_bounded_invalidate AFTER UPDATE OF generation ON local_system_job_grants
WHEN NEW.generation>OLD.generation AND NEW.lease IS NULL
BEGIN
  UPDATE local_system_job_attempts SET finished_at=CAST(unixepoch('subsec')*1000 AS INTEGER),outcome='authority_changed'
    WHERE business_id=OLD.business_id AND branch_id=OLD.branch_id AND capability=OLD.capability
      AND generation=OLD.generation AND finished_at IS NULL;
  UPDATE local_system_job_cycles SET state='cancelled',finished_at=CAST(unixepoch('subsec')*1000 AS INTEGER)
    WHERE business_id=OLD.business_id AND branch_id=OLD.branch_id AND capability=OLD.capability
      AND state IN ('leased','retry_due');
END;

UPDATE foundation_config SET value='52',version=52 WHERE key='schema_version';
