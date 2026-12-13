-- Registration and activation share one policy. Existing active tenants are grandfathered.
CREATE TRIGGER platform_pilot_activation BEFORE UPDATE OF status ON businesses
WHEN OLD.status<>'active' AND NEW.status='active'
  AND EXISTS(SELECT 1 FROM platform_pilot_policy p WHERE p.singleton=1 AND
    (p.open=0 OR (SELECT count(*) FROM businesses WHERE status='active')>=p.max_active))
BEGIN SELECT RAISE(ABORT,'platform_admission_limit'); END;

-- Preserve historical plans and periods. Prior demo enrolment never crosses an upgrade or restore.
DELETE FROM platform_demo_allowlist;

DROP VIEW platform_entitlements;
CREATE VIEW platform_entitlements AS
SELECT s.business_id,s.version,s.plan_id,s.proposed_plan_id,s.state,s.period_start,s.period_end,
  CASE WHEN d.business_id IS NOT NULL THEN p.staff_limit ELSE 0 END AS staff_limit,
  CASE WHEN d.business_id IS NOT NULL THEN p.branch_limit ELSE 0 END AS branch_limit,
  CASE WHEN d.business_id IS NOT NULL THEN p.service_limit ELSE 0 END AS service_limit,
  CASE WHEN d.business_id IS NOT NULL THEN p.booking_limit ELSE 0 END AS booking_limit,
  CASE WHEN d.business_id IS NOT NULL THEN p.queue_feature ELSE 0 END AS queue_feature,
  CASE WHEN d.business_id IS NOT NULL THEN p.analytics_feature ELSE 0 END AS analytics_feature,
  CASE WHEN d.business_id IS NOT NULL THEN p.integration_feature ELSE 0 END AS integration_feature,
  CASE WHEN d.business_id IS NULL THEN 'legacy-disabled' WHEN s.period_end<=CAST(unixepoch('subsec')*1000 AS INTEGER)
    THEN CASE s.state WHEN 'trial' THEN 'expired' WHEN 'active' THEN 'renewal-pending'
      WHEN 'grace-period' THEN 'past-due' ELSE s.state END ELSE s.state END AS effective_state,
  d.business_id IS NOT NULL AND s.state IN ('trial','active','grace-period') AND s.period_end>CAST(unixepoch('subsec')*1000 AS INTEGER) AS effective
FROM platform_subscription_periods s JOIN platform_plan_versions p ON p.business_id=s.business_id AND p.id=s.plan_id
LEFT JOIN platform_demo_allowlist d ON d.business_id=s.business_id
WHERE s.version=(SELECT max(v.version) FROM platform_subscription_periods v WHERE v.business_id=s.business_id)
  AND NOT EXISTS(SELECT 1 FROM commercial_access_periods c WHERE c.business_id=s.business_id)
UNION ALL
SELECT c.business_id,c.version,c.plan_id,NULL,c.mode,c.period_start,c.period_end,
  p.staff_limit,p.branch_limit,p.service_limit,p.booking_limit,p.queue_feature,p.analytics_feature,p.integration_feature,
  CASE WHEN c.mode<>'suspended' AND c.period_end<=CAST(unixepoch('subsec')*1000 AS INTEGER) THEN 'expired' ELSE c.mode END,
  c.mode<>'suspended' AND c.period_end>CAST(unixepoch('subsec')*1000 AS INTEGER)
FROM commercial_access_periods c JOIN commercial_plans p ON p.plan_id=c.plan_id AND p.version=c.plan_version
WHERE c.version=(SELECT max(v.version) FROM commercial_access_periods v WHERE v.business_id=c.business_id);

UPDATE foundation_config SET value='27',version=27 WHERE key='schema_version';
