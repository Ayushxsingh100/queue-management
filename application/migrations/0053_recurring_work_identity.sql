CREATE TABLE local_system_cycle_work (
  business_id TEXT NOT NULL,
  branch_id TEXT NOT NULL,
  capability TEXT NOT NULL,
  cycle INTEGER NOT NULL,
  work TEXT NOT NULL CHECK(json_valid(work) AND json_type(work)='array' AND json_array_length(work) BETWEEN 1 AND 32),
  next_at INTEGER NOT NULL,
  PRIMARY KEY(business_id,branch_id,capability,cycle),
  FOREIGN KEY(business_id,branch_id,capability,cycle)
    REFERENCES local_system_job_cycles(business_id,branch_id,capability,cycle)
) STRICT;

-- v52 did not retain the subject. Keep such records visible without inferring it.
CREATE VIEW local_system_unresolved_cycles AS
SELECT c.* FROM local_system_job_cycles c
WHERE NOT EXISTS(SELECT 1 FROM local_system_cycle_work w
  WHERE (w.business_id,w.branch_id,w.capability,w.cycle)=(c.business_id,c.branch_id,c.capability,c.cycle));

CREATE TABLE local_system_work_members (
  business_id TEXT NOT NULL,
  branch_id TEXT NOT NULL,
  capability TEXT NOT NULL,
  operation TEXT NOT NULL,
  work_key TEXT NOT NULL,
  cycle INTEGER NOT NULL,
  PRIMARY KEY(business_id,branch_id,capability,operation,work_key,cycle),
  FOREIGN KEY(business_id,branch_id,capability,cycle)
    REFERENCES local_system_cycle_work(business_id,branch_id,capability,cycle)
) STRICT;

CREATE TABLE local_system_replay_resolutions (
  business_id TEXT NOT NULL,
  branch_id TEXT NOT NULL,
  capability TEXT NOT NULL,
  cycle INTEGER NOT NULL,
  resolution TEXT NOT NULL CHECK(resolution IN ('current','no_longer_eligible')),
  at INTEGER NOT NULL,
  PRIMARY KEY(business_id,branch_id,capability,cycle),
  FOREIGN KEY(business_id,branch_id,capability,cycle)
    REFERENCES local_system_cycle_work(business_id,branch_id,capability,cycle)
) STRICT;

CREATE TABLE local_system_legacy_resolution (
  business_id TEXT NOT NULL,
  branch_id TEXT NOT NULL,
  capability TEXT NOT NULL,
  cycle INTEGER NOT NULL,
  original_state TEXT NOT NULL,
  pending_replay INTEGER NOT NULL CHECK(pending_replay IN (0,1)),
  quarantined_at INTEGER NOT NULL,
  reconciled_at INTEGER,
  reviewer_id TEXT REFERENCES users(id),
  reason TEXT,
  PRIMARY KEY(business_id,branch_id,capability,cycle),
  FOREIGN KEY(business_id,branch_id,capability,cycle)
    REFERENCES local_system_job_cycles(business_id,branch_id,capability,cycle),
  CHECK((reconciled_at IS NULL AND reviewer_id IS NULL AND reason IS NULL)
    OR (reconciled_at IS NOT NULL AND reviewer_id IS NOT NULL AND length(trim(reason)) BETWEEN 1 AND 160))
) STRICT;
INSERT INTO local_system_legacy_resolution(business_id,branch_id,capability,cycle,original_state,pending_replay,quarantined_at)
SELECT c.business_id,c.branch_id,c.capability,c.cycle,c.state,
  EXISTS(SELECT 1 FROM local_system_job_replays r
    WHERE (r.business_id,r.branch_id,r.capability,r.cycle)=(c.business_id,c.branch_id,c.capability,c.cycle)
      AND r.consumed_at IS NULL),CAST(unixepoch('subsec')*1000 AS INTEGER)
FROM local_system_job_cycles c WHERE c.state IN ('leased','retry_due','dead_letter');

DROP INDEX local_system_open_cycle;
DROP TRIGGER local_system_bounded_claim;
DROP TRIGGER local_system_bounded_invalidate;

ALTER TABLE local_system_job_grants ADD COLUMN selected_operation TEXT;
ALTER TABLE local_system_job_grants ADD COLUMN selected_work TEXT;
ALTER TABLE local_system_job_grants ADD COLUMN selected_cycle INTEGER;
ALTER TABLE local_system_job_grants ADD COLUMN selected_replay INTEGER NOT NULL DEFAULT 0 CHECK(selected_replay IN (0,1));

UPDATE local_system_job_attempts SET finished_at=CAST(unixepoch('subsec')*1000 AS INTEGER),outcome='authority_changed'
WHERE finished_at IS NULL;
UPDATE local_system_job_cycles SET state='cancelled',finished_at=CAST(unixepoch('subsec')*1000 AS INTEGER)
WHERE state IN ('leased','retry_due');
UPDATE local_system_job_grants SET generation=generation+1,lease=NULL,lease_until=NULL,next_at=0,failures=0
WHERE capability IN ('appointment-no-show','waitlist-match','waitlist-expire','waitlist-replace','upcoming-turn',
  'notification-fanout','notification-dispatch','queue-outbox-repair');

CREATE TRIGGER local_system_isolated_claim AFTER UPDATE OF lease ON local_system_job_grants
WHEN NEW.lease IS NOT NULL AND NEW.lease IS NOT OLD.lease AND NEW.selected_work IS NOT NULL
BEGIN
  INSERT INTO local_system_job_cycles
    SELECT NEW.business_id,NEW.branch_id,NEW.capability,NEW.generation,NEW.selected_operation,
      CASE WHEN NEW.selected_replay=1 THEN NEW.selected_cycle END,
      (SELECT r.actor_id FROM local_system_job_replays r
        WHERE NEW.selected_replay=1 AND (r.business_id,r.branch_id,r.capability,r.cycle)=
          (NEW.business_id,NEW.branch_id,NEW.capability,NEW.selected_cycle)),
      CAST(unixepoch('subsec')*1000 AS INTEGER),CAST(unixepoch('subsec')*1000 AS INTEGER)+86400000,1,'leased',NULL
    WHERE NEW.selected_cycle IS NULL OR NEW.selected_replay=1;
  INSERT INTO local_system_cycle_work
    SELECT NEW.business_id,NEW.branch_id,NEW.capability,NEW.generation,NEW.selected_work,0
    WHERE NEW.selected_cycle IS NULL OR NEW.selected_replay=1;
  INSERT INTO local_system_work_members
    SELECT NEW.business_id,NEW.branch_id,NEW.capability,NEW.selected_operation,j.value,NEW.generation
    FROM json_each(NEW.selected_work) j WHERE NEW.selected_cycle IS NULL OR NEW.selected_replay=1;

  UPDATE local_system_job_cycles SET attempts=attempts+1,state='leased'
    WHERE NEW.selected_replay=0 AND
      (business_id,branch_id,capability,cycle)=(NEW.business_id,NEW.branch_id,NEW.capability,NEW.selected_cycle);
  UPDATE local_system_job_attempts SET finished_at=CAST(unixepoch('subsec')*1000 AS INTEGER),outcome='lease_expired'
    WHERE (business_id,branch_id,capability,generation)=(OLD.business_id,OLD.branch_id,OLD.capability,OLD.generation)
      AND finished_at IS NULL;
  UPDATE local_system_job_replays SET consumed_at=CAST(unixepoch('subsec')*1000 AS INTEGER)
    WHERE NEW.selected_replay=1 AND
      (business_id,branch_id,capability,cycle)=(NEW.business_id,NEW.branch_id,NEW.capability,NEW.selected_cycle);
  INSERT INTO local_system_job_attempts
    VALUES(NEW.business_id,NEW.branch_id,NEW.capability,NEW.generation,
      CASE WHEN NEW.selected_replay=1 THEN NEW.generation ELSE coalesce(NEW.selected_cycle,NEW.generation) END,
      CAST(unixepoch('subsec')*1000 AS INTEGER),NULL,NULL);
END;

CREATE TRIGGER local_system_isolated_retry_due AFTER INSERT ON local_system_job_runs
WHEN NEW.outcome='retry'
BEGIN
  UPDATE local_system_cycle_work
  SET next_at=NEW.finished_at+60000*(1 << (SELECT c.attempts-1 FROM local_system_job_cycles c
    WHERE (c.business_id,c.branch_id,c.capability,c.cycle)=
      (local_system_cycle_work.business_id,local_system_cycle_work.branch_id,local_system_cycle_work.capability,local_system_cycle_work.cycle)))
  WHERE (business_id,branch_id,capability,cycle) IN (SELECT a.business_id,a.branch_id,a.capability,a.cycle
    FROM local_system_job_attempts a WHERE (a.business_id,a.branch_id,a.capability,a.generation)=
      (NEW.business_id,NEW.branch_id,NEW.capability,NEW.generation));
END;

CREATE TRIGGER local_system_bounded_invalidate AFTER UPDATE OF generation ON local_system_job_grants
WHEN NEW.generation>OLD.generation AND NEW.lease IS NULL AND NOT EXISTS(SELECT 1 FROM restore_quarantine)
BEGIN
  UPDATE local_system_job_attempts SET finished_at=CAST(unixepoch('subsec')*1000 AS INTEGER),outcome='authority_changed'
    WHERE (business_id,branch_id,capability,generation)=(OLD.business_id,OLD.branch_id,OLD.capability,OLD.generation)
      AND finished_at IS NULL;
  UPDATE local_system_job_cycles SET state='cancelled',finished_at=CAST(unixepoch('subsec')*1000 AS INTEGER)
    WHERE (business_id,branch_id,capability)=(OLD.business_id,OLD.branch_id,OLD.capability)
      AND state IN ('leased','retry_due');
END;

CREATE TRIGGER local_system_branch_changed AFTER UPDATE OF active ON operation_branches
WHEN NEW.active<>OLD.active
BEGIN
  UPDATE local_system_job_grants SET generation=generation+1,lease=NULL,lease_until=NULL
    WHERE business_id=NEW.business_id AND branch_id=NEW.id;
END;

CREATE TRIGGER local_system_publication_changed AFTER UPDATE OF published ON business_profiles
WHEN NEW.published<>OLD.published
BEGIN
  UPDATE local_system_job_grants SET generation=generation+1,lease=NULL,lease_until=NULL
    WHERE business_id=NEW.business_id AND capability IN ('waitlist-match','waitlist-replace','waitlist-expire');
END;

UPDATE foundation_config SET value='53',version=53 WHERE key='schema_version';
