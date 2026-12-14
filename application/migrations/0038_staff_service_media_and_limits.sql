ALTER TABLE operation_staff ADD COLUMN daily_booking_limit INTEGER CHECK(daily_booking_limit IS NULL OR daily_booking_limit BETWEEN 1 AND 1000);
ALTER TABLE operation_staff ADD COLUMN experience_years INTEGER CHECK(experience_years IS NULL OR experience_years BETWEEN 0 AND 60);
ALTER TABLE operation_staff ADD COLUMN availability_status TEXT NOT NULL DEFAULT 'available' CHECK(availability_status IN ('available','busy','away'));

CREATE INDEX appointments_staff_day ON appointments(business_id,staff_id,local_day) WHERE status <> 'cancelled';

CREATE TRIGGER appointments_staff_limit_insert BEFORE INSERT ON appointments
WHEN (SELECT daily_booking_limit FROM operation_staff WHERE business_id=NEW.business_id AND id=NEW.staff_id) IS NOT NULL
  AND (SELECT count(*) FROM appointments a WHERE a.business_id=NEW.business_id AND a.staff_id=NEW.staff_id
    AND a.local_day=NEW.local_day AND a.status<>'cancelled')
  >= (SELECT daily_booking_limit FROM operation_staff WHERE business_id=NEW.business_id AND id=NEW.staff_id)
BEGIN
  SELECT RAISE(ABORT,'appointment_staff_daily_limit');
END;

CREATE TRIGGER appointments_staff_limit_update BEFORE UPDATE ON appointments
WHEN NEW.status<>'cancelled'
  AND (NEW.staff_id<>OLD.staff_id OR NEW.local_day<>OLD.local_day OR OLD.status='cancelled')
  AND (SELECT daily_booking_limit FROM operation_staff WHERE business_id=NEW.business_id AND id=NEW.staff_id) IS NOT NULL
  AND (SELECT count(*) FROM appointments a WHERE a.business_id=NEW.business_id AND a.staff_id=NEW.staff_id
    AND a.local_day=NEW.local_day AND a.status<>'cancelled' AND a.id<>OLD.id)
  >= (SELECT daily_booking_limit FROM operation_staff WHERE business_id=NEW.business_id AND id=NEW.staff_id)
BEGIN
  SELECT RAISE(ABORT,'appointment_staff_daily_limit');
END;

CREATE TABLE business_media_blobs (
  business_id TEXT NOT NULL REFERENCES business_profiles(business_id),
  digest TEXT NOT NULL CHECK(length(digest)=43),
  mime_type TEXT NOT NULL CHECK(mime_type='image/png'),
  byte_size INTEGER NOT NULL CHECK(byte_size BETWEEN 45 AND 32768),
  width INTEGER NOT NULL CHECK(width BETWEEN 1 AND 480),
  height INTEGER NOT NULL CHECK(height BETWEEN 1 AND 480),
  png BLOB NOT NULL CHECK(length(png)=byte_size),
  created_at INTEGER NOT NULL CHECK(created_at>=0),
  PRIMARY KEY(business_id,digest)
) STRICT;

CREATE TABLE entity_media (
  business_id TEXT NOT NULL REFERENCES business_profiles(business_id),
  kind TEXT NOT NULL CHECK(kind IN ('staff','service')),
  entity_id TEXT NOT NULL,
  digest TEXT NOT NULL,
  visibility TEXT NOT NULL DEFAULT 'private' CHECK(visibility IN ('private','public')),
  updated_at INTEGER NOT NULL CHECK(updated_at>=0),
  PRIMARY KEY(business_id,kind,entity_id),
  FOREIGN KEY(business_id,digest) REFERENCES business_media_blobs(business_id,digest),
  CHECK(kind<>'service' OR visibility='public')
) STRICT;
CREATE INDEX entity_media_by_digest ON entity_media(business_id,digest);

CREATE TABLE booking_series_next (
  business_id TEXT NOT NULL REFERENCES businesses(id),
  id TEXT NOT NULL,
  branch_id TEXT NOT NULL,
  rule TEXT NOT NULL CHECK(rule IN ('weekly','fortnightly','monthly','custom')),
  request_key TEXT NOT NULL,
  fingerprint TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY(business_id,id),
  UNIQUE(business_id,request_key),
  FOREIGN KEY(business_id,branch_id) REFERENCES operation_branches(business_id,id)
) STRICT;
INSERT INTO booking_series_next SELECT business_id,id,branch_id,rule,request_key,fingerprint,created_at FROM booking_series;

CREATE TABLE booking_series_occurrences_next (
  business_id TEXT NOT NULL,
  series_id TEXT NOT NULL,
  appointment_id TEXT NOT NULL,
  ordinal INTEGER NOT NULL CHECK(ordinal BETWEEN 1 AND 8),
  PRIMARY KEY(business_id,series_id,ordinal),
  UNIQUE(business_id,appointment_id),
  FOREIGN KEY(business_id,series_id) REFERENCES booking_series_next(business_id,id),
  FOREIGN KEY(business_id,appointment_id) REFERENCES appointments(business_id,id)
) STRICT;
INSERT INTO booking_series_occurrences_next SELECT business_id,series_id,appointment_id,ordinal FROM booking_series_occurrences;

DROP TABLE booking_series_occurrences;
DROP TABLE booking_series;
ALTER TABLE booking_series_next RENAME TO booking_series;
ALTER TABLE booking_series_occurrences_next RENAME TO booking_series_occurrences;

UPDATE foundation_config SET value='38',version=38 WHERE key='schema_version';
