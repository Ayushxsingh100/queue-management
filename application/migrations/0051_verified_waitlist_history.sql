-- A missing generation is unknown history. Keep the original attempts,
-- receipts and accepted bookings. Close any unverified outstanding receipt.
UPDATE booking_waitlist_offer_receipts AS h SET state='revoked'
WHERE state='offered' AND NOT EXISTS (
  SELECT 1 FROM booking_vacancy_generations v
  WHERE v.business_id=h.business_id AND v.appointment_id=h.cancelled_id
    AND v.generation=h.generation AND v.state='available'
);

CREATE TABLE booking_vacancy_reconciliations (
  id TEXT PRIMARY KEY NOT NULL,
  business_id TEXT NOT NULL,
  appointment_id TEXT NOT NULL,
  generation INTEGER NOT NULL,
  actor_id TEXT NOT NULL,
  reason TEXT NOT NULL,
  reconciled_at INTEGER NOT NULL,
  UNIQUE(business_id,appointment_id,generation),
  FOREIGN KEY(business_id,appointment_id) REFERENCES appointments(business_id,id)
) STRICT;

-- A current cancellation records its generation even when the branch has
-- automatic matching disabled. Opt-in controls the consumer, never history.
DROP TRIGGER appointment_workflow_event;
CREATE TRIGGER appointment_workflow_event AFTER INSERT ON appointment_events
BEGIN
  INSERT INTO appointment_workflow_events
    SELECT lower(hex(randomblob(16))),NEW.business_id,NEW.appointment_id,NEW.version,1,
      coalesce((SELECT restore_epoch FROM restore_quarantine WHERE id=1),'initial'),NEW.status,NEW.at;

  INSERT INTO booking_vacancy_generations
    SELECT a.business_id,a.id,NEW.version,a.branch_id,a.staff_id,a.starts_at,a.occupied_from,a.occupied_to,
      e.event_id,CASE WHEN EXISTS(
        SELECT 1 FROM appointments rival WHERE rival.business_id=a.business_id AND rival.staff_id=a.staff_id
          AND rival.id<>a.id AND rival.status IN ('pending','confirmed','checked-in','waiting','serving')
          AND rival.occupied_from<a.occupied_to AND rival.occupied_to>a.occupied_from
      ) OR EXISTS (
        SELECT 1 FROM scheduling_requirements r JOIN scheduling_claims c
          ON c.business_id=r.business_id AND c.resource_id=r.resource_id
        WHERE r.business_id=a.business_id AND r.branch_id=a.branch_id AND r.service_id=a.service_id
          AND c.occupied_from<a.occupied_to AND c.occupied_to>a.occupied_from
      ) THEN 'revoked' ELSE 'available' END
    FROM appointments a JOIN appointment_workflow_events e ON e.business_id=a.business_id AND e.appointment_id=a.id
      AND e.revision=NEW.version
    WHERE a.business_id=NEW.business_id AND a.id=NEW.appointment_id AND NEW.status='cancelled'
      AND a.status='cancelled' AND a.version=NEW.version AND a.starts_at>NEW.at
      AND NOT EXISTS(SELECT 1 FROM restore_quarantine);

  UPDATE booking_vacancy_generations SET state='revoked'
    WHERE NEW.status IN ('pending','confirmed') AND business_id=NEW.business_id AND appointment_id<>NEW.appointment_id
      AND state='available' AND starts_at>NEW.at AND EXISTS(
        SELECT 1 FROM appointments a WHERE a.business_id=NEW.business_id AND a.id=NEW.appointment_id
          AND a.staff_id=booking_vacancy_generations.staff_id AND a.occupied_from<booking_vacancy_generations.occupied_to
          AND a.occupied_to>booking_vacancy_generations.occupied_from);
END;

-- Lifecycle evidence and native availability use separate tables. Upgraded
-- offers have only their observed state, without reconstructed past delivery.
CREATE TABLE communication_waitlist_events (
  business_id TEXT NOT NULL,
  cancelled_id TEXT NOT NULL,
  generation INTEGER NOT NULL,
  attempt_id TEXT NOT NULL,
  waitlist_id TEXT NOT NULL,
  event TEXT NOT NULL CHECK(event IN ('created','available','expired','withdrawn','revoked','accepted','forwarded')),
  at INTEGER NOT NULL,
  source TEXT NOT NULL CHECK(source IN ('live','upgrade')),
  PRIMARY KEY(business_id,cancelled_id,generation,attempt_id,event),
  FOREIGN KEY(business_id,cancelled_id,generation,attempt_id)
    REFERENCES booking_waitlist_offer_receipts(business_id,cancelled_id,generation,attempt_id)
) STRICT;
CREATE INDEX communication_waitlist_recipient ON communication_waitlist_events(business_id,waitlist_id,at DESC);
CREATE INDEX communication_waitlist_desk ON communication_waitlist_events(business_id,at DESC);

CREATE TABLE communication_waitlist_native (
  business_id TEXT NOT NULL,
  attempt_id TEXT NOT NULL,
  published_at INTEGER NOT NULL,
  closed_at INTEGER,
  PRIMARY KEY(business_id,attempt_id)
) STRICT;

INSERT INTO communication_waitlist_events
SELECT business_id,cancelled_id,generation,attempt_id,waitlist_id,
  CASE state WHEN 'offered' THEN 'available' ELSE state END,CAST(unixepoch('subsec')*1000 AS INTEGER),'upgrade'
FROM booking_waitlist_offer_receipts;
INSERT INTO communication_waitlist_native
SELECT business_id,attempt_id,CAST(unixepoch('subsec')*1000 AS INTEGER),NULL
FROM booking_waitlist_offer_receipts WHERE state='offered';

CREATE TRIGGER communication_waitlist_created AFTER INSERT ON booking_waitlist_offer_receipts
BEGIN
  INSERT INTO communication_waitlist_events VALUES(NEW.business_id,NEW.cancelled_id,NEW.generation,NEW.attempt_id,
    NEW.waitlist_id,'created',CAST(unixepoch('subsec')*1000 AS INTEGER),'live');
  INSERT INTO communication_waitlist_events SELECT NEW.business_id,NEW.cancelled_id,NEW.generation,NEW.attempt_id,
    NEW.waitlist_id,'forwarded',CAST(unixepoch('subsec')*1000 AS INTEGER),'live'
    WHERE NEW.state='offered' AND EXISTS(SELECT 1 FROM booking_waitlist_offer_receipts h
      WHERE h.business_id=NEW.business_id AND h.cancelled_id=NEW.cancelled_id AND h.attempt_id<>NEW.attempt_id);
  INSERT INTO communication_waitlist_events VALUES(NEW.business_id,NEW.cancelled_id,NEW.generation,NEW.attempt_id,
    NEW.waitlist_id,CASE NEW.state WHEN 'offered' THEN 'available' ELSE NEW.state END,
    CAST(unixepoch('subsec')*1000 AS INTEGER),'live');
  INSERT INTO communication_waitlist_native SELECT NEW.business_id,NEW.attempt_id,CAST(unixepoch('subsec')*1000 AS INTEGER),NULL
    WHERE NEW.state='offered';
END;

CREATE TRIGGER communication_waitlist_closed AFTER UPDATE OF state ON booking_waitlist_offer_receipts
WHEN OLD.state='offered' AND NEW.state<>'offered'
BEGIN
  INSERT INTO communication_waitlist_events SELECT NEW.business_id,NEW.cancelled_id,NEW.generation,NEW.attempt_id,
    NEW.waitlist_id,CASE WHEN NEW.state='revoked' AND EXISTS(SELECT 1 FROM booking_waitlist_withdrawals w
      WHERE w.business_id=NEW.business_id AND w.waitlist_id=NEW.waitlist_id) THEN 'withdrawn' ELSE NEW.state END,
    CAST(unixepoch('subsec')*1000 AS INTEGER),'live';
  UPDATE communication_waitlist_native SET closed_at=CAST(unixepoch('subsec')*1000 AS INTEGER)
    WHERE business_id=NEW.business_id AND attempt_id=NEW.attempt_id AND closed_at IS NULL;
END;

UPDATE foundation_config SET value='51',version=51 WHERE key='schema_version';
