ALTER TABLE visit_document_intents ADD COLUMN appointment_revision INTEGER;
CREATE TRIGGER visit_document_intent_provenance_immutable BEFORE UPDATE ON visit_document_intents
WHEN NEW.credential_generation IS NOT OLD.credential_generation OR NEW.security_generation IS NOT OLD.security_generation
  OR NEW.appointment_revision IS NOT OLD.appointment_revision OR NEW.requested_at IS NOT OLD.requested_at
  OR NEW.purpose IS NOT OLD.purpose
BEGIN SELECT RAISE(ABORT,'document_intent_provenance_invalid'); END;

CREATE TRIGGER customer_family_lifecycle BEFORE UPDATE ON customer_family_grants
WHEN NEW.business_id<>OLD.business_id OR NEW.id<>OLD.id OR NEW.actor_id<>OLD.actor_id OR NEW.branch_id<>OLD.branch_id
  OR NEW.beneficiary_id<>OLD.beneficiary_id OR NEW.invited_by<>OLD.invited_by OR NEW.proof_digest<>OLD.proof_digest
  OR NEW.may_cancel<>OLD.may_cancel OR NEW.may_reschedule<>OLD.may_reschedule OR NEW.expires_at<>OLD.expires_at
  OR NOT ((OLD.state='invited' AND NEW.state IN ('active','rejected','revoked')) OR (OLD.state='active' AND NEW.state='revoked'))
BEGIN SELECT RAISE(ABORT,'customer_family_transition_invalid'); END;

CREATE TRIGGER customer_family_booking_scope BEFORE INSERT ON customer_family_bookings
WHEN NOT EXISTS (SELECT 1 FROM customer_family_grants g JOIN appointments a
  ON a.business_id=g.business_id AND a.branch_id=g.branch_id AND a.id=NEW.appointment_id
  JOIN crm_customers c ON c.business_id=g.business_id AND c.id=g.beneficiary_id
  WHERE g.business_id=NEW.business_id AND g.id=NEW.grant_id AND g.actor_id=NEW.actor_id
    AND g.beneficiary_id=NEW.beneficiary_id AND g.state='active' AND g.expires_at>unixepoch('subsec')*1000
    AND c.archived=0)
BEGIN SELECT RAISE(ABORT,'appointment_customer_delegation_unavailable'); END;

UPDATE foundation_config SET value='67',version=67 WHERE key='schema_version';
