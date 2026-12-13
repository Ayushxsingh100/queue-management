CREATE TABLE booking_waitlist_withdrawals (
  business_id TEXT NOT NULL,
  waitlist_id TEXT NOT NULL,
  withdrawn_at INTEGER NOT NULL CHECK(withdrawn_at>=0),
  PRIMARY KEY(business_id,waitlist_id),
  FOREIGN KEY(business_id,waitlist_id) REFERENCES booking_waitlist(business_id,id)
) STRICT;

CREATE TRIGGER booking_waitlist_withdrawal_expire AFTER INSERT ON booking_waitlist_withdrawals
BEGIN
  UPDATE booking_waitlist_offers SET expires_at=NEW.withdrawn_at
    WHERE business_id=NEW.business_id AND waitlist_id=NEW.waitlist_id
      AND accepted_id IS NULL AND expires_at>NEW.withdrawn_at;
END;

UPDATE foundation_config SET value='35',version=35 WHERE key='schema_version';
