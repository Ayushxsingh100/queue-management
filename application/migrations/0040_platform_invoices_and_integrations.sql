CREATE TABLE platform_subscription_invoices (
  id TEXT PRIMARY KEY NOT NULL,
  business_id TEXT NOT NULL REFERENCES businesses(id),
  invoice_number TEXT NOT NULL UNIQUE,
  period_kind TEXT NOT NULL CHECK(period_kind IN ('commercial','demo')),
  period_version INTEGER NOT NULL CHECK(period_version>0),
  status TEXT NOT NULL CHECK(status IN ('draft','issued','voided')),
  plan_id TEXT NOT NULL,
  plan_name TEXT NOT NULL,
  period_start INTEGER NOT NULL,
  period_end INTEGER NOT NULL CHECK(period_end>period_start),
  subtotal_minor INTEGER NOT NULL CHECK(subtotal_minor BETWEEN 0 AND 100000000),
  discount_minor INTEGER NOT NULL CHECK(discount_minor BETWEEN 0 AND subtotal_minor),
  tax_bps INTEGER NOT NULL CHECK(tax_bps BETWEEN 0 AND 10000),
  tax_minor INTEGER NOT NULL CHECK(tax_minor=((subtotal_minor-discount_minor)*tax_bps+5000)/10000),
  total_minor INTEGER NOT NULL CHECK(total_minor=subtotal_minor-discount_minor+tax_minor AND total_minor<=100000000),
  currency TEXT NOT NULL CHECK(currency='INR'),
  snapshot_json TEXT NOT NULL CHECK(json_valid(snapshot_json) AND length(snapshot_json)<=5000),
  issued_at INTEGER,
  created_by TEXT NOT NULL REFERENCES users(id),
  audit_id TEXT NOT NULL REFERENCES platform_audit(id),
  created_at INTEGER NOT NULL CHECK(created_at>=0),
  CHECK((status='draft' AND issued_at IS NULL) OR (status='issued' AND issued_at IS NOT NULL) OR status='voided')
) STRICT;
CREATE INDEX platform_sub_invoices_by_business ON platform_subscription_invoices(business_id,created_at DESC);

CREATE TRIGGER platform_sub_invoice_issued_immutable BEFORE UPDATE ON platform_subscription_invoices
WHEN OLD.status='issued' AND (
  NEW.business_id<>OLD.business_id OR NEW.invoice_number<>OLD.invoice_number OR NEW.period_kind<>OLD.period_kind
  OR NEW.period_version<>OLD.period_version OR NEW.plan_id<>OLD.plan_id OR NEW.plan_name<>OLD.plan_name
  OR NEW.period_start<>OLD.period_start OR NEW.period_end<>OLD.period_end
  OR NEW.subtotal_minor<>OLD.subtotal_minor OR NEW.discount_minor<>OLD.discount_minor
  OR NEW.tax_bps<>OLD.tax_bps OR NEW.tax_minor<>OLD.tax_minor OR NEW.total_minor<>OLD.total_minor
  OR NEW.snapshot_json<>OLD.snapshot_json OR NEW.issued_at IS NOT OLD.issued_at
  OR NEW.status NOT IN ('issued','voided'))
BEGIN
  SELECT RAISE(ABORT,'platform_invoice_immutable');
END;
CREATE TRIGGER platform_sub_invoice_no_delete BEFORE DELETE ON platform_subscription_invoices
BEGIN SELECT RAISE(ABORT,'platform_immutable'); END;

CREATE TABLE platform_subscription_invoice_events (
  id TEXT PRIMARY KEY NOT NULL,
  invoice_id TEXT NOT NULL REFERENCES platform_subscription_invoices(id),
  version INTEGER NOT NULL CHECK(version>0),
  action TEXT NOT NULL CHECK(action IN ('created','updated','issued','corrected','voided')),
  note TEXT NOT NULL CHECK(length(note) BETWEEN 1 AND 300),
  total_minor INTEGER NOT NULL CHECK(total_minor BETWEEN 0 AND 100000000),
  snapshot_json TEXT NOT NULL CHECK(json_valid(snapshot_json) AND length(snapshot_json)<=5000),
  actor_id TEXT NOT NULL REFERENCES users(id),
  audit_id TEXT NOT NULL REFERENCES platform_audit(id),
  at INTEGER NOT NULL CHECK(at>=0),
  UNIQUE(invoice_id,version)
) STRICT;
CREATE TRIGGER platform_sub_invoice_events_no_update BEFORE UPDATE ON platform_subscription_invoice_events
BEGIN SELECT RAISE(ABORT,'platform_immutable'); END;
CREATE TRIGGER platform_sub_invoice_events_no_delete BEFORE DELETE ON platform_subscription_invoice_events
BEGIN SELECT RAISE(ABORT,'platform_immutable'); END;

CREATE TABLE platform_subscription_payments (
  id TEXT PRIMARY KEY NOT NULL,
  business_id TEXT NOT NULL REFERENCES businesses(id),
  invoice_id TEXT REFERENCES platform_subscription_invoices(id),
  period_version INTEGER NOT NULL CHECK(period_version>0),
  amount_minor INTEGER NOT NULL CHECK(amount_minor BETWEEN 1 AND 100000000),
  currency TEXT NOT NULL CHECK(currency='INR'),
  method TEXT NOT NULL CHECK(method IN ('synthetic-bank','synthetic-upi','waived','trial-credit')),
  reference TEXT NOT NULL CHECK(length(reference) BETWEEN 3 AND 80),
  status TEXT NOT NULL CHECK(status IN ('recorded','reversed')),
  reverses_payment_id TEXT REFERENCES platform_subscription_payments(id),
  recorded_by TEXT NOT NULL REFERENCES users(id),
  audit_id TEXT NOT NULL REFERENCES platform_audit(id),
  recorded_at INTEGER NOT NULL CHECK(recorded_at>=0)
) STRICT;
CREATE INDEX platform_sub_payments_by_business ON platform_subscription_payments(business_id,recorded_at DESC);
CREATE UNIQUE INDEX platform_sub_payment_reversal_once ON platform_subscription_payments(reverses_payment_id)
  WHERE reverses_payment_id IS NOT NULL;
CREATE TRIGGER platform_sub_payments_no_update BEFORE UPDATE ON platform_subscription_payments
BEGIN SELECT RAISE(ABORT,'platform_immutable'); END;
CREATE TRIGGER platform_sub_payments_no_delete BEFORE DELETE ON platform_subscription_payments
BEGIN SELECT RAISE(ABORT,'platform_immutable'); END;

CREATE TABLE platform_integration_policies (
  business_id TEXT PRIMARY KEY NOT NULL REFERENCES businesses(id),
  integrations_enabled INTEGER NOT NULL DEFAULT 1 CHECK(integrations_enabled IN (0,1)),
  allowed_capabilities TEXT NOT NULL DEFAULT '["appointments.read"]' CHECK(json_valid(allowed_capabilities)),
  reason TEXT NOT NULL DEFAULT '' CHECK(length(reason)<=240),
  updated_by TEXT NOT NULL REFERENCES users(id),
  audit_id TEXT NOT NULL REFERENCES platform_audit(id),
  updated_at INTEGER NOT NULL CHECK(updated_at>=0)
) STRICT;

UPDATE foundation_config SET value='40',version=40 WHERE key='schema_version';
