CREATE TRIGGER appointment_reject_overlap
BEFORE INSERT ON appointments
WHEN EXISTS (
  SELECT 1 FROM appointments
  WHERE tenant_id = NEW.tenant_id
    AND branch_id = NEW.branch_id
    AND staff_id = NEW.staff_id
    AND starts_at < NEW.ends_at
    AND ends_at > NEW.starts_at
)
BEGIN
  SELECT RAISE(ABORT, 'appointment_overlap');
END;

--> statement-breakpoint

CREATE TRIGGER queue_advance_counter
AFTER INSERT ON queue_entries
BEGIN
  UPDATE lanes
  SET version = NEW.token
  WHERE tenant_id = NEW.tenant_id AND branch_id = NEW.branch_id AND id = NEW.lane_id
    AND version = NEW.token - 1;
  SELECT RAISE(ABORT, 'invalid_queue_sequence') WHERE changes() <> 1;
END;
