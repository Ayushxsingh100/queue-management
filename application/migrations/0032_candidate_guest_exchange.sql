CREATE TABLE candidate_guest_access (
  business_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK(kind IN ('appointment','queue')),
  visit_id TEXT NOT NULL,
  appointment_id TEXT,
  entry_id TEXT,
  exchange_digest TEXT NOT NULL UNIQUE CHECK(length(exchange_digest)=43),
  exchange_expires INTEGER NOT NULL,
  session_digest TEXT UNIQUE CHECK(session_digest IS NULL OR length(session_digest)=43),
  session_expires INTEGER,
  PRIMARY KEY (business_id,kind,visit_id),
  FOREIGN KEY(business_id,appointment_id) REFERENCES appointments(business_id,id),
  FOREIGN KEY(business_id,entry_id) REFERENCES queue_entries(business_id,id),
  CHECK((kind='appointment' AND appointment_id IS visit_id AND entry_id IS NULL)
     OR (kind='queue' AND entry_id IS visit_id AND appointment_id IS NULL)),
  CHECK(session_digest IS NULL OR session_expires IS NOT NULL)
) STRICT;

UPDATE foundation_config SET value='32',version=32 WHERE key='schema_version';
