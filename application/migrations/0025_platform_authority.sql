CREATE TABLE platform_authorities(
  user_id TEXT PRIMARY KEY NOT NULL REFERENCES users(id),
  role TEXT NOT NULL CHECK(role IN ('operator','auditor')),
  granted_at INTEGER NOT NULL,
  revoked_at INTEGER
) STRICT;
CREATE TABLE platform_audit(
  id TEXT PRIMARY KEY NOT NULL,
  actor_id TEXT NOT NULL REFERENCES users(id),
  business_id TEXT REFERENCES businesses(id),
  action TEXT NOT NULL, reason TEXT NOT NULL, at INTEGER NOT NULL
) STRICT;
CREATE INDEX platform_audit_recent ON platform_audit(at DESC,id);
CREATE TRIGGER platform_audit_immutable_update BEFORE UPDATE ON platform_audit
BEGIN SELECT RAISE(ABORT,'platform_immutable'); END;
CREATE TRIGGER platform_audit_immutable_delete BEFORE DELETE ON platform_audit
BEGIN SELECT RAISE(ABORT,'platform_immutable'); END;
CREATE TABLE platform_bootstrap(
  singleton INTEGER PRIMARY KEY CHECK(singleton=1),
  audit_id TEXT NOT NULL UNIQUE REFERENCES platform_audit(id)
) STRICT;
CREATE TRIGGER platform_bootstrap_immutable BEFORE DELETE ON platform_bootstrap
BEGIN SELECT RAISE(ABORT,'platform_immutable'); END;

CREATE TABLE platform_business_review(
  business_id TEXT PRIMARY KEY NOT NULL REFERENCES businesses(id), approved INTEGER NOT NULL CHECK(approved=1),
  audit_id TEXT NOT NULL REFERENCES platform_audit(id)
) STRICT;
CREATE TABLE platform_public_holds(
  business_id TEXT PRIMARY KEY NOT NULL REFERENCES businesses(id),
  audit_id TEXT NOT NULL REFERENCES platform_audit(id)
) STRICT;
CREATE TRIGGER platform_public_hold BEFORE UPDATE OF published ON business_profiles
WHEN NEW.published=1 AND EXISTS(SELECT 1 FROM platform_public_holds WHERE business_id=NEW.business_id)
BEGIN SELECT RAISE(ABORT,'platform_public_hold'); END;
CREATE TABLE platform_pilot_policy(
  singleton INTEGER PRIMARY KEY CHECK(singleton=1),
  open INTEGER NOT NULL CHECK(open IN(0,1)),
  max_active INTEGER NOT NULL CHECK(max_active BETWEEN 0 AND 5),
  audit_id TEXT NOT NULL REFERENCES platform_audit(id)
) STRICT;
CREATE TRIGGER platform_pilot_admission BEFORE INSERT ON businesses
WHEN EXISTS(SELECT 1 FROM platform_pilot_policy p WHERE p.singleton=1 AND
  (p.open=0 OR (SELECT count(*) FROM businesses WHERE status='active')>=p.max_active))
BEGIN SELECT RAISE(ABORT,'platform_admission_limit'); END;

CREATE TABLE platform_announcements(
  id TEXT PRIMARY KEY NOT NULL REFERENCES platform_audit(id),
  message TEXT NOT NULL CHECK(length(message) BETWEEN 1 AND 400)
) STRICT;
CREATE TABLE platform_support(
  id TEXT PRIMARY KEY NOT NULL REFERENCES platform_audit(id),
  business_id TEXT NOT NULL REFERENCES businesses(id),
  category TEXT NOT NULL CHECK(category IN ('onboarding','operations','integration')),
  status TEXT NOT NULL CHECK(status IN ('open','closed'))
) STRICT;

CREATE TABLE commercial_plans(
  plan_id TEXT NOT NULL,
  version INTEGER NOT NULL CHECK(version>0),
  name TEXT NOT NULL CHECK(length(name) BETWEEN 3 AND 65),
  description TEXT NOT NULL CHECK(length(description) BETWEEN 3 AND 240),
  interval TEXT NOT NULL CHECK(interval IN ('monthly','annual')),
  price_minor INTEGER NOT NULL CHECK(price_minor BETWEEN 0 AND 100000000),
  trial_days INTEGER NOT NULL CHECK(trial_days BETWEEN 0 AND 90),
  staff_limit INTEGER NOT NULL CHECK(staff_limit BETWEEN 0 AND 1000),
  branch_limit INTEGER NOT NULL CHECK(branch_limit BETWEEN 0 AND 1000),
  service_limit INTEGER NOT NULL CHECK(service_limit BETWEEN 0 AND 1000),
  booking_limit INTEGER NOT NULL CHECK(booking_limit BETWEEN 0 AND 1000),
  queue_feature INTEGER NOT NULL CHECK(queue_feature IN(0,1)),
  analytics_feature INTEGER NOT NULL CHECK(analytics_feature IN(0,1)),
  integration_feature INTEGER NOT NULL CHECK(integration_feature IN(0,1)),
  audit_id TEXT NOT NULL REFERENCES platform_audit(id),
  PRIMARY KEY(plan_id,version)
) STRICT;
CREATE TABLE commercial_plan_events(
  plan_id TEXT NOT NULL,version INTEGER NOT NULL,
  state TEXT NOT NULL CHECK(state IN ('published','retired')),
  audit_id TEXT PRIMARY KEY NOT NULL REFERENCES platform_audit(id),
  UNIQUE(plan_id,version,state),
  FOREIGN KEY(plan_id,version) REFERENCES commercial_plans(plan_id,version)
) STRICT;
CREATE VIEW commercial_catalog AS SELECT p.*,
  CASE WHEN EXISTS(SELECT 1 FROM commercial_plan_events e WHERE e.plan_id=p.plan_id AND e.version=p.version AND e.state='retired')
    THEN 'retired'
    WHEN EXISTS(SELECT 1 FROM commercial_plan_events e WHERE e.plan_id=p.plan_id AND e.version=p.version AND e.state='published')
    THEN 'published' ELSE 'draft' END AS state
FROM commercial_plans p;

CREATE TABLE commercial_requests(
  id TEXT PRIMARY KEY NOT NULL,
  business_id TEXT NOT NULL,
  plan_id TEXT NOT NULL,plan_version INTEGER NOT NULL,
  state TEXT NOT NULL DEFAULT 'requested' CHECK(state IN ('requested','approved','rejected')),
  FOREIGN KEY(business_id) REFERENCES businesses(id),
  FOREIGN KEY(business_id,id) REFERENCES finance_commands(business_id,id),
  FOREIGN KEY(plan_id,plan_version) REFERENCES commercial_plans(plan_id,version),
  UNIQUE(business_id,id)
) STRICT;
CREATE UNIQUE INDEX commercial_open_request ON commercial_requests(business_id) WHERE state='requested';
CREATE TABLE commercial_access_periods(
  business_id TEXT NOT NULL REFERENCES businesses(id), version INTEGER NOT NULL CHECK(version>0),
  request_id TEXT, plan_id TEXT NOT NULL,plan_version INTEGER NOT NULL,
  mode TEXT NOT NULL CHECK(mode IN ('trial','complimentary','suspended')),
  period_start INTEGER NOT NULL,period_end INTEGER NOT NULL CHECK(period_end>period_start),
  audit_id TEXT NOT NULL UNIQUE REFERENCES platform_audit(id),
  PRIMARY KEY(business_id,version),
  FOREIGN KEY(business_id,request_id) REFERENCES commercial_requests(business_id,id),
  FOREIGN KEY(plan_id,plan_version) REFERENCES commercial_plans(plan_id,version)
) STRICT;
CREATE UNIQUE INDEX commercial_one_trial ON commercial_access_periods(business_id) WHERE mode='trial';
CREATE TABLE commercial_subscription_obligations(
  business_id TEXT NOT NULL,period_version INTEGER NOT NULL,
  amount_minor INTEGER NOT NULL CHECK(amount_minor BETWEEN 0 AND 100000000),
  currency TEXT NOT NULL CHECK(currency='INR'),
  settlement TEXT NOT NULL CHECK(settlement IN ('waived','trial')),
  PRIMARY KEY(business_id,period_version),
  FOREIGN KEY(business_id,period_version) REFERENCES commercial_access_periods(business_id,version)
) STRICT;
CREATE TRIGGER commercial_period_obligation AFTER INSERT ON commercial_access_periods WHEN NEW.mode<>'suspended'
BEGIN
  INSERT INTO commercial_subscription_obligations VALUES(NEW.business_id,NEW.version,0,'INR',
    CASE WHEN NEW.mode='trial' THEN 'trial' ELSE 'waived' END);
END;

-- Tenant-created historical demo periods remain inspectable. New demo writes require isolated test enrolment.
CREATE TABLE platform_demo_allowlist(business_id TEXT PRIMARY KEY NOT NULL REFERENCES businesses(id)) STRICT;

UPDATE foundation_config SET value='25',version=25 WHERE key='schema_version';

CREATE TRIGGER commercial_plans_no_update BEFORE UPDATE ON commercial_plans
BEGIN SELECT RAISE(ABORT,'platform_immutable'); END;
CREATE TRIGGER commercial_plans_no_delete BEFORE DELETE ON commercial_plans
BEGIN SELECT RAISE(ABORT,'platform_immutable'); END;
CREATE TRIGGER commercial_plan_events_no_update BEFORE UPDATE ON commercial_plan_events
BEGIN SELECT RAISE(ABORT,'platform_immutable'); END;
CREATE TRIGGER commercial_plan_events_no_delete BEFORE DELETE ON commercial_plan_events
BEGIN SELECT RAISE(ABORT,'platform_immutable'); END;
CREATE TRIGGER commercial_access_periods_no_update BEFORE UPDATE ON commercial_access_periods
BEGIN SELECT RAISE(ABORT,'platform_immutable'); END;
CREATE TRIGGER commercial_access_periods_no_delete BEFORE DELETE ON commercial_access_periods
BEGIN SELECT RAISE(ABORT,'platform_immutable'); END;
CREATE TRIGGER commercial_subscription_obligations_no_update BEFORE UPDATE ON commercial_subscription_obligations
BEGIN SELECT RAISE(ABORT,'platform_immutable'); END;
CREATE TRIGGER commercial_subscription_obligations_no_delete BEFORE DELETE ON commercial_subscription_obligations
BEGIN SELECT RAISE(ABORT,'platform_immutable'); END;

DROP VIEW platform_entitlements;
CREATE VIEW platform_entitlements AS
SELECT s.business_id,s.version,s.plan_id,s.proposed_plan_id,s.state,s.period_start,s.period_end,
  p.staff_limit,p.branch_limit,p.service_limit,p.booking_limit,p.queue_feature,p.analytics_feature,p.integration_feature,
  CASE WHEN s.period_end<=CAST(unixepoch('subsec')*1000 AS INTEGER)
    THEN CASE s.state WHEN 'trial' THEN 'expired' WHEN 'active' THEN 'renewal-pending'
      WHEN 'grace-period' THEN 'past-due' ELSE s.state END ELSE s.state END AS effective_state,
  s.state IN ('trial','active','grace-period') AND s.period_end>CAST(unixepoch('subsec')*1000 AS INTEGER) AS effective
FROM platform_subscription_periods s JOIN platform_plan_versions p ON p.business_id=s.business_id AND p.id=s.plan_id
WHERE s.version=(SELECT max(v.version) FROM platform_subscription_periods v WHERE v.business_id=s.business_id)
  AND NOT EXISTS(SELECT 1 FROM commercial_access_periods c WHERE c.business_id=s.business_id)
UNION ALL
SELECT c.business_id,c.version,c.plan_id,NULL,c.mode,c.period_start,c.period_end,
  p.staff_limit,p.branch_limit,p.service_limit,p.booking_limit,p.queue_feature,p.analytics_feature,p.integration_feature,
  CASE WHEN c.mode<>'suspended' AND c.period_end<=CAST(unixepoch('subsec')*1000 AS INTEGER) THEN 'expired' ELSE c.mode END,
  c.mode<>'suspended' AND c.period_end>CAST(unixepoch('subsec')*1000 AS INTEGER)
FROM commercial_access_periods c JOIN commercial_plans p ON p.plan_id=c.plan_id AND p.version=c.plan_version
WHERE c.version=(SELECT max(v.version) FROM commercial_access_periods v WHERE v.business_id=c.business_id);
