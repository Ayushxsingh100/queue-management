CREATE TABLE appointments (
  business_id TEXT NOT NULL,
  id TEXT NOT NULL,
  branch_id TEXT NOT NULL,
  service_id TEXT NOT NULL,
  staff_id TEXT NOT NULL,
  starts_at INTEGER NOT NULL CHECK(starts_at >= 0),
  ends_at INTEGER NOT NULL CHECK(ends_at > starts_at),
  occupied_from INTEGER NOT NULL CHECK(occupied_from <= starts_at),
  occupied_to INTEGER NOT NULL CHECK(occupied_to >= ends_at),
  local_day TEXT NOT NULL CHECK(length(local_day) = 10 AND date(local_day) IS local_day),
  status TEXT NOT NULL CHECK(status IN ('pending','confirmed','checked-in','waiting','serving','completed','cancelled','no-show')),
  customer_name TEXT NOT NULL CHECK(length(trim(customer_name)) BETWEEN 1 AND 120),
  contact TEXT NOT NULL CHECK(length(contact) <= 200),
  notes TEXT NOT NULL CHECK(length(notes) <= 1000),
  answers_json TEXT NOT NULL CHECK(length(answers_json) <= 4000 AND json_valid(answers_json)),
  guest_digest TEXT NOT NULL CHECK(length(guest_digest) = 43),
  created_at INTEGER NOT NULL CHECK(created_at >= 0),
  version INTEGER NOT NULL DEFAULT 1 CHECK(version > 0),
  PRIMARY KEY (business_id,id),
  FOREIGN KEY (business_id,branch_id) REFERENCES operation_branches(business_id,id),
  FOREIGN KEY (business_id,service_id) REFERENCES operation_services(business_id,id),
  FOREIGN KEY (business_id,staff_id) REFERENCES operation_staff(business_id,id)
) STRICT;

CREATE INDEX appointments_by_branch_start ON appointments(business_id,branch_id,starts_at,id);
CREATE UNIQUE INDEX appointments_guest_lookup ON appointments(id);
CREATE INDEX appointments_exclusive_staff ON appointments(business_id,staff_id,occupied_to,occupied_from)
  WHERE status IN ('pending','confirmed','checked-in','waiting','serving');
CREATE INDEX appointments_service_day ON appointments(business_id,branch_id,service_id,local_day)
  WHERE status <> 'cancelled';

CREATE TABLE booking_receipts (
  business_id TEXT NOT NULL,
  request_key TEXT NOT NULL,
  fingerprint TEXT NOT NULL,
  appointment_id TEXT NOT NULL,
  PRIMARY KEY(business_id,request_key),
  FOREIGN KEY (business_id,appointment_id) REFERENCES appointments(business_id,id)
) STRICT;

CREATE TABLE appointment_events (
  business_id TEXT NOT NULL,
  appointment_id TEXT NOT NULL,
  version INTEGER NOT NULL CHECK(version > 0),
  status TEXT NOT NULL CHECK(status IN ('pending','confirmed','checked-in','waiting','serving','completed','cancelled','no-show')),
  actor_id TEXT,
  at INTEGER NOT NULL CHECK(at >= 0),
  PRIMARY KEY(business_id,appointment_id,version),
  FOREIGN KEY (business_id,appointment_id) REFERENCES appointments(business_id,id),
  FOREIGN KEY (business_id,actor_id) REFERENCES memberships(business_id,user_id)
) STRICT;

-- Availability associations are checked at allocation time rather than kept as foreign keys:
-- removing an assignment must remain possible while retaining historical appointments.
CREATE VIEW appointment_eligibility AS
SELECT service.business_id, branch.id AS branch_id, service.id AS service_id, staff.id AS staff_id,
  service.duration_minutes, service.before_minutes, service.after_minutes, service.daily_limit
FROM operation_services AS service
JOIN businesses AS business ON business.id = service.business_id AND business.status = 'active'
JOIN operation_service_branches AS offered ON offered.business_id = service.business_id AND offered.service_id = service.id
JOIN operation_branches AS branch ON branch.business_id = offered.business_id AND branch.id = offered.branch_id
JOIN operation_service_staff AS qualified ON qualified.business_id = service.business_id AND qualified.service_id = service.id
JOIN operation_staff AS staff ON staff.business_id = qualified.business_id AND staff.id = qualified.staff_id
JOIN operation_staff_branches AS assigned ON assigned.business_id = staff.business_id
  AND assigned.staff_id = staff.id AND assigned.branch_id = branch.id
LEFT JOIN operation_categories AS category ON category.business_id = service.business_id AND category.id = service.category_id
WHERE service.active = 1 AND service.mode <> 'walk-in' AND branch.active = 1 AND staff.active = 1
  AND coalesce(category.active,1) = 1
  AND (staff.user_id IS NULL OR EXISTS (
    SELECT 1 FROM memberships AS member JOIN users AS account ON account.id = member.user_id
    WHERE member.business_id = staff.business_id AND member.user_id = staff.user_id
      AND member.status = 'active' AND account.status = 'active'
  ));

CREATE TRIGGER appointments_before_insert
BEFORE INSERT ON appointments
BEGIN
  SELECT RAISE(ABORT,'appointment_transition_invalid')
    WHERE NEW.status NOT IN ('pending','confirmed') OR NEW.version <> 1;

  SELECT RAISE(ABORT,'appointment_unavailable') WHERE NOT EXISTS (
    SELECT 1 FROM appointment_eligibility AS e
    WHERE e.business_id = NEW.business_id AND e.branch_id = NEW.branch_id
      AND e.service_id = NEW.service_id AND e.staff_id = NEW.staff_id
      AND NEW.ends_at - NEW.starts_at = e.duration_minutes * 60000
      AND NEW.starts_at - NEW.occupied_from = e.before_minutes * 60000
      AND NEW.occupied_to - NEW.ends_at = e.after_minutes * 60000
  );

  SELECT RAISE(ABORT,'appointment_overlap') WHERE EXISTS (
    SELECT 1 FROM appointments AS a
    WHERE a.business_id = NEW.business_id AND a.staff_id = NEW.staff_id
      AND a.status IN ('pending','confirmed','checked-in','waiting','serving')
      AND a.occupied_from < NEW.occupied_to AND NEW.occupied_from < a.occupied_to
  );

  SELECT RAISE(ABORT,'appointment_daily_limit') WHERE (
    SELECT count(*) FROM appointments AS a
    WHERE a.business_id = NEW.business_id AND a.branch_id = NEW.branch_id AND a.service_id = NEW.service_id
      AND a.local_day = NEW.local_day AND a.status <> 'cancelled'
  ) >= (
    SELECT daily_limit FROM operation_services WHERE business_id = NEW.business_id AND id = NEW.service_id
  );
END;

CREATE TRIGGER appointments_before_update
BEFORE UPDATE ON appointments
BEGIN
  SELECT RAISE(ABORT,'appointment_identity_immutable') WHERE NEW.business_id <> OLD.business_id
    OR NEW.id <> OLD.id OR NEW.guest_digest <> OLD.guest_digest OR NEW.created_at <> OLD.created_at;

  SELECT RAISE(ABORT,'appointment_transition_invalid') WHERE NEW.version <> OLD.version + 1
    OR (OLD.status IN ('completed','cancelled','no-show'))
    OR (NEW.status <> OLD.status AND NOT (
      (OLD.status = 'pending' AND NEW.status IN ('confirmed','cancelled','no-show')) OR
      (OLD.status = 'confirmed' AND NEW.status IN ('checked-in','cancelled','no-show')) OR
      (OLD.status = 'checked-in' AND NEW.status IN ('waiting','cancelled','no-show')) OR
      (OLD.status = 'waiting' AND NEW.status IN ('serving','cancelled','no-show')) OR
      (OLD.status = 'serving' AND NEW.status = 'completed')
    ));

  SELECT RAISE(ABORT,'appointment_transition_invalid') WHERE
    (NEW.branch_id <> OLD.branch_id OR NEW.service_id <> OLD.service_id OR NEW.staff_id <> OLD.staff_id
      OR NEW.starts_at <> OLD.starts_at OR NEW.ends_at <> OLD.ends_at OR NEW.occupied_from <> OLD.occupied_from
      OR NEW.occupied_to <> OLD.occupied_to OR NEW.local_day <> OLD.local_day)
    AND (OLD.status NOT IN ('pending','confirmed') OR NEW.status NOT IN ('pending','confirmed'));

  SELECT RAISE(ABORT,'appointment_unavailable') WHERE
    (NEW.branch_id <> OLD.branch_id OR NEW.service_id <> OLD.service_id OR NEW.staff_id <> OLD.staff_id
      OR NEW.starts_at <> OLD.starts_at OR NEW.ends_at <> OLD.ends_at OR NEW.occupied_from <> OLD.occupied_from
      OR NEW.occupied_to <> OLD.occupied_to OR NEW.local_day <> OLD.local_day)
    AND NOT EXISTS (
      SELECT 1 FROM appointment_eligibility AS e
      WHERE e.business_id = NEW.business_id AND e.branch_id = NEW.branch_id
        AND e.service_id = NEW.service_id AND e.staff_id = NEW.staff_id
        AND NEW.ends_at - NEW.starts_at = e.duration_minutes * 60000
        AND NEW.starts_at - NEW.occupied_from = e.before_minutes * 60000
        AND NEW.occupied_to - NEW.ends_at = e.after_minutes * 60000
    );

  SELECT RAISE(ABORT,'appointment_overlap') WHERE NEW.status IN ('pending','confirmed','checked-in','waiting','serving')
    AND EXISTS (
      SELECT 1 FROM appointments AS a
      WHERE a.business_id = NEW.business_id AND a.staff_id = NEW.staff_id AND a.id <> OLD.id
        AND a.status IN ('pending','confirmed','checked-in','waiting','serving')
        AND a.occupied_from < NEW.occupied_to AND NEW.occupied_from < a.occupied_to
    );

  SELECT RAISE(ABORT,'appointment_daily_limit') WHERE NEW.status <> 'cancelled'
    AND (NEW.branch_id <> OLD.branch_id OR NEW.service_id <> OLD.service_id OR NEW.local_day <> OLD.local_day)
    AND (
      SELECT count(*) FROM appointments AS a
      WHERE a.business_id = NEW.business_id AND a.branch_id = NEW.branch_id AND a.service_id = NEW.service_id
        AND a.local_day = NEW.local_day AND a.status <> 'cancelled' AND a.id <> OLD.id
    ) >= (
      SELECT daily_limit FROM operation_services WHERE business_id = NEW.business_id AND id = NEW.service_id
    );
END;

CREATE TRIGGER appointments_keep_history
BEFORE DELETE ON appointments
BEGIN
  SELECT RAISE(ABORT,'appointment_history_immutable');
END;

-- The booking adapter reads this monotonic revision before planning a slot and compares
-- it again inside the mutation batch. Existing businesses start at revision zero.
CREATE TABLE business_schedule_revision (
  business_id TEXT PRIMARY KEY NOT NULL REFERENCES businesses(id),
  version INTEGER NOT NULL CHECK(version > 0)
) STRICT;

CREATE INDEX operation_staff_identity_tenants ON operation_staff(user_id,business_id)
  WHERE user_id IS NOT NULL;

CREATE TRIGGER schedule_operation_branches_insert AFTER INSERT ON operation_branches
BEGIN
  INSERT INTO business_schedule_revision(business_id,version) VALUES(NEW.business_id,1)
  ON CONFLICT(business_id) DO UPDATE SET version = version + 1;
END;

CREATE TRIGGER schedule_operation_branches_update AFTER UPDATE ON operation_branches
BEGIN
  INSERT INTO business_schedule_revision(business_id,version) VALUES(NEW.business_id,1)
  ON CONFLICT(business_id) DO UPDATE SET version = version + 1;
  INSERT INTO business_schedule_revision(business_id,version)
    SELECT OLD.business_id,1 WHERE OLD.business_id <> NEW.business_id
  ON CONFLICT(business_id) DO UPDATE SET version = version + 1;
END;

CREATE TRIGGER schedule_operation_staff_insert AFTER INSERT ON operation_staff
BEGIN
  INSERT INTO business_schedule_revision(business_id,version) VALUES(NEW.business_id,1)
  ON CONFLICT(business_id) DO UPDATE SET version = version + 1;
END;

CREATE TRIGGER schedule_operation_staff_update AFTER UPDATE ON operation_staff
BEGIN
  INSERT INTO business_schedule_revision(business_id,version) VALUES(NEW.business_id,1)
  ON CONFLICT(business_id) DO UPDATE SET version = version + 1;
  INSERT INTO business_schedule_revision(business_id,version)
    SELECT OLD.business_id,1 WHERE OLD.business_id <> NEW.business_id
  ON CONFLICT(business_id) DO UPDATE SET version = version + 1;
END;

CREATE TRIGGER schedule_operation_services_insert AFTER INSERT ON operation_services
BEGIN
  INSERT INTO business_schedule_revision(business_id,version) VALUES(NEW.business_id,1)
  ON CONFLICT(business_id) DO UPDATE SET version = version + 1;
END;

CREATE TRIGGER schedule_operation_services_update AFTER UPDATE ON operation_services
BEGIN
  INSERT INTO business_schedule_revision(business_id,version) VALUES(NEW.business_id,1)
  ON CONFLICT(business_id) DO UPDATE SET version = version + 1;
  INSERT INTO business_schedule_revision(business_id,version)
    SELECT OLD.business_id,1 WHERE OLD.business_id <> NEW.business_id
  ON CONFLICT(business_id) DO UPDATE SET version = version + 1;
END;

CREATE TRIGGER schedule_operation_categories_insert AFTER INSERT ON operation_categories
BEGIN
  INSERT INTO business_schedule_revision(business_id,version) VALUES(NEW.business_id,1)
  ON CONFLICT(business_id) DO UPDATE SET version = version + 1;
END;

CREATE TRIGGER schedule_operation_categories_update AFTER UPDATE ON operation_categories
BEGIN
  INSERT INTO business_schedule_revision(business_id,version) VALUES(NEW.business_id,1)
  ON CONFLICT(business_id) DO UPDATE SET version = version + 1;
  INSERT INTO business_schedule_revision(business_id,version)
    SELECT OLD.business_id,1 WHERE OLD.business_id <> NEW.business_id
  ON CONFLICT(business_id) DO UPDATE SET version = version + 1;
END;

CREATE TRIGGER schedule_operation_service_branches_insert AFTER INSERT ON operation_service_branches
BEGIN
  INSERT INTO business_schedule_revision(business_id,version) VALUES(NEW.business_id,1)
  ON CONFLICT(business_id) DO UPDATE SET version = version + 1;
END;

CREATE TRIGGER schedule_operation_service_branches_delete AFTER DELETE ON operation_service_branches
BEGIN
  INSERT INTO business_schedule_revision(business_id,version) VALUES(OLD.business_id,1)
  ON CONFLICT(business_id) DO UPDATE SET version = version + 1;
END;

CREATE TRIGGER schedule_operation_service_branches_update AFTER UPDATE ON operation_service_branches
BEGIN
  INSERT INTO business_schedule_revision(business_id,version) VALUES(NEW.business_id,1)
  ON CONFLICT(business_id) DO UPDATE SET version = version + 1;
  INSERT INTO business_schedule_revision(business_id,version)
    SELECT OLD.business_id,1 WHERE OLD.business_id <> NEW.business_id
  ON CONFLICT(business_id) DO UPDATE SET version = version + 1;
END;

CREATE TRIGGER schedule_operation_service_staff_insert AFTER INSERT ON operation_service_staff
BEGIN
  INSERT INTO business_schedule_revision(business_id,version) VALUES(NEW.business_id,1)
  ON CONFLICT(business_id) DO UPDATE SET version = version + 1;
END;

CREATE TRIGGER schedule_operation_service_staff_delete AFTER DELETE ON operation_service_staff
BEGIN
  INSERT INTO business_schedule_revision(business_id,version) VALUES(OLD.business_id,1)
  ON CONFLICT(business_id) DO UPDATE SET version = version + 1;
END;

CREATE TRIGGER schedule_operation_service_staff_update AFTER UPDATE ON operation_service_staff
BEGIN
  INSERT INTO business_schedule_revision(business_id,version) VALUES(NEW.business_id,1)
  ON CONFLICT(business_id) DO UPDATE SET version = version + 1;
  INSERT INTO business_schedule_revision(business_id,version)
    SELECT OLD.business_id,1 WHERE OLD.business_id <> NEW.business_id
  ON CONFLICT(business_id) DO UPDATE SET version = version + 1;
END;

CREATE TRIGGER schedule_operation_staff_branches_insert AFTER INSERT ON operation_staff_branches
BEGIN
  INSERT INTO business_schedule_revision(business_id,version) VALUES(NEW.business_id,1)
  ON CONFLICT(business_id) DO UPDATE SET version = version + 1;
END;

CREATE TRIGGER schedule_operation_staff_branches_delete AFTER DELETE ON operation_staff_branches
BEGIN
  INSERT INTO business_schedule_revision(business_id,version) VALUES(OLD.business_id,1)
  ON CONFLICT(business_id) DO UPDATE SET version = version + 1;
END;

CREATE TRIGGER schedule_operation_staff_branches_update AFTER UPDATE ON operation_staff_branches
BEGIN
  INSERT INTO business_schedule_revision(business_id,version) VALUES(NEW.business_id,1)
  ON CONFLICT(business_id) DO UPDATE SET version = version + 1;
  INSERT INTO business_schedule_revision(business_id,version)
    SELECT OLD.business_id,1 WHERE OLD.business_id <> NEW.business_id
  ON CONFLICT(business_id) DO UPDATE SET version = version + 1;
END;

CREATE TRIGGER schedule_operation_calendars_insert AFTER INSERT ON operation_calendars
BEGIN
  INSERT INTO business_schedule_revision(business_id,version) VALUES(NEW.business_id,1)
  ON CONFLICT(business_id) DO UPDATE SET version = version + 1;
END;

CREATE TRIGGER schedule_operation_calendars_update AFTER UPDATE ON operation_calendars
BEGIN
  INSERT INTO business_schedule_revision(business_id,version) VALUES(NEW.business_id,1)
  ON CONFLICT(business_id) DO UPDATE SET version = version + 1;
  INSERT INTO business_schedule_revision(business_id,version)
    SELECT OLD.business_id,1 WHERE OLD.business_id <> NEW.business_id
  ON CONFLICT(business_id) DO UPDATE SET version = version + 1;
END;

CREATE TRIGGER schedule_operation_calendars_delete AFTER DELETE ON operation_calendars
BEGIN
  INSERT INTO business_schedule_revision(business_id,version) VALUES(OLD.business_id,1)
  ON CONFLICT(business_id) DO UPDATE SET version = version + 1;
END;

CREATE TRIGGER schedule_business_changes AFTER UPDATE OF status ON businesses
WHEN OLD.status <> NEW.status
BEGIN
  INSERT INTO business_schedule_revision(business_id,version) VALUES(NEW.id,1)
  ON CONFLICT(business_id) DO UPDATE SET version = version + 1;
END;

CREATE TRIGGER schedule_profile_changes AFTER UPDATE OF profile_json,published ON business_profiles
WHEN json_extract(OLD.profile_json,'$.timezone') IS NOT json_extract(NEW.profile_json,'$.timezone')
  OR OLD.published <> NEW.published
BEGIN
  INSERT INTO business_schedule_revision(business_id,version) VALUES(NEW.business_id,1)
  ON CONFLICT(business_id) DO UPDATE SET version = version + 1;
END;

CREATE TRIGGER schedule_staff_membership_changes AFTER UPDATE OF status ON memberships
WHEN OLD.status <> NEW.status AND EXISTS (
  SELECT 1 FROM operation_staff WHERE business_id = NEW.business_id AND user_id = NEW.user_id
)
BEGIN
  INSERT INTO business_schedule_revision(business_id,version) VALUES(NEW.business_id,1)
  ON CONFLICT(business_id) DO UPDATE SET version = version + 1;
END;

CREATE TRIGGER schedule_staff_account_changes AFTER UPDATE OF status ON users
WHEN OLD.status <> NEW.status
BEGIN
  INSERT INTO business_schedule_revision(business_id,version)
    SELECT business_id,1 FROM operation_staff WHERE user_id = NEW.id
  ON CONFLICT(business_id) DO UPDATE SET version = version + 1;
END;

UPDATE foundation_config SET value='6',version=6 WHERE key='schema_version';
