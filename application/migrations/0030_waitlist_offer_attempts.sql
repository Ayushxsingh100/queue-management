CREATE TABLE booking_waitlist_offer_attempts (
  business_id TEXT NOT NULL,
  cancelled_id TEXT NOT NULL,
  waitlist_id TEXT NOT NULL,
  PRIMARY KEY (business_id,cancelled_id,waitlist_id),
  FOREIGN KEY (business_id,cancelled_id) REFERENCES appointments(business_id,id),
  FOREIGN KEY (business_id,waitlist_id) REFERENCES booking_waitlist(business_id,id)
) STRICT, WITHOUT ROWID;

INSERT INTO booking_waitlist_offer_attempts
SELECT business_id,cancelled_id,waitlist_id FROM booking_waitlist_offers;

CREATE TRIGGER waitlist_offer_attempt_insert AFTER INSERT ON booking_waitlist_offers
BEGIN
  INSERT INTO booking_waitlist_offer_attempts VALUES (NEW.business_id,NEW.cancelled_id,NEW.waitlist_id)
    ON CONFLICT DO NOTHING;
END;

CREATE TRIGGER waitlist_offer_attempt_replace AFTER UPDATE OF waitlist_id ON booking_waitlist_offers
BEGIN
  INSERT INTO booking_waitlist_offer_attempts VALUES (NEW.business_id,NEW.cancelled_id,NEW.waitlist_id)
    ON CONFLICT DO NOTHING;
END;

UPDATE foundation_config SET value='30',version=30 WHERE key='schema_version';
