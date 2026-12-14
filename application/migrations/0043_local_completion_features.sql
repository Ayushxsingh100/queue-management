ALTER TABLE queue_lane_policies ADD COLUMN late_policy TEXT NOT NULL DEFAULT 'allow-grace'
  CHECK(late_policy IN ('allow-grace','demote-walkin','manual-triage','auto-noshow'));

ALTER TABLE queue_entries ADD COLUMN manual_order INTEGER;
ALTER TABLE queue_lanes ADD COLUMN department_id TEXT;

CREATE TABLE operation_departments (
  business_id TEXT NOT NULL,
  id TEXT NOT NULL,
  branch_id TEXT NOT NULL,
  name TEXT NOT NULL CHECK(length(trim(name)) BETWEEN 1 AND 80),
  active INTEGER NOT NULL DEFAULT 1 CHECK(active IN (0,1)),
  version INTEGER NOT NULL DEFAULT 1 CHECK(version>0),
  created_at INTEGER NOT NULL CHECK(created_at>=0),
  PRIMARY KEY(business_id,id),
  FOREIGN KEY(business_id,branch_id) REFERENCES operation_branches(business_id,id)
) STRICT;

CREATE TABLE queue_lane_breaks (
  business_id TEXT NOT NULL,
  id TEXT NOT NULL,
  lane_id TEXT NOT NULL,
  starts_at INTEGER NOT NULL,
  ends_at INTEGER NOT NULL CHECK(ends_at>starts_at),
  reason TEXT NOT NULL CHECK(length(trim(reason)) BETWEEN 3 AND 160),
  active INTEGER NOT NULL DEFAULT 1 CHECK(active IN (0,1)),
  created_by TEXT NOT NULL REFERENCES users(id),
  created_at INTEGER NOT NULL CHECK(created_at>=0),
  PRIMARY KEY(business_id,id),
  FOREIGN KEY(business_id,lane_id) REFERENCES queue_lanes(business_id,id)
) STRICT;
CREATE INDEX queue_lane_breaks_active ON queue_lane_breaks(business_id,lane_id,active,ends_at);

CREATE TABLE appointment_delays (
  business_id TEXT NOT NULL,
  appointment_id TEXT NOT NULL,
  delay_minutes INTEGER NOT NULL CHECK(delay_minutes BETWEEN 0 AND 240),
  note TEXT NOT NULL DEFAULT '' CHECK(length(note)<=200),
  updated_by TEXT NOT NULL REFERENCES users(id),
  updated_at INTEGER NOT NULL CHECK(updated_at>=0),
  PRIMARY KEY(business_id,appointment_id),
  FOREIGN KEY(business_id,appointment_id) REFERENCES appointments(business_id,id)
) STRICT;

ALTER TABLE operation_staff ADD COLUMN daily_token_limit INTEGER CHECK(daily_token_limit IS NULL OR daily_token_limit BETWEEN 1 AND 1000);
ALTER TABLE operation_staff ADD COLUMN workload_target INTEGER CHECK(workload_target IS NULL OR workload_target BETWEEN 1 AND 200);

CREATE TRIGGER queue_staff_daily_token_limit_insert BEFORE INSERT ON queue_entries
WHEN NEW.staff_id IS NOT NULL AND NEW.status<>'cancelled' AND (
  SELECT count(*) FROM queue_entries qe
  WHERE qe.business_id=NEW.business_id AND qe.staff_id=NEW.staff_id
    AND qe.local_day=NEW.local_day AND qe.status<>'cancelled'
) >= (
  SELECT st.daily_token_limit FROM operation_staff st
  WHERE st.business_id=NEW.business_id AND st.id=NEW.staff_id AND st.daily_token_limit IS NOT NULL
)
BEGIN
  SELECT RAISE(ABORT,'queue_staff_daily_token_limit');
END;

CREATE TRIGGER queue_staff_daily_token_limit_update BEFORE UPDATE ON queue_entries
WHEN NEW.staff_id IS NOT NULL AND NEW.status<>'cancelled'
  AND (OLD.staff_id IS NOT NEW.staff_id OR OLD.local_day<>NEW.local_day OR OLD.status='cancelled')
  AND (
    SELECT count(*) FROM queue_entries qe
    WHERE qe.business_id=NEW.business_id AND qe.staff_id=NEW.staff_id
      AND qe.local_day=NEW.local_day AND qe.status<>'cancelled' AND qe.id<>OLD.id
  ) >= (
    SELECT st.daily_token_limit FROM operation_staff st
    WHERE st.business_id=NEW.business_id AND st.id=NEW.staff_id AND st.daily_token_limit IS NOT NULL
  )
BEGIN
  SELECT RAISE(ABORT,'queue_staff_daily_token_limit');
END;

CREATE TABLE staff_leave_requests (
  business_id TEXT NOT NULL,
  id TEXT NOT NULL,
  staff_id TEXT NOT NULL,
  starts_at INTEGER NOT NULL,
  ends_at INTEGER NOT NULL CHECK(ends_at>starts_at),
  reason TEXT NOT NULL CHECK(length(trim(reason)) BETWEEN 3 AND 200),
  status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','approved','rejected','cancelled')),
  decided_by TEXT REFERENCES users(id),
  decided_at INTEGER,
  created_by TEXT NOT NULL REFERENCES users(id),
  created_at INTEGER NOT NULL CHECK(created_at>=0),
  PRIMARY KEY(business_id,id),
  FOREIGN KEY(business_id,staff_id) REFERENCES operation_staff(business_id,id)
) STRICT;
CREATE INDEX staff_leave_by_staff ON staff_leave_requests(business_id,staff_id,status,ends_at);

CREATE TABLE service_calendars (
  business_id TEXT NOT NULL,
  service_id TEXT NOT NULL,
  time_zone TEXT NOT NULL,
  weekly_json TEXT NOT NULL CHECK(json_valid(weekly_json)),
  overrides_json TEXT NOT NULL CHECK(json_valid(overrides_json)),
  updated_by TEXT NOT NULL REFERENCES users(id),
  updated_at INTEGER NOT NULL CHECK(updated_at>=0),
  PRIMARY KEY(business_id,service_id),
  FOREIGN KEY(business_id,service_id) REFERENCES operation_services(business_id,id)
) STRICT;

ALTER TABLE queue_waiting_displays ADD COLUMN branding_json TEXT NOT NULL DEFAULT '{}' CHECK(json_valid(branding_json));

CREATE TABLE commercial_request_details (
  business_id TEXT NOT NULL,
  request_id TEXT NOT NULL,
  action_kind TEXT NOT NULL CHECK(action_kind IN ('new','upgrade','downgrade','cancel')),
  note TEXT NOT NULL DEFAULT '' CHECK(length(note)<=240),
  created_at INTEGER NOT NULL CHECK(created_at>=0),
  PRIMARY KEY(business_id,request_id),
  FOREIGN KEY(business_id,request_id) REFERENCES commercial_requests(business_id,id)
) STRICT;

CREATE TABLE platform_support_resolutions (
  id TEXT PRIMARY KEY NOT NULL REFERENCES platform_support(id),
  note TEXT NOT NULL CHECK(length(trim(note)) BETWEEN 3 AND 300),
  resolved_by TEXT NOT NULL REFERENCES users(id),
  resolved_at INTEGER NOT NULL CHECK(resolved_at>=0)
) STRICT;

CREATE TABLE platform_announcement_controls (
  id TEXT PRIMARY KEY NOT NULL REFERENCES platform_announcements(id),
  message_override TEXT CHECK(message_override IS NULL OR length(trim(message_override)) BETWEEN 1 AND 400),
  expires_at INTEGER,
  archived INTEGER NOT NULL DEFAULT 0 CHECK(archived IN (0,1)),
  updated_by TEXT NOT NULL REFERENCES users(id),
  updated_at INTEGER NOT NULL CHECK(updated_at>=0)
) STRICT;

UPDATE foundation_config SET value='43',version=43 WHERE key='schema_version';
