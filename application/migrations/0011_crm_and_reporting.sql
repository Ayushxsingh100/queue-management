CREATE TABLE crm_customers (
  business_id TEXT NOT NULL REFERENCES businesses(id),
  id TEXT NOT NULL,
  name TEXT NOT NULL CHECK(length(trim(name)) BETWEEN 1 AND 120),
  contact TEXT NOT NULL CHECK(length(contact) <= 160),
  notes TEXT NOT NULL CHECK(length(notes) <= 800),
  tags TEXT NOT NULL CHECK(json_valid(tags) AND json_type(tags)='array'),
  communication_preference TEXT NOT NULL CHECK(communication_preference IN ('none','in-app')),
  archived INTEGER NOT NULL CHECK(archived IN (0,1)),
  version INTEGER NOT NULL CHECK(version > 0),
  updated_at INTEGER NOT NULL CHECK(updated_at >= 0),
  PRIMARY KEY(business_id,id)
) STRICT;
CREATE INDEX crm_customer_status ON crm_customers(business_id,archived,id);

CREATE TABLE crm_visit_links (
  business_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK(kind IN ('appointment','walk-in')),
  visit_id TEXT NOT NULL,
  customer_id TEXT NOT NULL,
  appointment_id TEXT,
  entry_id TEXT,
  linked_at INTEGER NOT NULL CHECK(linked_at >= 0),
  PRIMARY KEY(business_id,kind,visit_id),
  FOREIGN KEY(business_id,customer_id) REFERENCES crm_customers(business_id,id),
  FOREIGN KEY(business_id,appointment_id) REFERENCES appointments(business_id,id),
  FOREIGN KEY(business_id,entry_id) REFERENCES queue_entries(business_id,id),
  CHECK((kind='appointment' AND appointment_id IS NOT NULL AND visit_id=appointment_id AND entry_id IS NULL)
    OR (kind='walk-in' AND entry_id IS NOT NULL AND visit_id=entry_id AND appointment_id IS NULL))
) STRICT;
CREATE INDEX crm_link_by_customer ON crm_visit_links(business_id,customer_id,linked_at DESC);

CREATE TRIGGER crm_walk_in_link BEFORE INSERT ON crm_visit_links
WHEN NEW.kind='walk-in' AND NOT EXISTS(SELECT 1 FROM queue_entries WHERE business_id=NEW.business_id AND id=NEW.entry_id AND source='walk-in')
BEGIN
  SELECT RAISE(ABORT,'crm_visit_unavailable');
END;

CREATE INDEX appointment_reporting_day ON appointments(business_id,local_day);
CREATE INDEX queue_reporting_day ON queue_entries(business_id,local_day);

CREATE VIEW crm_operational_visits AS
SELECT business_id,'appointment' AS kind,id AS visit_id,branch_id,service_id,staff_id,
  customer_name AS name,starts_at AS happened_at,local_day,status
FROM appointments
UNION ALL
SELECT business_id,'walk-in',id,branch_id,service_id,staff_id,customer_name,joined_at,local_day,status
FROM queue_entries WHERE source='walk-in';

UPDATE foundation_config SET value='11',version=11 WHERE key='schema_version';
