-- A dispatch reserves the employee until the planned service window ends.
-- A serving entry remains exclusive until explicitly completed.
ALTER TABLE queue_entries ADD COLUMN reserved_until INTEGER CHECK(reserved_until >= joined_at);

CREATE INDEX queue_active_claims ON queue_entries(business_id,staff_id,reserved_until)
  WHERE status IN ('called','serving');

CREATE TRIGGER queue_service_revalidate
BEFORE UPDATE OF status ON queue_entries
WHEN NEW.status='serving' AND OLD.status='called'
BEGIN
  SELECT RAISE(ABORT,'queue_staff_unavailable') WHERE NOT EXISTS (
    SELECT 1 FROM queue_active_staff_branch s
    JOIN operation_service_staff q ON q.business_id=s.business_id AND q.staff_id=s.staff_id
    JOIN queue_active_service_branch v ON v.business_id=s.business_id AND v.branch_id=s.branch_id AND v.service_id=q.service_id
    JOIN queue_lanes l ON l.business_id=s.business_id AND l.branch_id=s.branch_id AND l.id=NEW.lane_id
    WHERE s.business_id=NEW.business_id AND s.branch_id=NEW.branch_id AND s.staff_id=NEW.staff_id
      AND q.service_id=NEW.service_id AND l.status='open'
      AND (l.staff_id IS NULL OR l.staff_id=NEW.staff_id)
  );
  SELECT RAISE(ABORT,'queue_appointment_unavailable') WHERE NEW.reserved_until IS NOT NULL AND EXISTS (
    SELECT 1 FROM appointments a
    WHERE a.business_id=NEW.business_id AND a.staff_id=NEW.staff_id AND a.id IS NOT NEW.appointment_id
      AND a.status IN ('pending','confirmed','checked-in','waiting','serving')
      AND a.occupied_from<NEW.reserved_until AND a.occupied_to>NEW.started_at
  );
END;

CREATE TRIGGER appointment_insert_queue_claim
BEFORE INSERT ON appointments
WHEN NEW.status IN ('pending','confirmed') AND EXISTS (
  SELECT 1 FROM queue_entries e WHERE e.business_id=NEW.business_id AND e.staff_id=NEW.staff_id
    AND e.status IN ('called','serving') AND e.reserved_until IS NOT NULL
    AND NEW.occupied_from<e.reserved_until AND NEW.occupied_to>CAST(unixepoch('subsec')*1000 AS INTEGER)
)
BEGIN
  SELECT RAISE(ABORT,'appointment_queue_claim');
END;

CREATE TRIGGER appointment_update_queue_claim
BEFORE UPDATE OF staff_id,occupied_from,occupied_to ON appointments
WHEN (NEW.staff_id<>OLD.staff_id OR NEW.occupied_from<>OLD.occupied_from OR NEW.occupied_to<>OLD.occupied_to)
  AND NEW.status IN ('pending','confirmed') AND EXISTS (
    SELECT 1 FROM queue_entries e WHERE e.business_id=NEW.business_id AND e.staff_id=NEW.staff_id AND e.appointment_id IS NOT NEW.id
      AND e.status IN ('called','serving') AND e.reserved_until IS NOT NULL
      AND NEW.occupied_from<e.reserved_until AND NEW.occupied_to>CAST(unixepoch('subsec')*1000 AS INTEGER)
  )
BEGIN
  SELECT RAISE(ABORT,'appointment_queue_claim');
END;

UPDATE foundation_config SET value='12',version=12 WHERE key='schema_version';
