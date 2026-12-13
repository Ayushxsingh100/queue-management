CREATE TABLE finance_invoices (
  business_id TEXT NOT NULL, obligation_id TEXT NOT NULL, command_id TEXT NOT NULL,
  stage TEXT NOT NULL CHECK(stage IN ('draft','issued')),
  number INTEGER CHECK(number BETWEEN 1 AND 1000000000),
  document TEXT NOT NULL CHECK(json_valid(document) AND length(document)<=5000),
  subtotal_minor INTEGER NOT NULL CHECK(subtotal_minor BETWEEN 0 AND 100000000),
  discount_minor INTEGER NOT NULL CHECK(discount_minor BETWEEN 0 AND subtotal_minor),
  tax_bps INTEGER NOT NULL CHECK(tax_bps BETWEEN 0 AND 10000),
  tax_minor INTEGER NOT NULL CHECK(tax_minor=((subtotal_minor-discount_minor)*tax_bps+5000)/10000),
  total_minor INTEGER NOT NULL CHECK(total_minor=subtotal_minor-discount_minor+tax_minor AND total_minor<=100000000),
  at INTEGER NOT NULL,
  PRIMARY KEY(business_id,obligation_id,stage), UNIQUE(business_id,number),
  FOREIGN KEY(business_id,obligation_id) REFERENCES finance_obligations(business_id,id),
  FOREIGN KEY(business_id,command_id) REFERENCES finance_commands(business_id,id),
  CHECK((stage='issued')=(number IS NOT NULL))
) STRICT;
CREATE TRIGGER finance_invoice_append_only_update BEFORE UPDATE ON finance_invoices
BEGIN SELECT RAISE(ABORT,'finance_immutable'); END;
CREATE TRIGGER finance_invoice_append_only_delete BEFORE DELETE ON finance_invoices
BEGIN SELECT RAISE(ABORT,'finance_immutable'); END;
CREATE TRIGGER finance_invoice_issue_scope BEFORE INSERT ON finance_invoices
WHEN NEW.stage='issued' AND NOT EXISTS(
  SELECT 1 FROM finance_invoices i
  WHERE i.business_id=NEW.business_id AND i.obligation_id=NEW.obligation_id AND i.stage='draft'
    AND i.document=NEW.document AND i.subtotal_minor=NEW.subtotal_minor AND i.discount_minor=NEW.discount_minor
    AND i.tax_bps=NEW.tax_bps AND i.tax_minor=NEW.tax_minor AND i.total_minor=NEW.total_minor)
BEGIN SELECT RAISE(ABORT,'finance_invalid_target'); END;

CREATE TABLE platform_plan_versions (
  business_id TEXT NOT NULL, id TEXT NOT NULL, command_id TEXT NOT NULL,
  name TEXT NOT NULL, description TEXT NOT NULL, interval TEXT NOT NULL CHECK(interval IN ('monthly','annual')),
  price_minor INTEGER NOT NULL CHECK(price_minor BETWEEN 0 AND 100000000), trial_days INTEGER NOT NULL CHECK(trial_days BETWEEN 0 AND 90),
  staff_limit INTEGER NOT NULL CHECK(staff_limit BETWEEN 0 AND 1000),
  branch_limit INTEGER NOT NULL CHECK(branch_limit BETWEEN 0 AND 1000),
  service_limit INTEGER NOT NULL CHECK(service_limit BETWEEN 0 AND 1000),
  booking_limit INTEGER NOT NULL CHECK(booking_limit BETWEEN 0 AND 1000),
  queue_feature INTEGER NOT NULL CHECK(queue_feature IN(0,1)),
  analytics_feature INTEGER NOT NULL CHECK(analytics_feature IN(0,1)),
  integration_feature INTEGER NOT NULL CHECK(integration_feature IN(0,1)),
  PRIMARY KEY(business_id,id),
  FOREIGN KEY(business_id,command_id) REFERENCES finance_commands(business_id,id)
) STRICT;
CREATE TABLE platform_subscription_periods (
  business_id TEXT NOT NULL, version INTEGER NOT NULL CHECK(version>0), command_id TEXT NOT NULL,
  plan_id TEXT NOT NULL, proposed_plan_id TEXT, state TEXT NOT NULL CHECK(state IN
    ('trial','active','renewal-pending','grace-period','past-due','suspended','cancelled','expired')),
  period_start INTEGER NOT NULL, period_end INTEGER NOT NULL CHECK(period_end>period_start),
  PRIMARY KEY(business_id,version), UNIQUE(business_id,command_id),
  FOREIGN KEY(business_id,command_id) REFERENCES finance_commands(business_id,id),
  FOREIGN KEY(business_id,plan_id) REFERENCES platform_plan_versions(business_id,id),
  FOREIGN KEY(business_id,proposed_plan_id) REFERENCES platform_plan_versions(business_id,id)
) STRICT;
CREATE TABLE platform_subscription_obligations (
  business_id TEXT NOT NULL, version INTEGER NOT NULL,
  amount_minor INTEGER NOT NULL CHECK(amount_minor BETWEEN 0 AND 100000000),
  currency TEXT NOT NULL CHECK(currency='INR'),
  PRIMARY KEY(business_id,version),
  FOREIGN KEY(business_id,version) REFERENCES platform_subscription_periods(business_id,version)
) STRICT;

CREATE VIEW platform_entitlements AS
SELECT s.business_id,s.version,s.plan_id,s.proposed_plan_id,s.state,s.period_start,s.period_end,
  p.staff_limit,p.branch_limit,p.service_limit,p.booking_limit,p.queue_feature,p.analytics_feature,p.integration_feature,
  CASE WHEN s.period_end<=CAST(unixepoch('subsec')*1000 AS INTEGER)
    THEN CASE s.state WHEN 'trial' THEN 'expired' WHEN 'active' THEN 'renewal-pending'
      WHEN 'grace-period' THEN 'past-due' ELSE s.state END ELSE s.state END AS effective_state,
  s.state IN ('trial','active','grace-period') AND s.period_end>CAST(unixepoch('subsec')*1000 AS INTEGER) AS effective
FROM platform_subscription_periods s JOIN platform_plan_versions p ON p.business_id=s.business_id AND p.id=s.plan_id
WHERE s.version=(SELECT max(v.version) FROM platform_subscription_periods v WHERE v.business_id=s.business_id);

CREATE TRIGGER platform_subscription_version BEFORE INSERT ON platform_subscription_periods
WHEN NEW.version<>coalesce((SELECT max(version)+1 FROM platform_subscription_periods WHERE business_id=NEW.business_id),1)
BEGIN SELECT RAISE(ABORT,'finance_transition'); END;

CREATE TRIGGER platform_subscription_new_obligation AFTER INSERT ON platform_subscription_periods
WHEN NEW.state='active' AND (NEW.version=1 OR NOT EXISTS (
  SELECT 1 FROM platform_subscription_periods old JOIN platform_subscription_obligations due
    ON due.business_id=old.business_id AND due.version=old.version
  WHERE old.business_id=NEW.business_id AND old.period_start=NEW.period_start AND old.plan_id=NEW.plan_id))
BEGIN
  INSERT INTO platform_subscription_obligations SELECT NEW.business_id,NEW.version,price_minor,'INR'
    FROM platform_plan_versions WHERE business_id=NEW.business_id AND id=NEW.plan_id;
END;

CREATE TRIGGER platform_plan_versions_no_update BEFORE UPDATE ON platform_plan_versions
BEGIN SELECT RAISE(ABORT,'finance_immutable'); END;
CREATE TRIGGER platform_plan_versions_no_delete BEFORE DELETE ON platform_plan_versions
BEGIN SELECT RAISE(ABORT,'finance_immutable'); END;
CREATE TRIGGER platform_subscription_periods_no_update BEFORE UPDATE ON platform_subscription_periods
BEGIN SELECT RAISE(ABORT,'finance_immutable'); END;
CREATE TRIGGER platform_subscription_periods_no_delete BEFORE DELETE ON platform_subscription_periods
BEGIN SELECT RAISE(ABORT,'finance_immutable'); END;
CREATE TRIGGER platform_subscription_obligations_no_update BEFORE UPDATE ON platform_subscription_obligations
BEGIN SELECT RAISE(ABORT,'finance_immutable'); END;
CREATE TRIGGER platform_subscription_obligations_no_delete BEFORE DELETE ON platform_subscription_obligations
BEGIN SELECT RAISE(ABORT,'finance_immutable'); END;

CREATE INDEX platform_booking_day ON appointments(business_id,local_day) WHERE status<>'cancelled';

CREATE TRIGGER platform_limit_operation_staff_creation BEFORE INSERT ON operation_staff
WHEN NEW.active=1 AND EXISTS (SELECT 1 FROM platform_entitlements e
 WHERE e.business_id=NEW.business_id AND (NOT e.effective OR e.staff_limit<=(SELECT count(*) FROM (SELECT 1 FROM operation_staff r WHERE r.business_id=NEW.business_id AND r.active=1))))
BEGIN SELECT RAISE(ABORT,'finance_plan_limit'); END;

CREATE TRIGGER platform_limit_operation_staff_activation BEFORE UPDATE OF active ON operation_staff
WHEN NEW.active=1 AND OLD.active=0 AND EXISTS (SELECT 1 FROM platform_entitlements e
 WHERE e.business_id=NEW.business_id AND (NOT e.effective OR e.staff_limit<=(SELECT count(*) FROM (SELECT 1 FROM operation_staff r WHERE r.business_id=NEW.business_id AND r.active=1))))
BEGIN SELECT RAISE(ABORT,'finance_plan_limit'); END;

CREATE TRIGGER platform_limit_operation_branches_creation BEFORE INSERT ON operation_branches
WHEN NEW.active=1 AND EXISTS (SELECT 1 FROM platform_entitlements e
 WHERE e.business_id=NEW.business_id AND (NOT e.effective OR e.branch_limit<=(SELECT count(*) FROM (SELECT 1 FROM operation_branches r WHERE r.business_id=NEW.business_id AND r.active=1))))
BEGIN SELECT RAISE(ABORT,'finance_plan_limit'); END;

CREATE TRIGGER platform_limit_operation_branches_activation BEFORE UPDATE OF active ON operation_branches
WHEN NEW.active=1 AND OLD.active=0 AND EXISTS (SELECT 1 FROM platform_entitlements e
 WHERE e.business_id=NEW.business_id AND (NOT e.effective OR e.branch_limit<=(SELECT count(*) FROM (SELECT 1 FROM operation_branches r WHERE r.business_id=NEW.business_id AND r.active=1))))
BEGIN SELECT RAISE(ABORT,'finance_plan_limit'); END;

CREATE TRIGGER platform_limit_operation_services_creation BEFORE INSERT ON operation_services
WHEN NEW.active=1 AND EXISTS (SELECT 1 FROM platform_entitlements e
 WHERE e.business_id=NEW.business_id AND (NOT e.effective OR e.service_limit<=(SELECT count(*) FROM (SELECT 1 FROM operation_services r WHERE r.business_id=NEW.business_id AND r.active=1))))
BEGIN SELECT RAISE(ABORT,'finance_plan_limit'); END;

CREATE TRIGGER platform_limit_operation_services_activation BEFORE UPDATE OF active ON operation_services
WHEN NEW.active=1 AND OLD.active=0 AND EXISTS (SELECT 1 FROM platform_entitlements e
 WHERE e.business_id=NEW.business_id AND (NOT e.effective OR e.service_limit<=(SELECT count(*) FROM (SELECT 1 FROM operation_services r WHERE r.business_id=NEW.business_id AND r.active=1))))
BEGIN SELECT RAISE(ABORT,'finance_plan_limit'); END;

CREATE TRIGGER platform_limit_appointments_creation BEFORE INSERT ON appointments
WHEN EXISTS (SELECT 1 FROM platform_entitlements e
 WHERE e.business_id=NEW.business_id AND (NOT e.effective OR e.booking_limit<=(SELECT count(*) FROM (SELECT 1 FROM appointments r WHERE r.business_id=NEW.business_id AND r.local_day=NEW.local_day AND r.status<>'cancelled'))))
BEGIN SELECT RAISE(ABORT,'finance_plan_limit'); END;

CREATE TRIGGER platform_limit_queue_entries_creation BEFORE INSERT ON queue_entries
WHEN NEW.source='walk-in' AND EXISTS (SELECT 1 FROM platform_entitlements e
 WHERE e.business_id=NEW.business_id AND (NOT e.effective OR e.queue_feature=0))
BEGIN SELECT RAISE(ABORT,'finance_plan_limit'); END;

UPDATE foundation_config SET value='21', version=21 WHERE key='schema_version';
