CREATE TABLE operation_branches (
  business_id TEXT NOT NULL, id TEXT NOT NULL,
  address TEXT NOT NULL DEFAULT '', contact TEXT NOT NULL DEFAULT '', time_zone TEXT NOT NULL,
  active INTEGER NOT NULL DEFAULT 1 CHECK(active IN (0,1)),
  PRIMARY KEY(business_id,id),
  FOREIGN KEY(business_id,id) REFERENCES branches(business_id,id)
) STRICT;
INSERT INTO operation_branches(business_id,id,time_zone)
SELECT b.business_id,b.id,coalesce(json_extract(p.profile_json,'$.timezone'),'UTC')
FROM branches b JOIN business_profiles p ON p.business_id=b.business_id;

CREATE TABLE operation_defaults (
  business_id TEXT PRIMARY KEY NOT NULL,
  branch_id TEXT NOT NULL,
  FOREIGN KEY(business_id,branch_id) REFERENCES operation_branches(business_id,id)
) STRICT;
INSERT INTO operation_defaults SELECT business_id,min(id) FROM operation_branches GROUP BY business_id;

CREATE TRIGGER operation_branch_onboard
AFTER INSERT ON branches
WHEN EXISTS(SELECT 1 FROM business_profiles WHERE business_id=NEW.business_id)
BEGIN
  INSERT INTO operation_branches(business_id,id,time_zone)
    SELECT NEW.business_id,NEW.id,coalesce(json_extract(profile_json,'$.timezone'),'UTC')
    FROM business_profiles WHERE business_id=NEW.business_id;
  INSERT INTO operation_defaults VALUES(NEW.business_id,NEW.id)
    ON CONFLICT(business_id) DO NOTHING;
END;

CREATE TABLE operation_categories (
  business_id TEXT NOT NULL REFERENCES businesses(id), id TEXT NOT NULL,
  name TEXT NOT NULL COLLATE NOCASE, active INTEGER NOT NULL CHECK(active IN (0,1)),
  version INTEGER NOT NULL DEFAULT 1 CHECK(version>0),
  PRIMARY KEY(business_id,id), UNIQUE(business_id,name)
) STRICT;

CREATE TABLE operation_staff (
  business_id TEXT NOT NULL REFERENCES businesses(id), id TEXT NOT NULL, user_id TEXT,
  name TEXT NOT NULL, designation TEXT NOT NULL, bio TEXT NOT NULL, skills TEXT NOT NULL CHECK(json_valid(skills)),
  specialisations TEXT NOT NULL CHECK(json_valid(specialisations)), active INTEGER NOT NULL CHECK(active IN (0,1)),
  version INTEGER NOT NULL DEFAULT 1 CHECK(version>0),
  PRIMARY KEY(business_id,id), UNIQUE(business_id,user_id),
  FOREIGN KEY(business_id,user_id) REFERENCES memberships(business_id,user_id)
) STRICT;
CREATE TABLE operation_staff_branches (
  business_id TEXT NOT NULL, staff_id TEXT NOT NULL, branch_id TEXT NOT NULL,
  PRIMARY KEY(business_id,staff_id,branch_id),
  FOREIGN KEY(business_id,staff_id) REFERENCES operation_staff(business_id,id),
  FOREIGN KEY(business_id,branch_id) REFERENCES operation_branches(business_id,id)
) STRICT;
CREATE INDEX operation_staff_by_branch ON operation_staff_branches(business_id,branch_id,staff_id);

CREATE TABLE operation_services (
  business_id TEXT NOT NULL REFERENCES businesses(id), id TEXT NOT NULL, category_id TEXT,
  name TEXT NOT NULL COLLATE NOCASE, description TEXT NOT NULL, mode TEXT NOT NULL CHECK(mode IN ('appointment','walk-in','hybrid')),
  duration_minutes INTEGER NOT NULL CHECK(duration_minutes BETWEEN 5 AND 480),
  before_minutes INTEGER NOT NULL CHECK(before_minutes BETWEEN 0 AND 120),
  after_minutes INTEGER NOT NULL CHECK(after_minutes BETWEEN 0 AND 120),
  price_minor INTEGER NOT NULL CHECK(price_minor BETWEEN 0 AND 100000000),
  currency TEXT NOT NULL CHECK(length(currency)=3),
  daily_limit INTEGER CHECK(daily_limit BETWEEN 1 AND 1000),
  notice_minutes INTEGER NOT NULL CHECK(notice_minutes BETWEEN 0 AND 43200),
  advance_minutes INTEGER NOT NULL CHECK(advance_minutes BETWEEN 1 AND 525600 AND advance_minutes>notice_minutes),
  instructions TEXT NOT NULL, questions TEXT NOT NULL CHECK(json_valid(questions)),
  active INTEGER NOT NULL CHECK(active IN (0,1)), version INTEGER NOT NULL DEFAULT 1 CHECK(version>0),
  PRIMARY KEY(business_id,id), UNIQUE(business_id,name),
  FOREIGN KEY(business_id,category_id) REFERENCES operation_categories(business_id,id)
) STRICT;
CREATE TABLE operation_service_branches (
  business_id TEXT NOT NULL, service_id TEXT NOT NULL, branch_id TEXT NOT NULL,
  PRIMARY KEY(business_id,service_id,branch_id),
  FOREIGN KEY(business_id,service_id) REFERENCES operation_services(business_id,id),
  FOREIGN KEY(business_id,branch_id) REFERENCES operation_branches(business_id,id)
) STRICT;
CREATE INDEX operation_services_by_branch ON operation_service_branches(business_id,branch_id,service_id);
CREATE TABLE operation_service_staff (
  business_id TEXT NOT NULL, service_id TEXT NOT NULL, staff_id TEXT NOT NULL,
  PRIMARY KEY(business_id,service_id,staff_id),
  FOREIGN KEY(business_id,service_id) REFERENCES operation_services(business_id,id),
  FOREIGN KEY(business_id,staff_id) REFERENCES operation_staff(business_id,id)
) STRICT;

CREATE TABLE operation_calendars (
  business_id TEXT NOT NULL REFERENCES businesses(id), id TEXT NOT NULL,
  scope TEXT NOT NULL CHECK(scope IN ('business','branch','staff')), branch_id TEXT, staff_id TEXT,
  week TEXT NOT NULL CHECK(json_valid(week)), overrides TEXT NOT NULL CHECK(json_valid(overrides)),
  blocked TEXT NOT NULL CHECK(json_valid(blocked)), version INTEGER NOT NULL DEFAULT 1 CHECK(version>0),
  PRIMARY KEY(business_id,id),
  FOREIGN KEY(business_id,branch_id) REFERENCES operation_branches(business_id,id),
  FOREIGN KEY(business_id,staff_id) REFERENCES operation_staff(business_id,id),
  CHECK((scope='business' AND branch_id IS NULL AND staff_id IS NULL) OR
    (scope='branch' AND branch_id IS NOT NULL AND staff_id IS NULL) OR
    (scope='staff' AND branch_id IS NULL AND staff_id IS NOT NULL))
) STRICT;
CREATE UNIQUE INDEX operation_calendar_per_scope ON operation_calendars(business_id,scope,coalesce(branch_id,staff_id,''));

CREATE TABLE operation_receipts (
  business_id TEXT NOT NULL, actor_id TEXT NOT NULL, request_key TEXT NOT NULL, fingerprint TEXT NOT NULL,
  resource_id TEXT NOT NULL, created_at INTEGER NOT NULL,
  PRIMARY KEY(business_id,actor_id,request_key),
  FOREIGN KEY(business_id,actor_id) REFERENCES memberships(business_id,user_id)
) STRICT;
CREATE INDEX operation_receipts_age ON operation_receipts(created_at);

UPDATE foundation_config SET value='5',version=5 WHERE key='schema_version';
