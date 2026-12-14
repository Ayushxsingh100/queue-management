DROP TRIGGER IF EXISTS platform_sub_invoice_issued_immutable;

CREATE TRIGGER platform_sub_invoice_draft_guard BEFORE UPDATE ON platform_subscription_invoices
WHEN OLD.status='draft' AND (
  NEW.id<>OLD.id OR NEW.business_id<>OLD.business_id OR NEW.invoice_number<>OLD.invoice_number
  OR NEW.period_kind<>OLD.period_kind OR NEW.period_version<>OLD.period_version
  OR NEW.plan_id<>OLD.plan_id OR NEW.plan_name<>OLD.plan_name
  OR NEW.period_start<>OLD.period_start OR NEW.period_end<>OLD.period_end
  OR NEW.currency<>OLD.currency OR NEW.created_by<>OLD.created_by OR NEW.created_at<>OLD.created_at
  OR (NEW.status IN ('issued','voided') AND (
    NEW.subtotal_minor<>OLD.subtotal_minor OR NEW.discount_minor<>OLD.discount_minor
    OR NEW.tax_bps<>OLD.tax_bps OR NEW.tax_minor<>OLD.tax_minor
    OR NEW.total_minor<>OLD.total_minor OR NEW.snapshot_json<>OLD.snapshot_json
  ))
)
BEGIN
  SELECT RAISE(ABORT,'platform_invoice_immutable');
END;

CREATE TRIGGER platform_sub_invoice_issued_immutable BEFORE UPDATE ON platform_subscription_invoices
WHEN OLD.status='issued' AND (
  NEW.id<>OLD.id OR NEW.business_id<>OLD.business_id OR NEW.invoice_number<>OLD.invoice_number
  OR NEW.period_kind<>OLD.period_kind OR NEW.period_version<>OLD.period_version
  OR NEW.plan_id<>OLD.plan_id OR NEW.plan_name<>OLD.plan_name
  OR NEW.period_start<>OLD.period_start OR NEW.period_end<>OLD.period_end
  OR NEW.subtotal_minor<>OLD.subtotal_minor OR NEW.discount_minor<>OLD.discount_minor
  OR NEW.tax_bps<>OLD.tax_bps OR NEW.tax_minor<>OLD.tax_minor OR NEW.total_minor<>OLD.total_minor
  OR NEW.currency<>OLD.currency OR NEW.snapshot_json<>OLD.snapshot_json
  OR NEW.issued_at IS NOT OLD.issued_at OR NEW.created_by<>OLD.created_by
  OR NEW.audit_id<>OLD.audit_id OR NEW.created_at<>OLD.created_at
  OR NEW.status NOT IN ('issued','voided')
)
BEGIN
  SELECT RAISE(ABORT,'platform_invoice_immutable');
END;

CREATE TRIGGER platform_sub_invoice_voided_terminal BEFORE UPDATE ON platform_subscription_invoices
WHEN OLD.status='voided'
BEGIN
  SELECT RAISE(ABORT,'platform_invoice_voided_immutable');
END;

CREATE TRIGGER platform_sub_invoice_events_guard BEFORE INSERT ON platform_subscription_invoice_events
WHEN NEW.version<>1+coalesce((SELECT max(e.version) FROM platform_subscription_invoice_events e WHERE e.invoice_id=NEW.invoice_id),0)
  OR NOT EXISTS(SELECT 1 FROM platform_subscription_invoices i WHERE i.id=NEW.invoice_id AND (
    (NEW.action IN ('created','updated','corrected') AND i.status='draft')
    OR (NEW.action='issued' AND i.status='issued')
    OR (NEW.action='voided' AND i.status='voided')
  ))
BEGIN
  SELECT RAISE(ABORT,'platform_invoice_event_invalid');
END;

CREATE TRIGGER platform_sub_payment_state_guard BEFORE INSERT ON platform_subscription_payments
WHEN (NEW.status='recorded' AND NEW.reverses_payment_id IS NOT NULL)
  OR (NEW.status='reversed' AND NEW.reverses_payment_id IS NULL)
BEGIN
  SELECT RAISE(ABORT,'platform_payment_invalid_state');
END;

CREATE TRIGGER platform_sub_payment_period_guard BEFORE INSERT ON platform_subscription_payments
WHEN NOT EXISTS(SELECT 1 FROM commercial_access_periods c WHERE c.business_id=NEW.business_id AND c.version=NEW.period_version)
  AND NOT EXISTS(SELECT 1 FROM platform_subscription_periods s WHERE s.business_id=NEW.business_id AND s.version=NEW.period_version)
BEGIN
  SELECT RAISE(ABORT,'platform_payment_invalid_period');
END;

CREATE TRIGGER platform_sub_payment_invoice_guard BEFORE INSERT ON platform_subscription_payments
WHEN NEW.status='recorded' AND NEW.invoice_id IS NOT NULL AND (
  NOT EXISTS(SELECT 1 FROM platform_subscription_invoices i
    WHERE i.id=NEW.invoice_id AND i.business_id=NEW.business_id
      AND i.period_version=NEW.period_version AND i.status='issued')
  OR NEW.amount_minor + coalesce((SELECT sum(CASE WHEN p.status='recorded' THEN p.amount_minor ELSE -p.amount_minor END)
      FROM platform_subscription_payments p WHERE p.invoice_id=NEW.invoice_id),0)
    > (SELECT i.total_minor FROM platform_subscription_invoices i WHERE i.id=NEW.invoice_id)
)
BEGIN
  SELECT RAISE(ABORT,'platform_payment_invoice_mismatch');
END;

CREATE TRIGGER platform_sub_payment_reversal_guard BEFORE INSERT ON platform_subscription_payments
WHEN NEW.status='reversed' AND NOT EXISTS(
  SELECT 1 FROM platform_subscription_payments p
  WHERE p.id=NEW.reverses_payment_id AND p.business_id=NEW.business_id
    AND p.invoice_id IS NEW.invoice_id AND p.period_version=NEW.period_version
    AND p.amount_minor=NEW.amount_minor AND p.currency=NEW.currency
    AND p.method=NEW.method AND p.reference=NEW.reference AND p.status='recorded'
)
BEGIN
  SELECT RAISE(ABORT,'platform_payment_reversal_mismatch');
END;

CREATE TABLE guest_credential_states (
  business_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK(kind IN ('appointment','queue')),
  visit_id TEXT NOT NULL,
  generation INTEGER NOT NULL DEFAULT 1 CHECK(generation>=1),
  legacy_proof_revoked INTEGER NOT NULL DEFAULT 0 CHECK(legacy_proof_revoked IN (0,1)),
  fully_revoked INTEGER NOT NULL DEFAULT 0 CHECK(fully_revoked IN (0,1)),
  recovery_mode TEXT NOT NULL CHECK(recovery_mode IN ('normal','lost-device','compromised-link','full-revocation','restored')),
  updated_by TEXT,
  updated_at INTEGER NOT NULL CHECK(updated_at>=0),
  PRIMARY KEY(business_id,kind,visit_id),
  FOREIGN KEY(business_id,updated_by) REFERENCES memberships(business_id,user_id)
) STRICT;

ALTER TABLE candidate_guest_access ADD COLUMN credential_generation INTEGER NOT NULL DEFAULT 1 CHECK(credential_generation>=1);
ALTER TABLE candidate_guest_pending_exchanges ADD COLUMN credential_generation INTEGER NOT NULL DEFAULT 1 CHECK(credential_generation>=1);

CREATE TABLE guest_recovery_events_next (
  business_id TEXT NOT NULL,
  id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK(kind IN ('appointment','queue')),
  visit_id TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  verification_method TEXT NOT NULL CHECK(verification_method IN ('in-person-id','branch-reference-check','verified-callback-log')),
  recovery_mode TEXT NOT NULL DEFAULT 'lost-device' CHECK(recovery_mode IN ('lost-device','compromised-link','restored')),
  verification_note TEXT NOT NULL CHECK(length(trim(verification_note)) BETWEEN 5 AND 200),
  status TEXT NOT NULL CHECK(status IN ('issued','consumed','revoked','expired','restored')),
  expires_at INTEGER NOT NULL CHECK(expires_at>=0),
  created_at INTEGER NOT NULL CHECK(created_at>=0),
  PRIMARY KEY(business_id,id),
  FOREIGN KEY(business_id,actor_id) REFERENCES memberships(business_id,user_id)
) STRICT;
INSERT INTO guest_recovery_events_next(business_id,id,kind,visit_id,actor_id,verification_method,recovery_mode,verification_note,status,expires_at,created_at)
  SELECT business_id,id,kind,visit_id,actor_id,verification_method,'lost-device',verification_note,status,expires_at,created_at
  FROM guest_recovery_events;
DROP TABLE guest_recovery_events;
ALTER TABLE guest_recovery_events_next RENAME TO guest_recovery_events;
CREATE INDEX guest_recovery_by_visit ON guest_recovery_events(business_id,kind,visit_id,created_at DESC);

UPDATE foundation_config SET value='42',version=42 WHERE key='schema_version';
