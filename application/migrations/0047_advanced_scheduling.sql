CREATE TABLE scheduling_branch_settings (
  business_id TEXT NOT NULL,
  branch_id TEXT NOT NULL,
  allocation TEXT NOT NULL CHECK(allocation IN ('selected','next','round-robin','workload')),
  suggest_public INTEGER NOT NULL DEFAULT 0 CHECK(suggest_public IN (0,1)),
  PRIMARY KEY(business_id,branch_id),
  FOREIGN KEY(business_id,branch_id) REFERENCES operation_branches(business_id,id)
) STRICT;

CREATE TABLE scheduling_resources (
  business_id TEXT NOT NULL REFERENCES businesses(id),
  id TEXT NOT NULL,
  label TEXT NOT NULL CHECK(length(trim(label)) BETWEEN 1 AND 80),
  kind TEXT NOT NULL CHECK(length(trim(kind)) BETWEEN 1 AND 40),
  active INTEGER NOT NULL DEFAULT 1 CHECK(active IN (0,1)),
  PRIMARY KEY(business_id,id)
) STRICT;

CREATE TABLE scheduling_resource_branches (
  business_id TEXT NOT NULL,
  resource_id TEXT NOT NULL,
  branch_id TEXT NOT NULL,
  PRIMARY KEY(business_id,resource_id,branch_id),
  FOREIGN KEY(business_id,resource_id) REFERENCES scheduling_resources(business_id,id),
  FOREIGN KEY(business_id,branch_id) REFERENCES operation_branches(business_id,id)
) STRICT;
CREATE INDEX scheduling_resources_by_branch ON scheduling_resource_branches(business_id,branch_id,resource_id);

CREATE TABLE scheduling_requirements (
  business_id TEXT NOT NULL,
  branch_id TEXT NOT NULL,
  service_id TEXT NOT NULL,
  resource_id TEXT NOT NULL,
  PRIMARY KEY(business_id,branch_id,service_id,resource_id),
  FOREIGN KEY(business_id,resource_id,branch_id) REFERENCES scheduling_resource_branches(business_id,resource_id,branch_id),
  FOREIGN KEY(business_id,service_id) REFERENCES operation_services(business_id,id)
) STRICT;

CREATE TABLE scheduling_claims (
  business_id TEXT NOT NULL,
  appointment_id TEXT NOT NULL,
  resource_id TEXT NOT NULL,
  occupied_from INTEGER NOT NULL,
  occupied_to INTEGER NOT NULL CHECK(occupied_from < occupied_to),
  PRIMARY KEY(business_id,appointment_id,resource_id),
  FOREIGN KEY(business_id,appointment_id) REFERENCES appointments(business_id,id),
  FOREIGN KEY(business_id,resource_id) REFERENCES scheduling_resources(business_id,id)
) STRICT;
CREATE INDEX scheduling_exclusive_resource ON scheduling_claims(business_id,resource_id,occupied_to,occupied_from);
CREATE INDEX scheduling_service_reconcile ON appointments(business_id,branch_id,service_id,occupied_to)
  WHERE status IN ('pending','confirmed','checked-in','waiting','serving');

CREATE TRIGGER scheduling_claim_insert BEFORE INSERT ON scheduling_claims
BEGIN
  SELECT RAISE(ABORT,'appointment_resource_unavailable') WHERE NOT EXISTS (
    SELECT 1 FROM scheduling_resources r
    JOIN scheduling_resource_branches b ON b.business_id=r.business_id AND b.resource_id=r.id
    JOIN appointments a ON a.business_id=b.business_id AND a.branch_id=b.branch_id
    WHERE r.business_id=NEW.business_id AND r.id=NEW.resource_id AND r.active=1
      AND a.id=NEW.appointment_id AND a.occupied_from=NEW.occupied_from AND a.occupied_to=NEW.occupied_to
  );
  SELECT RAISE(ABORT,'appointment_resource_overlap') WHERE EXISTS (
    SELECT 1 FROM scheduling_claims c WHERE c.business_id=NEW.business_id AND c.resource_id=NEW.resource_id
      AND c.occupied_to>NEW.occupied_from AND c.occupied_from<NEW.occupied_to
  );
END;

CREATE TRIGGER scheduling_resource_retirement BEFORE UPDATE OF active ON scheduling_resources
WHEN NEW.active=0
BEGIN
  SELECT RAISE(ABORT,'appointment_resource_in_use') WHERE EXISTS (
    SELECT 1 FROM scheduling_requirements r WHERE r.business_id=OLD.business_id AND r.resource_id=OLD.id
  ) OR EXISTS (
    SELECT 1 FROM scheduling_claims c WHERE c.business_id=OLD.business_id AND c.resource_id=OLD.id
      AND c.occupied_to>unixepoch('subsec')*1000
  );
END;

CREATE TRIGGER scheduling_requirement_insert AFTER INSERT ON scheduling_requirements
BEGIN
  SELECT RAISE(ABORT,'appointment_resource_configuration') WHERE NOT EXISTS (
    SELECT 1 FROM scheduling_branch_settings WHERE business_id=NEW.business_id AND branch_id=NEW.branch_id
  ) OR NOT EXISTS (
    SELECT 1 FROM operation_service_branches WHERE business_id=NEW.business_id AND branch_id=NEW.branch_id AND service_id=NEW.service_id
  ) OR NOT EXISTS (
    SELECT 1 FROM scheduling_resources WHERE business_id=NEW.business_id AND id=NEW.resource_id AND active=1
  ) OR (
    SELECT count(*) FROM scheduling_requirements WHERE business_id=NEW.business_id AND branch_id=NEW.branch_id AND service_id=NEW.service_id
  )>4;

  SELECT RAISE(ABORT,'appointment_resource_reconciliation_limit') WHERE (
    SELECT count(*) FROM (
      SELECT 1 FROM appointments a WHERE a.business_id=NEW.business_id AND a.branch_id=NEW.branch_id AND a.service_id=NEW.service_id
        AND a.status IN ('pending','confirmed','checked-in','waiting','serving') AND a.occupied_to>unixepoch('subsec')*1000 LIMIT 65
    )
  )>64;

  INSERT INTO scheduling_claims
    SELECT business_id,id,NEW.resource_id,occupied_from,occupied_to FROM appointments
    WHERE business_id=NEW.business_id AND branch_id=NEW.branch_id AND service_id=NEW.service_id
      AND status IN ('pending','confirmed','checked-in','waiting','serving') AND occupied_to>unixepoch('subsec')*1000;
END;

CREATE TRIGGER scheduling_requirement_immutable BEFORE UPDATE ON scheduling_requirements
BEGIN
  SELECT RAISE(ABORT,'appointment_resource_configuration');
END;

CREATE TRIGGER scheduling_requirement_remove BEFORE DELETE ON scheduling_requirements
BEGIN
  SELECT RAISE(ABORT,'appointment_resource_in_use') WHERE EXISTS (
    SELECT 1 FROM scheduling_claims c JOIN appointments a ON a.business_id=c.business_id AND a.id=c.appointment_id
    WHERE c.business_id=OLD.business_id AND c.resource_id=OLD.resource_id AND a.branch_id=OLD.branch_id
      AND a.service_id=OLD.service_id AND c.occupied_to>unixepoch('subsec')*1000
  );
END;

CREATE TRIGGER scheduling_appointment_reserve AFTER INSERT ON appointments
BEGIN
  INSERT INTO scheduling_claims
    SELECT NEW.business_id,NEW.id,resource_id,NEW.occupied_from,NEW.occupied_to FROM scheduling_requirements
    WHERE business_id=NEW.business_id AND branch_id=NEW.branch_id AND service_id=NEW.service_id;
END;

CREATE TABLE scheduling_resource_replacements (
  business_id TEXT NOT NULL,
  appointment_id TEXT NOT NULL,
  original_id TEXT NOT NULL,
  replacement_id TEXT NOT NULL CHECK(original_id<>replacement_id),
  PRIMARY KEY(business_id,appointment_id,original_id),
  UNIQUE(business_id,appointment_id,replacement_id),
  FOREIGN KEY(business_id,appointment_id) REFERENCES appointments(business_id,id),
  FOREIGN KEY(business_id,original_id) REFERENCES scheduling_resources(business_id,id),
  FOREIGN KEY(business_id,replacement_id) REFERENCES scheduling_resources(business_id,id)
) STRICT;

CREATE TABLE scheduling_resource_change_events (
  id TEXT PRIMARY KEY,
  business_id TEXT NOT NULL,
  appointment_id TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  original_id TEXT NOT NULL,
  replacement_id TEXT NOT NULL,
  reason TEXT NOT NULL CHECK(length(trim(reason)) BETWEEN 1 AND 200),
  FOREIGN KEY(business_id,appointment_id) REFERENCES appointments(business_id,id),
  FOREIGN KEY(business_id,actor_id) REFERENCES memberships(business_id,user_id)
) STRICT;


CREATE TRIGGER scheduling_appointment_move AFTER UPDATE OF branch_id,service_id,occupied_from,occupied_to ON appointments
WHEN NEW.branch_id<>OLD.branch_id OR NEW.service_id<>OLD.service_id
  OR NEW.occupied_from<>OLD.occupied_from OR NEW.occupied_to<>OLD.occupied_to
BEGIN
  DELETE FROM scheduling_claims WHERE business_id=OLD.business_id AND appointment_id=OLD.id;
  INSERT INTO scheduling_claims
    SELECT NEW.business_id,NEW.id,coalesce(x.replacement_id,r.resource_id),NEW.occupied_from,NEW.occupied_to
    FROM scheduling_requirements r LEFT JOIN scheduling_resource_replacements x
      ON x.business_id=r.business_id AND x.appointment_id=NEW.id AND x.original_id=r.resource_id
      AND OLD.branch_id=NEW.branch_id AND OLD.service_id=NEW.service_id
    WHERE r.business_id=NEW.business_id AND r.branch_id=NEW.branch_id AND r.service_id=NEW.service_id;
END;

CREATE TRIGGER scheduling_appointment_release AFTER UPDATE OF status ON appointments
WHEN NEW.status IN ('cancelled','completed','no-show') AND OLD.status<>NEW.status
BEGIN
  DELETE FROM scheduling_claims WHERE business_id=OLD.business_id AND appointment_id=OLD.id;
END;

CREATE TABLE scheduling_allocation (
  business_id TEXT NOT NULL,
  branch_id TEXT NOT NULL,
  service_id TEXT NOT NULL,
  last_staff_id TEXT NOT NULL,
  version INTEGER NOT NULL CHECK(version>0),
  PRIMARY KEY(business_id,branch_id,service_id),
  FOREIGN KEY(business_id,branch_id) REFERENCES operation_branches(business_id,id),
  FOREIGN KEY(business_id,service_id) REFERENCES operation_services(business_id,id),
  FOREIGN KEY(business_id,last_staff_id) REFERENCES operation_staff(business_id,id)
) STRICT;

CREATE TABLE scheduling_dependent_grants (
  business_id TEXT NOT NULL,
  id TEXT NOT NULL,
  branch_id TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  beneficiary_id TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  revoked_at INTEGER,
  action TEXT NOT NULL CHECK(action='book'),
  PRIMARY KEY(business_id,id),
  FOREIGN KEY(business_id,branch_id) REFERENCES operation_branches(business_id,id),
  FOREIGN KEY(business_id,actor_id) REFERENCES memberships(business_id,user_id),
  FOREIGN KEY(business_id,beneficiary_id) REFERENCES crm_customers(business_id,id)
) STRICT;

CREATE TABLE scheduling_dependent_bookings (
  business_id TEXT NOT NULL,
  appointment_id TEXT NOT NULL,
  grant_id TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  PRIMARY KEY(business_id,appointment_id),
  FOREIGN KEY(business_id,appointment_id) REFERENCES appointments(business_id,id),
  FOREIGN KEY(business_id,grant_id) REFERENCES scheduling_dependent_grants(business_id,id)
) STRICT;

CREATE TRIGGER scheduling_dependent_appointment BEFORE INSERT ON scheduling_dependent_bookings
BEGIN
  SELECT RAISE(ABORT,'appointment_delegation_unavailable') WHERE NOT EXISTS (
    SELECT 1 FROM scheduling_dependent_grants g
    JOIN appointments a ON a.business_id=g.business_id AND a.branch_id=g.branch_id
    JOIN crm_customers c ON c.business_id=g.business_id AND c.id=g.beneficiary_id
    JOIN memberships m ON m.business_id=g.business_id AND m.user_id=g.actor_id
    WHERE g.business_id=NEW.business_id AND g.id=NEW.grant_id AND a.id=NEW.appointment_id
      AND g.actor_id=NEW.actor_id AND g.action='book' AND g.revoked_at IS NULL
      AND g.expires_at>unixepoch('subsec')*1000 AND c.archived=0 AND m.status='active'
  );
END;

CREATE TABLE scheduling_groups (
  business_id TEXT NOT NULL,
  appointment_id TEXT NOT NULL,
  capacity INTEGER NOT NULL CHECK(capacity BETWEEN 1 AND 50),
  PRIMARY KEY(business_id,appointment_id),
  FOREIGN KEY(business_id,appointment_id) REFERENCES appointments(business_id,id)
) STRICT;

CREATE TABLE scheduling_seats (
  business_id TEXT NOT NULL,
  appointment_id TEXT NOT NULL,
  id TEXT NOT NULL,
  participant_key TEXT NOT NULL,
  request_key TEXT NOT NULL,
  cancelled_at INTEGER,
  PRIMARY KEY(business_id,id),
  UNIQUE(business_id,request_key),
  FOREIGN KEY(business_id,appointment_id) REFERENCES scheduling_groups(business_id,appointment_id)
) STRICT;
CREATE UNIQUE INDEX scheduling_unique_active_seat ON scheduling_seats(business_id,appointment_id,participant_key) WHERE cancelled_at IS NULL;

CREATE TRIGGER scheduling_seat_reserve BEFORE INSERT ON scheduling_seats
BEGIN
  SELECT RAISE(ABORT,'appointment_group_unavailable') WHERE NOT EXISTS (
    SELECT 1 FROM appointments a WHERE a.business_id=NEW.business_id AND a.id=NEW.appointment_id
      AND a.status IN ('pending','confirmed') AND a.starts_at>unixepoch('subsec')*1000
  );
  SELECT RAISE(ABORT,'appointment_group_full') WHERE (
    SELECT count(*) FROM scheduling_seats s WHERE s.business_id=NEW.business_id AND s.appointment_id=NEW.appointment_id AND s.cancelled_at IS NULL
  ) >= (SELECT capacity FROM scheduling_groups WHERE business_id=NEW.business_id AND appointment_id=NEW.appointment_id);
END;

CREATE TRIGGER scheduling_group_capacity BEFORE UPDATE OF capacity ON scheduling_groups
BEGIN
  SELECT RAISE(ABORT,'appointment_group_full') WHERE NEW.capacity < (
    SELECT count(*) FROM scheduling_seats WHERE business_id=OLD.business_id AND appointment_id=OLD.appointment_id AND cancelled_at IS NULL
  );
END;

CREATE TRIGGER scheduling_group_cancel AFTER UPDATE OF status ON appointments
WHEN NEW.status='cancelled' AND OLD.status<>NEW.status
BEGIN
  UPDATE scheduling_seats SET cancelled_at=CAST(unixepoch('subsec')*1000 AS INTEGER)
    WHERE business_id=NEW.business_id AND appointment_id=NEW.id AND cancelled_at IS NULL;
END;

CREATE TABLE scheduling_commit_guard (
  ok INTEGER NOT NULL CHECK(ok=1)
) STRICT;

CREATE TRIGGER scheduling_commit_guard_cleanup AFTER INSERT ON scheduling_commit_guard
BEGIN
  DELETE FROM scheduling_commit_guard;
END;

CREATE TABLE scheduling_audit (
  id TEXT PRIMARY KEY,
  business_id TEXT NOT NULL REFERENCES businesses(id),
  actor_id TEXT NOT NULL REFERENCES users(id),
  action TEXT NOT NULL,
  subject_ref TEXT NOT NULL,
  happened_at INTEGER NOT NULL
) STRICT;
CREATE INDEX scheduling_audit_subject ON scheduling_audit(business_id,subject_ref,happened_at);

CREATE TABLE scheduling_overrides (
  business_id TEXT NOT NULL, appointment_id TEXT NOT NULL, actor_id TEXT NOT NULL,
  reason TEXT NOT NULL CHECK(length(trim(reason)) BETWEEN 1 AND 200),
  PRIMARY KEY(business_id,appointment_id),
  FOREIGN KEY(business_id,appointment_id) REFERENCES appointments(business_id,id),
  FOREIGN KEY(business_id,actor_id) REFERENCES memberships(business_id,user_id)
) STRICT;

CREATE INDEX scheduling_staff_workload ON appointments(business_id,branch_id,local_day,staff_id);

CREATE TRIGGER scheduling_commit_guard_before BEFORE INSERT ON scheduling_commit_guard
WHEN NEW.ok<>1
BEGIN
  SELECT RAISE(ABORT,'appointment_scheduling_stale');
END;

UPDATE foundation_config SET value='47',version=47 WHERE key='schema_version';
