CREATE TABLE appointment_workflow_events (
  event_id TEXT PRIMARY KEY NOT NULL,
  business_id TEXT NOT NULL,
  appointment_id TEXT NOT NULL,
  revision INTEGER NOT NULL CHECK(revision>0),
  event_schema_version INTEGER NOT NULL CHECK(event_schema_version=1),
  restore_epoch TEXT NOT NULL,
  kind TEXT NOT NULL,
  occurred_at INTEGER NOT NULL,
  UNIQUE(business_id,appointment_id,revision),
  FOREIGN KEY(business_id,appointment_id) REFERENCES appointments(business_id,id)
) STRICT;

CREATE TABLE booking_vacancy_generations (
  business_id TEXT NOT NULL,
  appointment_id TEXT NOT NULL,
  generation INTEGER NOT NULL,
  branch_id TEXT NOT NULL,
  staff_id TEXT NOT NULL,
  starts_at INTEGER NOT NULL,
  occupied_from INTEGER NOT NULL,
  occupied_to INTEGER NOT NULL,
  event_id TEXT NOT NULL UNIQUE REFERENCES appointment_workflow_events(event_id),
  state TEXT NOT NULL CHECK(state IN ('available','filled','revoked')),
  PRIMARY KEY(business_id,appointment_id,generation),
  FOREIGN KEY(business_id,appointment_id) REFERENCES appointments(business_id,id)
) STRICT;
CREATE INDEX booking_vacancy_open ON booking_vacancy_generations(business_id,staff_id,occupied_to,occupied_from)
  WHERE state='available';

CREATE TRIGGER appointment_workflow_event AFTER INSERT ON appointment_events
BEGIN
  INSERT INTO appointment_workflow_events
    SELECT lower(hex(randomblob(16))),NEW.business_id,NEW.appointment_id,NEW.version,1,
      coalesce((SELECT restore_epoch FROM restore_quarantine WHERE id=1),'initial'),NEW.status,NEW.at;

  INSERT INTO booking_vacancy_generations
    SELECT a.business_id,a.id,NEW.version,a.branch_id,a.staff_id,a.starts_at,a.occupied_from,a.occupied_to,
      e.event_id,'available'
    FROM appointments a JOIN appointment_workflow_events e ON e.business_id=a.business_id AND e.appointment_id=a.id
      AND e.revision=NEW.version
    JOIN appointment_job_policy p ON p.business_id=a.business_id AND p.branch_id=a.branch_id AND p.match_waitlist=1
    WHERE a.business_id=NEW.business_id AND a.id=NEW.appointment_id AND NEW.status='cancelled' AND a.starts_at>NEW.at
      AND NOT EXISTS(SELECT 1 FROM restore_quarantine);

  UPDATE booking_vacancy_generations SET state='revoked'
    WHERE NEW.status IN ('pending','confirmed') AND business_id=NEW.business_id AND appointment_id<>NEW.appointment_id
      AND state='available' AND starts_at>NEW.at AND EXISTS(
        SELECT 1 FROM appointments a WHERE a.business_id=NEW.business_id AND a.id=NEW.appointment_id
          AND a.staff_id=booking_vacancy_generations.staff_id AND a.occupied_from<booking_vacancy_generations.occupied_to
          AND a.occupied_to>booking_vacancy_generations.occupied_from);
END;

CREATE TRIGGER booking_vacancy_filled AFTER UPDATE OF accepted_id ON booking_waitlist_offers
WHEN OLD.accepted_id IS NULL AND NEW.accepted_id IS NOT NULL
BEGIN
  UPDATE booking_vacancy_generations SET state='filled'
    WHERE business_id=NEW.business_id AND appointment_id=NEW.cancelled_id AND state='available';
END;

CREATE TABLE appointment_reminder_policy (
  business_id TEXT NOT NULL,
  branch_id TEXT NOT NULL,
  day_before INTEGER NOT NULL CHECK(day_before IN (0,1)),
  two_hours_before INTEGER NOT NULL CHECK(two_hours_before IN (0,1)),
  PRIMARY KEY(business_id,branch_id),
  FOREIGN KEY(business_id,branch_id) REFERENCES operation_branches(business_id,id)
) STRICT;

-- An explicit branch policy replaces the legacy one-hour reminder for new
-- intents. Keep the legacy receipt for evidence and existing readers.
CREATE TRIGGER appointment_reminder_offsets AFTER INSERT ON communication_outbox
WHEN NEW.event='appointment_reminder' AND NEW.origin='appointment:'||NEW.appointment_version
BEGIN
  UPDATE communication_outbox SET state='suppressed'
    WHERE business_id=NEW.business_id AND kind=NEW.kind AND visit_id=NEW.visit_id
      AND origin=NEW.origin AND event=NEW.event AND state='pending'
      AND EXISTS(SELECT 1 FROM appointments a JOIN appointment_reminder_policy p
        ON p.business_id=a.business_id AND p.branch_id=a.branch_id
        WHERE a.business_id=NEW.business_id AND a.id=NEW.visit_id);

  INSERT INTO communication_outbox(business_id,kind,visit_id,origin,event,appointment_version,due_at,created_at,state)
    SELECT a.business_id,NEW.kind,a.id,'reminder:'||offset.hours||':'||NEW.appointment_version,NEW.event,
      NEW.appointment_version,max(0,a.starts_at-offset.hours*3600000),NEW.created_at,
      CASE WHEN a.starts_at-offset.hours*3600000 > max(NEW.created_at,CAST(unixepoch('subsec')*1000 AS INTEGER))
        THEN 'pending' ELSE 'stale' END
    FROM appointments a JOIN appointment_reminder_policy p
      ON p.business_id=a.business_id AND p.branch_id=a.branch_id
    CROSS JOIN (SELECT 24 AS hours UNION ALL SELECT 2) AS offset
    WHERE a.business_id=NEW.business_id AND a.id=NEW.visit_id
      AND ((offset.hours=24 AND p.day_before=1) OR (offset.hours=2 AND p.two_hours_before=1))
      AND NOT EXISTS(SELECT 1 FROM restore_quarantine)
    ON CONFLICT DO NOTHING;
END;

CREATE TABLE appointment_attendance (
  business_id TEXT NOT NULL,
  appointment_id TEXT NOT NULL,
  revision INTEGER NOT NULL CHECK(revision>0),
  response TEXT CHECK(response IN ('confirmed','declined')),
  requested_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL CHECK(expires_at>requested_at),
  responded_at INTEGER,
  PRIMARY KEY(business_id,appointment_id,revision),
  FOREIGN KEY(business_id,appointment_id) REFERENCES appointments(business_id,id),
  CHECK((response IS NULL)=(responded_at IS NULL))
) STRICT;

CREATE TRIGGER appointment_attendance_audit AFTER UPDATE OF response ON appointment_attendance
WHEN OLD.response IS NULL AND NEW.response IS NOT NULL
BEGIN
  INSERT INTO security_events(id,business_id,event,happened_at)
    VALUES(lower(hex(randomblob(16))),NEW.business_id,'appointment.attendance.'||NEW.response,NEW.responded_at);
END;

CREATE TABLE booking_waitlist_preferences (
  business_id TEXT NOT NULL,
  waitlist_id TEXT NOT NULL,
  staff_id TEXT,
  local_day TEXT CHECK(local_day IS NULL OR (length(local_day)=10 AND date(local_day) IS local_day)),
  preferred_from INTEGER,
  preferred_until INTEGER,
  PRIMARY KEY(business_id,waitlist_id),
  FOREIGN KEY(business_id,waitlist_id) REFERENCES booking_waitlist(business_id,id),
  FOREIGN KEY(business_id,staff_id) REFERENCES operation_staff(business_id,id),
  CHECK((preferred_from IS NULL AND preferred_until IS NULL) OR
    (preferred_from IS NOT NULL AND preferred_until IS NOT NULL AND preferred_from<preferred_until))
) STRICT;

CREATE TABLE appointment_action_intents (
  digest TEXT PRIMARY KEY NOT NULL CHECK(length(digest)=43),
  audience TEXT NOT NULL CHECK(length(audience)=43),
  business_id TEXT NOT NULL,
  appointment_id TEXT NOT NULL,
  operation TEXT NOT NULL CHECK(operation IN ('cancel','reschedule')),
  revision INTEGER NOT NULL CHECK(revision>0),
  fingerprint TEXT NOT NULL CHECK(length(fingerprint)=43),
  expires_at INTEGER NOT NULL,
  consumed_at INTEGER,
  result_revision INTEGER,
  CHECK((consumed_at IS NULL)=(result_revision IS NULL)),
  FOREIGN KEY(business_id,appointment_id) REFERENCES appointments(business_id,id)
) STRICT;
CREATE INDEX appointment_action_intents_by_visit ON appointment_action_intents(business_id,appointment_id,audience,expires_at);

UPDATE foundation_config SET value='49',version=49 WHERE key='schema_version';
