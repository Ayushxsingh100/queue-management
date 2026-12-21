-- A booking created through an offer reserves its exact vacancy in the
-- booking batch. The marker is removed before that batch commits.
CREATE TABLE booking_vacancy_acceptance_gate (
  business_id TEXT NOT NULL,
  vacancy_id TEXT NOT NULL,
  generation INTEGER NOT NULL,
  appointment_id TEXT NOT NULL,
  PRIMARY KEY(business_id,appointment_id)
) STRICT;

CREATE INDEX booking_vacancy_open_branch
  ON booking_vacancy_generations(business_id,branch_id,occupied_to,occupied_from)
  WHERE state='available';

-- v49 did not retain enough claim history to distinguish a freed shared slot
-- from an untouched one. Quarantine ambiguous generations instead of
-- reissuing old offers. Keep the original events, offers and attempt history.
UPDATE booking_vacancy_generations SET state='revoked'
WHERE state='available' AND EXISTS (
  SELECT 1 FROM appointments a JOIN scheduling_requirements r
    ON r.business_id=a.business_id AND r.branch_id=a.branch_id AND r.service_id=a.service_id
  WHERE a.business_id=booking_vacancy_generations.business_id AND a.id=booking_vacancy_generations.appointment_id
);

CREATE TRIGGER booking_vacancy_resource_claimed AFTER INSERT ON scheduling_claims
BEGIN
  UPDATE booking_vacancy_generations SET state='revoked'
  WHERE business_id=NEW.business_id AND appointment_id<>NEW.appointment_id AND state='available'
    AND occupied_to>NEW.occupied_from AND occupied_from<NEW.occupied_to
    AND EXISTS (
      SELECT 1 FROM appointments a JOIN scheduling_requirements r
        ON r.business_id=a.business_id AND r.branch_id=a.branch_id AND r.service_id=a.service_id
      WHERE a.business_id=booking_vacancy_generations.business_id AND a.id=booking_vacancy_generations.appointment_id
        AND r.resource_id=NEW.resource_id
    )
    AND NOT EXISTS (
      SELECT 1 FROM booking_vacancy_acceptance_gate g WHERE g.business_id=NEW.business_id
        AND g.appointment_id=NEW.appointment_id AND g.vacancy_id=booking_vacancy_generations.appointment_id
        AND g.generation=booking_vacancy_generations.generation
    );
END;

CREATE TRIGGER booking_vacancy_no_resurrection BEFORE UPDATE OF state ON booking_vacancy_generations
WHEN OLD.state IN ('revoked','filled') AND NEW.state<>OLD.state
BEGIN SELECT RAISE(ABORT,'appointment_vacancy_terminal'); END;

CREATE TRIGGER booking_vacancy_provider_booked AFTER INSERT ON appointments
WHEN NEW.status IN ('pending','confirmed','checked-in','waiting','serving')
BEGIN
  UPDATE booking_vacancy_generations SET state='revoked'
  WHERE business_id=NEW.business_id AND appointment_id<>NEW.id AND state='available' AND staff_id=NEW.staff_id
    AND occupied_to>NEW.occupied_from AND occupied_from<NEW.occupied_to
    AND NOT EXISTS (
      SELECT 1 FROM booking_vacancy_acceptance_gate g WHERE g.business_id=NEW.business_id AND g.appointment_id=NEW.id
        AND g.vacancy_id=booking_vacancy_generations.appointment_id AND g.generation=booking_vacancy_generations.generation
    );
END;

CREATE TRIGGER booking_vacancy_provider_moved AFTER UPDATE OF staff_id,occupied_from,occupied_to ON appointments
WHEN NEW.status IN ('pending','confirmed','checked-in','waiting','serving')
  AND (NEW.staff_id<>OLD.staff_id OR NEW.occupied_from<>OLD.occupied_from OR NEW.occupied_to<>OLD.occupied_to)
BEGIN
  UPDATE booking_vacancy_generations SET state='revoked'
  WHERE business_id=NEW.business_id AND appointment_id<>NEW.id AND state='available' AND staff_id=NEW.staff_id
    AND occupied_to>NEW.occupied_from AND occupied_from<NEW.occupied_to;
END;

CREATE TABLE booking_waitlist_offer_receipts (
  business_id TEXT NOT NULL,
  cancelled_id TEXT NOT NULL,
  generation INTEGER NOT NULL CHECK(generation>0),
  attempt_id TEXT NOT NULL,
  waitlist_id TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  state TEXT NOT NULL CHECK(state IN ('offered','expired','accepted','revoked')),
  PRIMARY KEY(business_id,cancelled_id,generation,attempt_id),
  FOREIGN KEY(business_id,cancelled_id,waitlist_id)
    REFERENCES booking_waitlist_offer_attempts(business_id,cancelled_id,waitlist_id)
) STRICT;
CREATE UNIQUE INDEX booking_waitlist_current_receipt
  ON booking_waitlist_offer_receipts(business_id,cancelled_id) WHERE state='offered';
CREATE INDEX booking_waitlist_receipt_recipient ON booking_waitlist_offer_receipts(business_id,waitlist_id,state);

INSERT INTO booking_waitlist_offer_receipts
SELECT o.business_id,o.cancelled_id,a.version,lower(hex(randomblob(16))),o.waitlist_id,o.expires_at,
  CASE WHEN o.accepted_id IS NOT NULL THEN 'accepted'
       WHEN v.state='revoked' THEN 'revoked'
       WHEN o.expires_at<=unixepoch('subsec')*1000 THEN 'expired' ELSE 'offered' END
FROM booking_waitlist_offers o JOIN appointments a ON a.business_id=o.business_id AND a.id=o.cancelled_id
LEFT JOIN booking_vacancy_generations v ON v.business_id=a.business_id AND v.appointment_id=a.id AND v.generation=a.version;

-- Install after the v30 triggers. Insert the history row explicitly before
-- the receipt so integrity does not depend on trigger creation order.
CREATE TRIGGER booking_waitlist_receipt_created AFTER INSERT ON booking_waitlist_offers
WHEN NEW.accepted_id IS NULL
BEGIN
  INSERT INTO booking_waitlist_offer_attempts VALUES(NEW.business_id,NEW.cancelled_id,NEW.waitlist_id)
    ON CONFLICT DO NOTHING;
  INSERT INTO booking_waitlist_offer_receipts
    SELECT NEW.business_id,NEW.cancelled_id,a.version,lower(hex(randomblob(16))),NEW.waitlist_id,NEW.expires_at,
      CASE WHEN NEW.expires_at<=unixepoch('subsec')*1000 THEN 'expired' ELSE 'offered' END
    FROM appointments a WHERE a.business_id=NEW.business_id AND a.id=NEW.cancelled_id;
END;

CREATE TRIGGER booking_waitlist_receipt_replaced AFTER UPDATE OF waitlist_id ON booking_waitlist_offers
WHEN OLD.waitlist_id<>NEW.waitlist_id
BEGIN
  UPDATE booking_waitlist_offer_receipts SET state='expired'
    WHERE business_id=OLD.business_id AND cancelled_id=OLD.cancelled_id AND state='offered';
  INSERT INTO booking_waitlist_offer_attempts VALUES(NEW.business_id,NEW.cancelled_id,NEW.waitlist_id)
    ON CONFLICT DO NOTHING;
  INSERT INTO booking_waitlist_offer_receipts
    SELECT NEW.business_id,NEW.cancelled_id,a.version,lower(hex(randomblob(16))),NEW.waitlist_id,NEW.expires_at,'offered'
    FROM appointments a WHERE a.business_id=NEW.business_id AND a.id=NEW.cancelled_id;
END;

CREATE TRIGGER booking_waitlist_receipt_expired AFTER DELETE ON booking_waitlist_offers
BEGIN
  UPDATE booking_waitlist_offer_receipts SET state='expired'
    WHERE business_id=OLD.business_id AND cancelled_id=OLD.cancelled_id AND state='offered';
END;

CREATE TRIGGER booking_waitlist_receipt_accepted AFTER UPDATE OF accepted_id ON booking_waitlist_offers
WHEN OLD.accepted_id IS NULL AND NEW.accepted_id IS NOT NULL
BEGIN
  UPDATE booking_waitlist_offer_receipts SET state='accepted'
    WHERE business_id=NEW.business_id AND cancelled_id=NEW.cancelled_id AND state='offered'
      AND waitlist_id=NEW.waitlist_id;
END;

CREATE TRIGGER booking_waitlist_receipt_revoked AFTER UPDATE OF state ON booking_vacancy_generations
WHEN OLD.state='available' AND NEW.state='revoked'
BEGIN
  UPDATE booking_waitlist_offer_receipts SET state='revoked'
    WHERE business_id=NEW.business_id AND cancelled_id=NEW.appointment_id AND generation=NEW.generation AND state='offered';
END;

CREATE TRIGGER booking_waitlist_receipt_withdrawn AFTER INSERT ON booking_waitlist_withdrawals
BEGIN
  UPDATE booking_waitlist_offer_receipts SET state='revoked'
    WHERE business_id=NEW.business_id AND waitlist_id=NEW.waitlist_id AND state='offered';
END;

CREATE TABLE booking_waitlist_priorities (
  business_id TEXT NOT NULL,
  waitlist_id TEXT NOT NULL,
  tier INTEGER NOT NULL CHECK(tier BETWEEN 0 AND 2),
  updated_at INTEGER NOT NULL,
  PRIMARY KEY(business_id,waitlist_id),
  FOREIGN KEY(business_id,waitlist_id) REFERENCES booking_waitlist(business_id,id)
) STRICT;
CREATE TABLE booking_waitlist_priority_history (
  id TEXT PRIMARY KEY NOT NULL,
  business_id TEXT NOT NULL,
  waitlist_id TEXT NOT NULL,
  actor_id TEXT NOT NULL REFERENCES users(id),
  tier INTEGER NOT NULL CHECK(tier BETWEEN 0 AND 2),
  reason TEXT NOT NULL CHECK(length(reason) BETWEEN 1 AND 160),
  happened_at INTEGER NOT NULL,
  FOREIGN KEY(business_id,waitlist_id) REFERENCES booking_waitlist(business_id,id)
) STRICT;

CREATE TABLE appointment_automation_jobs (
  id TEXT PRIMARY KEY NOT NULL,
  event_id TEXT NOT NULL REFERENCES appointment_workflow_events(event_id),
  business_id TEXT NOT NULL,
  branch_id TEXT NOT NULL,
  consumer TEXT NOT NULL CHECK(consumer='native-appointment-inbox'),
  replay_of TEXT REFERENCES appointment_automation_jobs(id),
  state TEXT NOT NULL CHECK(state IN ('pending','leased','succeeded','retry_due','dead_letter','cancelled')),
  due_at INTEGER NOT NULL,
  deadline INTEGER NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0 CHECK(attempts BETWEEN 0 AND 5),
  generation INTEGER NOT NULL DEFAULT 0,
  lease TEXT,
  lease_until INTEGER,
  grant_generation INTEGER,
  reason TEXT,
  FOREIGN KEY(business_id,branch_id) REFERENCES operation_branches(business_id,id),
  CHECK((state='leased')=(lease IS NOT NULL AND lease_until IS NOT NULL AND grant_generation IS NOT NULL))
) STRICT;
CREATE UNIQUE INDEX appointment_automation_root ON appointment_automation_jobs(event_id,consumer) WHERE replay_of IS NULL;
CREATE UNIQUE INDEX appointment_automation_replay ON appointment_automation_jobs(replay_of) WHERE replay_of IS NOT NULL;
CREATE INDEX appointment_automation_due ON appointment_automation_jobs(due_at,id)
  WHERE state IN ('pending','retry_due','leased');
CREATE INDEX appointment_automation_history ON appointment_automation_jobs(business_id,branch_id,state,due_at DESC,id);

CREATE TABLE appointment_automation_turns (
  business_id TEXT PRIMARY KEY NOT NULL REFERENCES businesses(id),
  last_claimed INTEGER NOT NULL
) STRICT;
CREATE TABLE local_system_scheduler_cursor (
  id INTEGER PRIMARY KEY CHECK(id=1),
  capability TEXT NOT NULL
) STRICT;
CREATE TRIGGER local_system_scheduler_turn AFTER UPDATE OF generation ON local_system_job_grants
WHEN NEW.generation>OLD.generation AND NEW.lease IS NOT NULL
BEGIN
  INSERT INTO local_system_scheduler_cursor VALUES(1,NEW.capability)
    ON CONFLICT(id) DO UPDATE SET capability=excluded.capability;
  INSERT INTO appointment_automation_turns VALUES(NEW.business_id,CAST(unixepoch('subsec')*1000 AS INTEGER))
    ON CONFLICT(business_id) DO UPDATE SET last_claimed=excluded.last_claimed;
END;
CREATE TABLE appointment_automation_attempts (
  job_id TEXT NOT NULL REFERENCES appointment_automation_jobs(id),
  generation INTEGER NOT NULL,
  claimed_at INTEGER NOT NULL,
  finished_at INTEGER,
  outcome TEXT,
  PRIMARY KEY(job_id,generation)
) STRICT;
CREATE TABLE appointment_automation_receipts (
  event_id TEXT NOT NULL REFERENCES appointment_workflow_events(event_id),
  consumer TEXT NOT NULL,
  job_id TEXT NOT NULL REFERENCES appointment_automation_jobs(id),
  outcome TEXT NOT NULL CHECK(outcome IN ('placed','already_placed')),
  committed_at INTEGER NOT NULL,
  PRIMARY KEY(event_id,consumer)
) STRICT;

CREATE TRIGGER appointment_automation_event AFTER INSERT ON appointment_workflow_events
WHEN NEW.kind IN ('pending','confirmed','cancelled','checked-in','completed') AND NEW.restore_epoch='initial'
BEGIN
  INSERT INTO appointment_automation_jobs(id,event_id,business_id,branch_id,consumer,state,due_at,deadline)
  SELECT lower(hex(randomblob(16))),NEW.event_id,a.business_id,a.branch_id,'native-appointment-inbox','pending',
    NEW.occurred_at,NEW.occurred_at+86400000
  FROM appointments a WHERE a.business_id=NEW.business_id AND a.id=NEW.appointment_id
    AND NOT EXISTS(SELECT 1 FROM restore_quarantine);
END;

CREATE TRIGGER appointment_automation_claimed AFTER UPDATE OF generation ON appointment_automation_jobs
WHEN NEW.generation>OLD.generation AND NEW.state='leased'
BEGIN
  UPDATE appointment_automation_attempts SET finished_at=CAST(unixepoch('subsec')*1000 AS INTEGER),outcome='lease_expired'
    WHERE job_id=OLD.id AND generation=OLD.generation AND finished_at IS NULL;
  INSERT INTO appointment_automation_attempts(job_id,generation,claimed_at)
    VALUES(NEW.id,NEW.generation,CAST(unixepoch('subsec')*1000 AS INTEGER));
  INSERT INTO appointment_automation_turns VALUES(NEW.business_id,CAST(unixepoch('subsec')*1000 AS INTEGER))
    ON CONFLICT(business_id) DO UPDATE SET last_claimed=excluded.last_claimed;
END;

CREATE TRIGGER appointment_automation_finished AFTER UPDATE OF state ON appointment_automation_jobs
WHEN NEW.state<>'leased' AND OLD.state='leased'
BEGIN
  UPDATE appointment_automation_attempts SET finished_at=CAST(unixepoch('subsec')*1000 AS INTEGER),outcome=coalesce(NEW.reason,NEW.state)
    WHERE job_id=OLD.id AND generation=OLD.generation AND finished_at IS NULL;
END;

CREATE TABLE appointment_action_intents_next (
  digest TEXT PRIMARY KEY NOT NULL CHECK(length(digest)=43),
  audience TEXT NOT NULL CHECK(length(audience)=43),
  business_id TEXT NOT NULL,
  appointment_id TEXT NOT NULL,
  operation TEXT NOT NULL CHECK(operation IN ('cancel','reschedule','attendance')),
  revision INTEGER NOT NULL CHECK(revision>0),
  fingerprint TEXT NOT NULL CHECK(length(fingerprint)=43),
  expires_at INTEGER NOT NULL,
  consumed_at INTEGER,
  result_revision INTEGER,
  CHECK((consumed_at IS NULL)=(result_revision IS NULL)),
  FOREIGN KEY(business_id,appointment_id) REFERENCES appointments(business_id,id)
) STRICT;
INSERT INTO appointment_action_intents_next SELECT * FROM appointment_action_intents;
DROP TABLE appointment_action_intents;
ALTER TABLE appointment_action_intents_next RENAME TO appointment_action_intents;
CREATE INDEX appointment_action_intents_by_visit ON appointment_action_intents(business_id,appointment_id,audience,expires_at);

-- Attendance notices share the native appointment notice transport and
-- preference row. The origin preserves the typed presentation and receipt.
CREATE TRIGGER appointment_attendance_request_notice AFTER INSERT ON appointment_attendance
BEGIN
  INSERT INTO communication_outbox(business_id,kind,visit_id,origin,event,appointment_version,due_at,created_at)
  SELECT NEW.business_id,'appointment',NEW.appointment_id,'attendance:request:'||NEW.revision,
    'appointment_reminder',NEW.revision,NEW.requested_at,NEW.requested_at
  WHERE EXISTS(SELECT 1 FROM communication_preferences p WHERE p.business_id=NEW.business_id AND p.kind='appointment'
    AND p.visit_id=NEW.appointment_id AND p.enabled=1)
    AND NOT EXISTS(SELECT 1 FROM restore_quarantine)
  ON CONFLICT DO NOTHING;
END;

CREATE TRIGGER appointment_attendance_response_notice AFTER UPDATE OF response ON appointment_attendance
WHEN OLD.response IS NULL AND NEW.response IS NOT NULL
BEGIN
  INSERT INTO communication_outbox(business_id,kind,visit_id,origin,event,appointment_version,due_at,created_at)
  SELECT NEW.business_id,'appointment',NEW.appointment_id,'attendance:response:'||NEW.revision,
    'appointment_reminder',NEW.revision,NEW.responded_at,NEW.responded_at
  WHERE EXISTS(SELECT 1 FROM communication_preferences p WHERE p.business_id=NEW.business_id AND p.kind='appointment'
    AND p.visit_id=NEW.appointment_id AND p.enabled=1)
    AND NOT EXISTS(SELECT 1 FROM restore_quarantine)
  ON CONFLICT DO NOTHING;
END;

CREATE TABLE appointment_reminder_reconciliation (
  business_id TEXT NOT NULL,
  branch_id TEXT NOT NULL,
  generation INTEGER NOT NULL DEFAULT 1,
  starts_after INTEGER NOT NULL DEFAULT 0,
  id_after TEXT NOT NULL DEFAULT '',
  done INTEGER NOT NULL DEFAULT 0 CHECK(done IN (0,1)),
  PRIMARY KEY(business_id,branch_id),
  FOREIGN KEY(business_id,branch_id) REFERENCES appointment_reminder_policy(business_id,branch_id)
) STRICT;
INSERT INTO appointment_reminder_reconciliation(business_id,branch_id)
  SELECT business_id,branch_id FROM appointment_reminder_policy;
CREATE INDEX appointment_reminder_reconciliation_ready ON appointment_reminder_reconciliation(generation,business_id,branch_id)
  WHERE done=0;
CREATE TRIGGER appointment_reminder_policy_added AFTER INSERT ON appointment_reminder_policy
BEGIN
  INSERT INTO appointment_reminder_reconciliation(business_id,branch_id) VALUES(NEW.business_id,NEW.branch_id);
END;
CREATE TRIGGER appointment_reminder_policy_changed AFTER UPDATE OF day_before,two_hours_before ON appointment_reminder_policy
WHEN OLD.day_before<>NEW.day_before OR OLD.two_hours_before<>NEW.two_hours_before
BEGIN
  UPDATE appointment_reminder_reconciliation SET generation=generation+1,starts_after=0,id_after='',done=0
    WHERE business_id=NEW.business_id AND branch_id=NEW.branch_id;
END;

CREATE VIEW appointment_configured_reminders AS
SELECT a.business_id,a.branch_id,a.id,a.version,a.starts_at,
  'reminder:'||offset.hours||':'||a.version AS origin,a.starts_at-offset.hours*3600000 AS due
FROM appointments a JOIN appointment_reminder_policy p ON p.business_id=a.business_id AND p.branch_id=a.branch_id
JOIN communication_preferences c ON c.business_id=a.business_id AND c.kind='appointment' AND c.visit_id=a.id AND c.enabled=1
CROSS JOIN (SELECT 24 AS hours UNION ALL SELECT 2) AS offset
WHERE a.status='confirmed' AND ((offset.hours=24 AND p.day_before=1) OR (offset.hours=2 AND p.two_hours_before=1))
  AND a.starts_at-offset.hours*3600000>unixepoch('subsec')*1000;

CREATE TRIGGER appointment_reminder_consent_restored AFTER UPDATE OF enabled ON communication_preferences
WHEN NEW.kind='appointment' AND OLD.enabled=0 AND NEW.enabled=1
BEGIN
  INSERT INTO communication_outbox(business_id,kind,visit_id,origin,event,appointment_version,due_at,created_at)
  SELECT business_id,'appointment',id,origin,'appointment_reminder',version,due,CAST(unixepoch('subsec')*1000 AS INTEGER)
  FROM appointment_configured_reminders WHERE business_id=NEW.business_id AND id=NEW.visit_id
    AND NOT EXISTS(SELECT 1 FROM restore_quarantine)
  ON CONFLICT(business_id,kind,visit_id,origin,event) DO UPDATE SET state='pending'
    WHERE communication_outbox.state IN ('suppressed','stale') AND communication_outbox.recorded_at IS NULL;
END;

UPDATE foundation_config SET value='50',version=50 WHERE key='schema_version';
