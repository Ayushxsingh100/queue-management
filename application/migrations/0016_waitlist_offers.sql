CREATE TABLE booking_waitlist (
  business_id TEXT NOT NULL REFERENCES businesses(id),
  id TEXT NOT NULL,
  branch_id TEXT NOT NULL,
  service_id TEXT NOT NULL,
  guest_digest TEXT NOT NULL CHECK(length(guest_digest)=43),
  customer_name TEXT NOT NULL CHECK(length(customer_name) BETWEEN 1 AND 120),
  created_at INTEGER NOT NULL,
  PRIMARY KEY(business_id,id),
  FOREIGN KEY(business_id,branch_id) REFERENCES operation_branches(business_id,id),
  FOREIGN KEY(business_id,service_id) REFERENCES operation_services(business_id,id)
) STRICT;
CREATE INDEX waitlist_recent_by_service ON booking_waitlist(business_id,branch_id,service_id,created_at);
CREATE UNIQUE INDEX waitlist_guest_lookup ON booking_waitlist(id);

CREATE TABLE booking_waitlist_offers (
  business_id TEXT NOT NULL,
  cancelled_id TEXT NOT NULL,
  waitlist_id TEXT NOT NULL,
  starts_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  accepted_id TEXT,
  PRIMARY KEY(business_id,cancelled_id),
  FOREIGN KEY(business_id,cancelled_id) REFERENCES appointments(business_id,id),
  FOREIGN KEY(business_id,waitlist_id) REFERENCES booking_waitlist(business_id,id),
  FOREIGN KEY(business_id,accepted_id) REFERENCES appointments(business_id,id)
) STRICT;
CREATE INDEX waitlist_offers_guest ON booking_waitlist_offers(business_id,waitlist_id,expires_at);

UPDATE foundation_config SET value='16',version=16 WHERE key='schema_version';
