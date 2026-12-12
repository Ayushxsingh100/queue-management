CREATE TABLE queue_lanes (
  business_id TEXT NOT NULL,
  id TEXT NOT NULL,
  branch_id TEXT NOT NULL,
  service_id TEXT,
  staff_id TEXT,
  name TEXT NOT NULL CHECK(length(trim(name)) BETWEEN 1 AND 100),
  status TEXT NOT NULL CHECK(status IN ('open','paused','closed')),
  mode TEXT NOT NULL CHECK(mode IN ('fcfs','appointment-priority','balanced')),
  daily_limit INTEGER CHECK(daily_limit BETWEEN 1 AND 1000),
  epoch TEXT NOT NULL CHECK(length(epoch) BETWEEN 1 AND 100),
  event_version INTEGER NOT NULL DEFAULT 0 CHECK(event_version >= 0),
  version INTEGER NOT NULL DEFAULT 1 CHECK(version > 0),
  appointment_streak INTEGER NOT NULL DEFAULT 0 CHECK(appointment_streak >= 0),
  PRIMARY KEY(business_id,id),
  UNIQUE(business_id,id,branch_id),
  FOREIGN KEY(business_id,branch_id) REFERENCES operation_branches(business_id,id),
  FOREIGN KEY(business_id,service_id) REFERENCES operation_services(business_id,id),
  FOREIGN KEY(business_id,staff_id) REFERENCES operation_staff(business_id,id)
) STRICT;
CREATE INDEX queue_lanes_by_branch ON queue_lanes(business_id,branch_id,id);

CREATE TABLE queue_counters (
  business_id TEXT NOT NULL,
  lane_id TEXT NOT NULL,
  local_day TEXT NOT NULL CHECK(length(local_day) = 10 AND date(local_day) IS local_day),
  last_token INTEGER NOT NULL CHECK(last_token > 0),
  PRIMARY KEY(business_id,lane_id,local_day),
  FOREIGN KEY(business_id,lane_id) REFERENCES queue_lanes(business_id,id)
) STRICT;

CREATE TABLE queue_entries (
  business_id TEXT NOT NULL,
  id TEXT NOT NULL,
  lane_id TEXT NOT NULL,
  branch_id TEXT NOT NULL,
  service_id TEXT NOT NULL,
  staff_id TEXT,
  appointment_id TEXT,
  source TEXT NOT NULL CHECK(source IN ('appointment','walk-in')),
  status TEXT NOT NULL CHECK(status IN ('waiting','called','serving','completed','cancelled','no-show','skipped')),
  token INTEGER NOT NULL CHECK(token > 0),
  local_day TEXT NOT NULL CHECK(length(local_day) = 10 AND date(local_day) IS local_day),
  customer_name TEXT NOT NULL CHECK(length(trim(customer_name)) BETWEEN 1 AND 120),
  guest_digest TEXT NOT NULL CHECK(length(guest_digest) = 43),
  joined_at INTEGER NOT NULL CHECK(joined_at >= 0),
  started_at INTEGER,
  completed_at INTEGER,
  priority INTEGER NOT NULL DEFAULT 0 CHECK(priority BETWEEN 0 AND 100),
  version INTEGER NOT NULL DEFAULT 1 CHECK(version > 0),
  PRIMARY KEY(business_id,id),
  UNIQUE(business_id,lane_id,local_day,token),
  UNIQUE(business_id,appointment_id),
  FOREIGN KEY(business_id,lane_id,branch_id) REFERENCES queue_lanes(business_id,id,branch_id),
  FOREIGN KEY(business_id,service_id) REFERENCES operation_services(business_id,id),
  FOREIGN KEY(business_id,staff_id) REFERENCES operation_staff(business_id,id),
  FOREIGN KEY(business_id,appointment_id) REFERENCES appointments(business_id,id),
  CHECK((source = 'appointment') = (appointment_id IS NOT NULL)),
  CHECK(status NOT IN ('called','serving','completed') OR staff_id IS NOT NULL),
  CHECK(status NOT IN ('serving','completed') OR started_at IS NOT NULL),
  CHECK(status <> 'completed' OR completed_at IS NOT NULL),
  CHECK(started_at IS NULL OR started_at >= joined_at),
  CHECK(completed_at IS NULL OR (started_at IS NOT NULL AND completed_at >= started_at))
) STRICT;
CREATE INDEX queue_waiting_by_lane ON queue_entries(business_id,lane_id,joined_at,id) WHERE status = 'waiting';
CREATE UNIQUE INDEX queue_exclusive_staff ON queue_entries(business_id,staff_id)
  WHERE staff_id IS NOT NULL AND status IN ('called','serving');

CREATE TABLE queue_receipts (
  business_id TEXT NOT NULL,
  request_key TEXT NOT NULL,
  fingerprint TEXT NOT NULL,
  entry_id TEXT NOT NULL,
  PRIMARY KEY(business_id,request_key),
  FOREIGN KEY(business_id,entry_id) REFERENCES queue_entries(business_id,id)
) STRICT;

CREATE TABLE queue_events (
  business_id TEXT NOT NULL,
  lane_id TEXT NOT NULL,
  epoch TEXT NOT NULL,
  event_version INTEGER NOT NULL CHECK(event_version > 0),
  entry_id TEXT,
  kind TEXT NOT NULL,
  at INTEGER NOT NULL CHECK(at >= 0),
  PRIMARY KEY(business_id,lane_id,epoch,event_version),
  FOREIGN KEY(business_id,lane_id) REFERENCES queue_lanes(business_id,id),
  FOREIGN KEY(business_id,entry_id) REFERENCES queue_entries(business_id,id)
) STRICT;
CREATE INDEX queue_history_by_entry ON queue_events(business_id,entry_id,at);

CREATE TABLE queue_outbox (
  business_id TEXT NOT NULL,
  lane_id TEXT NOT NULL,
  epoch TEXT NOT NULL,
  event_version INTEGER NOT NULL,
  entry_id TEXT,
  kind TEXT NOT NULL,
  at INTEGER NOT NULL,
  delivered_at INTEGER,
  PRIMARY KEY(business_id,lane_id,epoch,event_version),
  FOREIGN KEY(business_id,lane_id,epoch,event_version) REFERENCES queue_events(business_id,lane_id,epoch,event_version)
) STRICT;
CREATE INDEX queue_outbox_pending ON queue_outbox(at,business_id,lane_id,event_version) WHERE delivered_at IS NULL;

CREATE TRIGGER queue_event_build_outbox AFTER INSERT ON queue_events
BEGIN
  INSERT INTO queue_outbox(business_id,lane_id,epoch,event_version,entry_id,kind,at)
  VALUES(NEW.business_id,NEW.lane_id,NEW.epoch,NEW.event_version,NEW.entry_id,NEW.kind,NEW.at);
END;

CREATE VIEW queue_active_service_branch AS
SELECT s.business_id,s.id AS service_id,b.id AS branch_id,s.mode
FROM operation_services AS s
JOIN businesses AS tenant ON tenant.id=s.business_id AND tenant.status='active'
JOIN operation_service_branches AS assignment ON assignment.business_id=s.business_id AND assignment.service_id=s.id
JOIN operation_branches AS b ON b.business_id=assignment.business_id AND b.id=assignment.branch_id
LEFT JOIN operation_categories AS category ON category.business_id=s.business_id AND category.id=s.category_id
WHERE s.active=1 AND b.active=1 AND coalesce(category.active,1)=1;

CREATE VIEW queue_active_staff_branch AS
SELECT member.business_id, member.id AS staff_id, placement.branch_id
FROM operation_staff AS member
JOIN operation_staff_branches AS placement ON placement.business_id=member.business_id AND placement.staff_id=member.id
WHERE member.active=1 AND (
  member.user_id IS NULL OR EXISTS (
    SELECT 1 FROM memberships m JOIN users u ON u.id=m.user_id
    WHERE m.business_id=member.business_id AND m.user_id=member.user_id AND m.status='active' AND u.status='active'
  )
);

CREATE TRIGGER queue_lane_before_insert BEFORE INSERT ON queue_lanes
BEGIN
  SELECT RAISE(ABORT,'queue_lane_unavailable')
    WHERE NOT EXISTS (SELECT 1 FROM operation_branches WHERE business_id=NEW.business_id AND id=NEW.branch_id AND active=1)
    OR (NEW.service_id IS NOT NULL AND NOT EXISTS (
      SELECT 1 FROM queue_active_service_branch WHERE business_id=NEW.business_id AND branch_id=NEW.branch_id AND service_id=NEW.service_id
    ))
    OR (NEW.staff_id IS NOT NULL AND NOT EXISTS (
      SELECT 1 FROM queue_active_staff_branch WHERE business_id=NEW.business_id AND branch_id=NEW.branch_id AND staff_id=NEW.staff_id
    ))
    OR (NEW.service_id IS NOT NULL AND NEW.staff_id IS NOT NULL AND NOT EXISTS (
      SELECT 1 FROM operation_service_staff WHERE business_id=NEW.business_id AND service_id=NEW.service_id AND staff_id=NEW.staff_id
    ));
  SELECT RAISE(ABORT,'queue_lane_version_invalid') WHERE NEW.version<>1 OR NEW.event_version<>0 OR NEW.appointment_streak<>0;
END;

CREATE TRIGGER queue_lane_before_update BEFORE UPDATE ON queue_lanes
BEGIN
  SELECT RAISE(ABORT,'queue_lane_immutable')
    WHERE NEW.business_id<>OLD.business_id OR NEW.id<>OLD.id OR NEW.branch_id<>OLD.branch_id
      OR NEW.service_id IS NOT OLD.service_id OR NEW.staff_id IS NOT OLD.staff_id;
  SELECT RAISE(ABORT,'queue_lane_version_invalid')
    WHERE NEW.event_version<OLD.event_version OR NEW.event_version>OLD.event_version+1
      OR NEW.version<OLD.version OR NEW.version>OLD.version+1
      OR ((NEW.name<>OLD.name OR NEW.status<>OLD.status OR NEW.mode<>OLD.mode
        OR NEW.daily_limit IS NOT OLD.daily_limit OR NEW.epoch<>OLD.epoch) AND NEW.version<>OLD.version+1);
END;

CREATE TRIGGER queue_lane_configuration_event
AFTER UPDATE OF name,status,mode,daily_limit,epoch ON queue_lanes
WHEN NEW.name<>OLD.name OR NEW.status<>OLD.status OR NEW.mode<>OLD.mode OR NEW.daily_limit IS NOT OLD.daily_limit OR NEW.epoch<>OLD.epoch
BEGIN
  UPDATE queue_lanes SET event_version=event_version+1 WHERE business_id=NEW.business_id AND id=NEW.id;
  INSERT INTO queue_events
    SELECT business_id,id,epoch,event_version,NULL,'lane.updated',CAST(unixepoch('subsec')*1000 AS INTEGER)
    FROM queue_lanes WHERE business_id=NEW.business_id AND id=NEW.id;
END;

CREATE TRIGGER queue_entry_before_insert BEFORE INSERT ON queue_entries
BEGIN
  SELECT RAISE(ABORT,'queue_entry_transition_invalid')
    WHERE NEW.status<>'waiting' OR NEW.version<>1 OR NEW.started_at IS NOT NULL OR NEW.completed_at IS NOT NULL;
  SELECT RAISE(ABORT,'queue_lane_unavailable') WHERE NOT EXISTS (
    SELECT 1 FROM queue_lanes l
    JOIN queue_active_service_branch s ON s.business_id=l.business_id AND s.branch_id=l.branch_id AND s.service_id=NEW.service_id
    WHERE l.business_id=NEW.business_id AND l.id=NEW.lane_id AND l.branch_id=NEW.branch_id
      AND l.status<>'closed' AND (l.service_id IS NULL OR l.service_id=NEW.service_id)
      AND (l.staff_id IS NULL OR NEW.staff_id=l.staff_id)
      AND (NEW.source='appointment' OR s.mode<>'appointment')
  );
  SELECT RAISE(ABORT,'queue_staff_unavailable') WHERE NEW.staff_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM queue_active_staff_branch AS staff JOIN operation_service_staff AS qualifies
      ON qualifies.business_id=staff.business_id AND qualifies.staff_id=staff.staff_id AND qualifies.service_id=NEW.service_id
    WHERE staff.business_id=NEW.business_id AND staff.branch_id=NEW.branch_id AND staff.staff_id=NEW.staff_id
  );
  SELECT RAISE(ABORT,'queue_appointment_unavailable') WHERE NEW.source='appointment' AND NOT EXISTS (
    SELECT 1 FROM appointments a
    WHERE a.business_id=NEW.business_id AND a.id=NEW.appointment_id AND a.branch_id=NEW.branch_id
      AND a.service_id=NEW.service_id AND a.status='confirmed'
  );
  SELECT RAISE(ABORT,'queue_token_invalid') WHERE NEW.token<>1+coalesce((
    SELECT last_token FROM queue_counters WHERE business_id=NEW.business_id AND lane_id=NEW.lane_id AND local_day=NEW.local_day
  ),0);
  SELECT RAISE(ABORT,'queue_daily_limit') WHERE NEW.token>(
    SELECT daily_limit FROM queue_lanes WHERE business_id=NEW.business_id AND id=NEW.lane_id
  );
END;

CREATE TRIGGER queue_entry_insert_event AFTER INSERT ON queue_entries
BEGIN
  INSERT INTO queue_counters VALUES(NEW.business_id,NEW.lane_id,NEW.local_day,NEW.token)
    ON CONFLICT(business_id,lane_id,local_day) DO UPDATE SET last_token=excluded.last_token;
  UPDATE queue_lanes SET event_version=event_version+1 WHERE business_id=NEW.business_id AND id=NEW.lane_id;
  INSERT INTO queue_events
    SELECT business_id,id,epoch,event_version,NEW.id,'entry.joined',CAST(unixepoch('subsec')*1000 AS INTEGER)
    FROM queue_lanes WHERE business_id=NEW.business_id AND id=NEW.lane_id;
END;

CREATE TRIGGER queue_entry_before_update BEFORE UPDATE ON queue_entries
BEGIN
  SELECT RAISE(ABORT,'queue_entry_immutable') WHERE NEW.business_id<>OLD.business_id OR NEW.id<>OLD.id
    OR NEW.branch_id<>OLD.branch_id OR NEW.service_id<>OLD.service_id OR NEW.appointment_id IS NOT OLD.appointment_id
    OR NEW.source<>OLD.source OR NEW.guest_digest<>OLD.guest_digest OR NEW.joined_at<>OLD.joined_at;

  SELECT RAISE(ABORT,'queue_entry_transition_invalid') WHERE NEW.version<>OLD.version+1
    OR OLD.status IN ('completed','cancelled') OR (NEW.status<>OLD.status AND NOT (
      (OLD.status='waiting' AND NEW.status IN ('called','cancelled','no-show','skipped')) OR
      (OLD.status='called' AND NEW.status IN ('waiting','serving','cancelled','no-show','skipped')) OR
      (OLD.status='serving' AND NEW.status IN ('completed','cancelled')) OR
      (OLD.status IN ('skipped','no-show') AND NEW.status IN ('waiting','called','cancelled'))
    ));

  SELECT RAISE(ABORT,'queue_entry_transition_invalid')
    WHERE (NEW.started_at IS NOT OLD.started_at AND (OLD.started_at IS NOT NULL OR NEW.status<>'serving'))
      OR (NEW.completed_at IS NOT OLD.completed_at AND NEW.status<>'completed')
      OR (OLD.status='serving' AND NEW.staff_id IS NOT OLD.staff_id);

  SELECT RAISE(ABORT,'queue_lane_unavailable') WHERE (NEW.lane_id<>OLD.lane_id OR
    (NEW.status='called' AND OLD.status<>'called')) AND NOT EXISTS (
    SELECT 1 FROM queue_lanes l
    JOIN queue_active_service_branch s ON s.business_id=l.business_id AND s.branch_id=l.branch_id AND s.service_id=NEW.service_id
    WHERE l.business_id=NEW.business_id AND l.id=NEW.lane_id AND l.branch_id=NEW.branch_id
      AND l.status<>'closed' AND (l.status='open' OR NEW.status<>'called')
      AND (l.service_id IS NULL OR l.service_id=NEW.service_id)
      AND (l.staff_id IS NULL OR NEW.staff_id=l.staff_id)
  );
  SELECT RAISE(ABORT,'queue_staff_unavailable') WHERE NEW.staff_id IS NOT NULL AND (
    NEW.staff_id IS NOT OLD.staff_id OR (NEW.status='called' AND OLD.status<>'called')
  ) AND NOT EXISTS (
    SELECT 1 FROM queue_active_staff_branch AS staff JOIN operation_service_staff AS qualifies
      ON qualifies.business_id=staff.business_id AND qualifies.staff_id=staff.staff_id AND qualifies.service_id=NEW.service_id
    WHERE staff.business_id=NEW.business_id AND staff.branch_id=NEW.branch_id AND staff.staff_id=NEW.staff_id
  );
  SELECT RAISE(ABORT,'queue_staff_unavailable') WHERE NEW.staff_id IS NOT OLD.staff_id AND EXISTS (
    SELECT 1 FROM queue_lanes WHERE business_id=NEW.business_id AND id=NEW.lane_id AND staff_id IS NOT NULL
      AND staff_id IS NOT NEW.staff_id
  );
  SELECT RAISE(ABORT,'queue_token_invalid') WHERE (
    NEW.lane_id=OLD.lane_id AND (NEW.token<>OLD.token OR NEW.local_day<>OLD.local_day)
  ) OR (
    NEW.lane_id<>OLD.lane_id AND (OLD.status<>'waiting' OR NEW.status<>'waiting' OR NEW.token<>1+coalesce((
      SELECT last_token FROM queue_counters WHERE business_id=NEW.business_id AND lane_id=NEW.lane_id AND local_day=NEW.local_day
    ),0))
  );
  SELECT RAISE(ABORT,'queue_daily_limit') WHERE NEW.lane_id<>OLD.lane_id AND NEW.token>(
    SELECT daily_limit FROM queue_lanes WHERE business_id=NEW.business_id AND id=NEW.lane_id
  );
END;

CREATE TRIGGER queue_entry_update_event AFTER UPDATE ON queue_entries
BEGIN
  INSERT INTO queue_counters
    SELECT NEW.business_id,NEW.lane_id,NEW.local_day,NEW.token WHERE NEW.lane_id<>OLD.lane_id
    ON CONFLICT(business_id,lane_id,local_day) DO UPDATE SET last_token=excluded.last_token;
  UPDATE queue_lanes SET event_version=event_version+1 WHERE business_id=NEW.business_id AND id IN (OLD.lane_id,NEW.lane_id);
  INSERT INTO queue_events
    SELECT business_id,id,epoch,event_version,NEW.id,
      CASE WHEN NEW.lane_id<>OLD.lane_id AND id=OLD.lane_id THEN 'entry.transferred-out'
        WHEN NEW.lane_id<>OLD.lane_id THEN 'entry.transferred-in'
        WHEN NEW.status<>OLD.status THEN 'entry.'||NEW.status
        ELSE 'entry.updated' END,
      CAST(unixepoch('subsec')*1000 AS INTEGER)
    FROM queue_lanes WHERE business_id=NEW.business_id AND id IN (OLD.lane_id,NEW.lane_id);
END;

CREATE TRIGGER queue_entries_keep_history BEFORE DELETE ON queue_entries
BEGIN
  SELECT RAISE(ABORT,'queue_history_immutable');
END;

UPDATE foundation_config SET value='7',version=7 WHERE key='schema_version';
