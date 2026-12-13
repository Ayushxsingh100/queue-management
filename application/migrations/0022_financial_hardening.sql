DROP TRIGGER finance_attempt_scope;

CREATE TRIGGER finance_attempt_scope BEFORE INSERT ON finance_attempts
WHEN NEW.amount_minor > (SELECT due_minor-settled_minor FROM finance_obligations
    WHERE business_id=NEW.business_id AND id=NEW.obligation_id)
  OR (NEW.method='upi' AND NOT EXISTS(SELECT 1 FROM finance_destinations d WHERE d.business_id=NEW.business_id
    AND d.version=NEW.destination_version AND d.address<>'' AND d.version=(
      SELECT max(version) FROM finance_destinations WHERE business_id=NEW.business_id)))
BEGIN SELECT RAISE(ABORT,'finance_attempt_bound'); END;

CREATE TRIGGER finance_attempt_guest_budget BEFORE INSERT ON finance_attempts
WHEN EXISTS(SELECT 1 FROM finance_commands c WHERE c.business_id=NEW.business_id AND c.id=NEW.id
  AND c.action='customer-claim' AND c.actor_id IS NULL)
BEGIN
  SELECT RAISE(ABORT,'finance_guest_budget') FROM (
    SELECT count(*) AS lifetime,
      coalesce(sum(c.at > fresh.at-3600000),0) AS hourly,
      coalesce(sum(coalesce((SELECT x.state FROM finance_evidence_events x
        WHERE x.business_id=a.business_id AND x.evidence_id=a.id ORDER BY x.version DESC LIMIT 1),'submitted')
        IN ('submitted','under-review')),0) AS pending
    FROM finance_attempts a JOIN finance_commands c ON c.business_id=a.business_id AND c.id=a.id
    JOIN finance_commands fresh ON fresh.business_id=NEW.business_id AND fresh.id=NEW.id
    WHERE a.business_id=NEW.business_id AND a.obligation_id=NEW.obligation_id AND c.action='customer-claim' AND c.actor_id IS NULL
  ) WHERE lifetime>=96 OR hourly>=8 OR pending>=4;
END;

CREATE TRIGGER finance_attempt_merchant_budget BEFORE INSERT ON finance_attempts
WHEN NOT EXISTS(SELECT 1 FROM finance_commands c WHERE c.business_id=NEW.business_id AND c.id=NEW.id
  AND c.action='customer-claim' AND c.actor_id IS NULL)
BEGIN
  SELECT RAISE(ABORT,'finance_attempt_bound') WHERE 256<=(
    SELECT count(*) FROM finance_attempts a JOIN finance_commands c ON c.business_id=a.business_id AND c.id=a.id
    WHERE a.business_id=NEW.business_id AND a.obligation_id=NEW.obligation_id
      AND (c.action<>'customer-claim' OR c.actor_id IS NOT NULL)
  );
END;

CREATE TRIGGER platform_limit_appointments_reallocation BEFORE UPDATE OF local_day,status ON appointments
WHEN NEW.status<>'cancelled' AND (NEW.local_day<>OLD.local_day OR OLD.status='cancelled')
  AND EXISTS (
    SELECT 1 FROM platform_entitlements e WHERE e.business_id=NEW.business_id AND (NOT e.effective OR
      (SELECT count(*) FROM appointments a WHERE a.business_id=NEW.business_id AND a.local_day=NEW.local_day
        AND a.status<>'cancelled' AND a.id<>OLD.id)>=e.booking_limit))
BEGIN SELECT RAISE(ABORT,'finance_plan_limit'); END;

CREATE TABLE finance_posting_attribution(
  business_id TEXT NOT NULL, posting_id TEXT NOT NULL,
  staff_id TEXT, customer_id TEXT, method TEXT CHECK(method IN ('cash','upi','bank')),
  PRIMARY KEY(business_id,posting_id),
  FOREIGN KEY(business_id,posting_id) REFERENCES finance_ledger(business_id,id),
  FOREIGN KEY(business_id,customer_id) REFERENCES crm_customers(business_id,id),
  FOREIGN KEY(business_id,staff_id) REFERENCES operation_staff(business_id,id)
) STRICT;

CREATE TRIGGER finance_attribution_after_posting AFTER INSERT ON finance_ledger
BEGIN
  INSERT INTO finance_posting_attribution
  SELECT NEW.business_id,NEW.id,
    CASE WHEN NEW.reverses_id IS NOT NULL THEN prior.staff_id
      WHEN o.queue_id IS NOT NULL THEN o.staff_id
      WHEN a.status='completed' THEN a.staff_id END,
    CASE WHEN NEW.reverses_id IS NOT NULL THEN prior.customer_id ELSE c.customer_id END,
    CASE WHEN NEW.reverses_id IS NOT NULL THEN prior.method ELSE t.method END
  FROM finance_obligations o
  LEFT JOIN finance_posting_attribution prior ON prior.business_id=NEW.business_id AND prior.posting_id=NEW.reverses_id
  LEFT JOIN appointments a ON a.business_id=o.business_id AND a.id=o.appointment_id
  LEFT JOIN crm_visit_links c ON c.business_id=o.business_id AND c.kind=CASE WHEN o.appointment_id IS NULL THEN 'walk-in' ELSE 'appointment' END
    AND c.visit_id=coalesce(o.appointment_id,o.queue_id)
  LEFT JOIN finance_evidence e ON e.business_id=NEW.business_id AND e.id=NEW.evidence_id
  LEFT JOIN finance_attempts t ON t.business_id=e.business_id AND t.id=e.attempt_id
  WHERE o.business_id=NEW.business_id AND o.id=NEW.obligation_id;
END;
CREATE TRIGGER finance_attribution_no_update BEFORE UPDATE ON finance_posting_attribution
BEGIN SELECT RAISE(ABORT,'finance_immutable'); END;
CREATE TRIGGER finance_attribution_no_delete BEFORE DELETE ON finance_posting_attribution
BEGIN SELECT RAISE(ABORT,'finance_immutable'); END;

-- Historical postings had no reliable staff or CRM snapshot. Recover only immutable method evidence.
INSERT INTO finance_posting_attribution
SELECT l.business_id,l.id,NULL,NULL,t.method
FROM finance_ledger l
LEFT JOIN finance_ledger original ON original.business_id=l.business_id AND original.id=l.reverses_id
LEFT JOIN finance_evidence e ON e.business_id=l.business_id AND e.id=coalesce(l.evidence_id,original.evidence_id)
LEFT JOIN finance_attempts t ON t.business_id=e.business_id AND t.id=e.attempt_id;

UPDATE foundation_config SET value='22',version=22 WHERE key='schema_version';
