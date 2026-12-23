ALTER TABLE visit_document_intents ADD COLUMN requester_digest TEXT CHECK(requester_digest IS NULL OR length(requester_digest)=43);
ALTER TABLE assistant_reception_requests ADD COLUMN requester_digest TEXT CHECK(requester_digest IS NULL OR length(requester_digest)=43);
CREATE TRIGGER visit_document_intent_requester_immutable BEFORE UPDATE ON visit_document_intents
WHEN NEW.requester_digest IS NOT OLD.requester_digest
BEGIN SELECT RAISE(ABORT,'document_intent_requester_invalid'); END;
CREATE TRIGGER assistant_reception_requester_immutable BEFORE UPDATE ON assistant_reception_requests
WHEN NEW.requester_digest IS NOT OLD.requester_digest
BEGIN SELECT RAISE(ABORT,'handoff_requester_invalid'); END;

CREATE TRIGGER customer_family_visit_attribution AFTER INSERT ON customer_family_bookings
BEGIN
  INSERT INTO crm_visit_links(business_id,kind,visit_id,customer_id,appointment_id,entry_id,linked_at)
  VALUES(NEW.business_id,'appointment',NEW.appointment_id,NEW.beneficiary_id,NEW.appointment_id,NULL,
    CAST(unixepoch('subsec')*1000 AS INTEGER));
END;
CREATE TRIGGER customer_family_identity_update BEFORE UPDATE OF customer_name,contact,branch_id ON appointments
WHEN (NEW.customer_name<>OLD.customer_name OR NEW.contact<>OLD.contact OR NEW.branch_id<>OLD.branch_id)
  AND EXISTS(SELECT 1 FROM customer_family_bookings f WHERE f.business_id=OLD.business_id AND f.appointment_id=OLD.id)
BEGIN SELECT RAISE(ABORT,'appointment_delegation_identity_change'); END;
UPDATE foundation_config SET value='68',version=68 WHERE key='schema_version';
