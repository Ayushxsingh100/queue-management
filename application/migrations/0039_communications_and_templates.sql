CREATE TABLE communication_settings (
  business_id TEXT PRIMARY KEY NOT NULL REFERENCES businesses(id),
  upcoming_turn_threshold INTEGER NOT NULL DEFAULT 2 CHECK(upcoming_turn_threshold BETWEEN 1 AND 10),
  followup_enabled INTEGER NOT NULL DEFAULT 0 CHECK(followup_enabled IN (0,1)),
  followup_delay_minutes INTEGER NOT NULL DEFAULT 60 CHECK(followup_delay_minutes BETWEEN 5 AND 10080),
  followup_message TEXT NOT NULL DEFAULT '' CHECK(length(followup_message)<=280),
  updated_at INTEGER NOT NULL CHECK(updated_at>=0)
) STRICT;

CREATE TABLE communication_template_revisions (
  business_id TEXT NOT NULL REFERENCES businesses(id),
  channel TEXT NOT NULL CHECK(channel IN ('in-app','email')),
  event_type TEXT NOT NULL,
  version INTEGER NOT NULL CHECK(version>0),
  subject TEXT NOT NULL CHECK(length(subject)<=140),
  body TEXT NOT NULL CHECK(length(body) BETWEEN 1 AND 1000),
  actor_id TEXT NOT NULL,
  created_at INTEGER NOT NULL CHECK(created_at>=0),
  PRIMARY KEY(business_id,channel,event_type,version),
  FOREIGN KEY(business_id,actor_id) REFERENCES memberships(business_id,user_id)
) STRICT;
CREATE TRIGGER communication_template_revisions_no_update BEFORE UPDATE ON communication_template_revisions
BEGIN SELECT RAISE(ABORT,'communication_template_immutable'); END;
CREATE TRIGGER communication_template_revisions_no_delete BEFORE DELETE ON communication_template_revisions
BEGIN SELECT RAISE(ABORT,'communication_template_immutable'); END;

CREATE TABLE communication_templates (
  business_id TEXT NOT NULL REFERENCES businesses(id),
  channel TEXT NOT NULL CHECK(channel IN ('in-app','email')),
  event_type TEXT NOT NULL,
  active_version INTEGER NOT NULL CHECK(active_version>0),
  updated_at INTEGER NOT NULL CHECK(updated_at>=0),
  PRIMARY KEY(business_id,channel,event_type),
  FOREIGN KEY(business_id,channel,event_type,active_version)
    REFERENCES communication_template_revisions(business_id,channel,event_type,version)
) STRICT;

ALTER TABLE crm_customers ADD COLUMN preferred_staff_id TEXT;
ALTER TABLE crm_customers ADD COLUMN preferred_service_id TEXT;

CREATE TABLE communication_outbox_next (
  business_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  visit_id TEXT NOT NULL,
  origin TEXT NOT NULL,
  event TEXT NOT NULL CHECK(event IN ('booking_requested','booking_confirmed','booking_rescheduled','booking_cancelled',
    'appointment_reminder','appointment_check_in','token_generated','upcoming_turn','turn_called','queue_paused',
    'queue_delayed','visit_completed','queue_cancelled','post_service_followup',
    'payment_claim_submitted','payment_reconciled','payment_claim_rejected','payment_balance_due',
    'refund_requested','refund_completed')),
  appointment_version INTEGER,
  due_at INTEGER NOT NULL CHECK(due_at >= 0),
  created_at INTEGER NOT NULL CHECK(created_at >= 0),
  recorded_at INTEGER,
  attempts INTEGER NOT NULL DEFAULT 0 CHECK(attempts BETWEEN 0 AND 3),
  state TEXT NOT NULL DEFAULT 'pending' CHECK(state IN ('pending','recorded','suppressed','stale','failed')),
  PRIMARY KEY(business_id,kind,visit_id,origin,event),
  FOREIGN KEY(business_id,kind,visit_id) REFERENCES communication_preferences(business_id,kind,visit_id),
  CHECK((state='recorded')=(recorded_at IS NOT NULL))
) STRICT;
INSERT INTO communication_outbox_next SELECT * FROM communication_outbox;
DROP TRIGGER IF EXISTS communication_appointment_event;
DROP TRIGGER IF EXISTS communication_queue_event;
DROP TABLE communication_outbox;
ALTER TABLE communication_outbox_next RENAME TO communication_outbox;
CREATE INDEX communication_due ON communication_outbox(business_id,due_at) WHERE state='pending';
CREATE INDEX communication_recent ON communication_outbox(business_id,created_at DESC);

CREATE TRIGGER communication_appointment_event AFTER INSERT ON appointment_events
BEGIN
  INSERT INTO communication_outbox(business_id,kind,visit_id,origin,event,due_at,created_at)
  SELECT NEW.business_id,'appointment',NEW.appointment_id,'appointment:'||NEW.version,
    CASE
      WHEN NEW.status='cancelled' THEN 'booking_cancelled'
      WHEN NEW.status='checked-in' THEN 'appointment_check_in'
      WHEN NEW.status='completed' THEN 'visit_completed'
      WHEN NEW.version=1 AND NEW.status='pending' THEN 'booking_requested'
      WHEN prior.status=NEW.status THEN 'booking_rescheduled'
      WHEN NEW.status='confirmed' THEN 'booking_confirmed'
    END, NEW.at,NEW.at
  FROM communication_preferences p
  LEFT JOIN appointment_events prior ON prior.business_id=NEW.business_id AND prior.appointment_id=NEW.appointment_id
    AND prior.version=NEW.version-1
  WHERE p.business_id=NEW.business_id AND p.kind='appointment' AND p.visit_id=NEW.appointment_id AND p.enabled=1
    AND (NEW.status IN ('confirmed','cancelled','checked-in','completed')
      OR (NEW.status='pending' AND (NEW.version=1 OR prior.status='pending')))
  ON CONFLICT DO NOTHING;

  INSERT INTO communication_outbox(business_id,kind,visit_id,origin,event,appointment_version,due_at,created_at)
  SELECT NEW.business_id,'appointment',NEW.appointment_id,'appointment:'||NEW.version,
    'appointment_reminder',NEW.version,max(NEW.at,a.starts_at-3600000),NEW.at
  FROM communication_preferences p
  JOIN appointments a ON a.business_id=p.business_id AND a.id=p.appointment_id
  WHERE p.business_id=NEW.business_id AND p.kind='appointment' AND p.visit_id=NEW.appointment_id AND p.enabled=1
    AND NEW.status='confirmed' AND a.starts_at>NEW.at+900000
  ON CONFLICT DO NOTHING;

  INSERT INTO communication_outbox(business_id,kind,visit_id,origin,event,due_at,created_at)
  SELECT NEW.business_id,'appointment',NEW.appointment_id,'followup:'||NEW.appointment_id,
    'post_service_followup',NEW.at+(s.followup_delay_minutes*60000),NEW.at
  FROM communication_preferences p
  JOIN communication_settings s ON s.business_id=p.business_id AND s.followup_enabled=1
  WHERE p.business_id=NEW.business_id AND p.kind='appointment' AND p.visit_id=NEW.appointment_id AND p.enabled=1
    AND NEW.status='completed'
  ON CONFLICT DO NOTHING;
END;

CREATE TRIGGER communication_queue_event AFTER INSERT ON queue_events
BEGIN
  INSERT INTO communication_outbox(business_id,kind,visit_id,origin,event,due_at,created_at)
  SELECT NEW.business_id,p.kind,p.visit_id,'queue:'||NEW.lane_id||':'||NEW.epoch||':'||NEW.event_version,
    CASE NEW.kind
      WHEN 'entry.joined' THEN 'token_generated'
      WHEN 'entry.called' THEN 'turn_called'
      WHEN 'entry.completed' THEN 'visit_completed'
      WHEN 'entry.cancelled' THEN 'queue_cancelled'
    END,NEW.at,NEW.at
  FROM queue_entries e
  JOIN communication_preferences p ON p.business_id=e.business_id AND p.enabled=1
    AND p.kind=CASE WHEN e.appointment_id IS NULL THEN 'walk-in' ELSE 'appointment' END
    AND p.visit_id=coalesce(e.appointment_id,e.id)
  WHERE e.business_id=NEW.business_id AND e.id=NEW.entry_id
    AND (NEW.kind IN ('entry.joined','entry.called') OR (e.source='walk-in' AND NEW.kind IN ('entry.completed','entry.cancelled')))
  ON CONFLICT DO NOTHING;

  INSERT INTO communication_outbox(business_id,kind,visit_id,origin,event,due_at,created_at)
  SELECT NEW.business_id,'walk-in',e.id,'followup:'||e.id,'post_service_followup',
    NEW.at+(s.followup_delay_minutes*60000),NEW.at
  FROM queue_entries e
  JOIN communication_preferences p ON p.business_id=e.business_id AND p.kind='walk-in' AND p.visit_id=e.id AND p.enabled=1
  JOIN communication_settings s ON s.business_id=e.business_id AND s.followup_enabled=1
  WHERE e.business_id=NEW.business_id AND e.id=NEW.entry_id AND e.source='walk-in' AND NEW.kind='entry.completed'
  ON CONFLICT DO NOTHING;

  INSERT INTO communication_fanout(business_id,lane_id,epoch,event_version,event,event_at)
  SELECT NEW.business_id,NEW.lane_id,NEW.epoch,NEW.event_version,
    CASE NEW.kind WHEN 'lane.updated' THEN 'queue_paused' ELSE 'queue_delayed' END,NEW.at
  FROM queue_lanes q LEFT JOIN queue_waiting_displays d ON d.business_id=q.business_id AND d.lane_id=q.id
  WHERE q.business_id=NEW.business_id AND q.id=NEW.lane_id
    AND ((NEW.kind='lane.updated' AND q.status='paused')
      OR (NEW.kind='display.updated' AND d.enabled=1 AND d.delay_minutes IS NOT NULL));
END;

CREATE TRIGGER communication_payment_claim AFTER INSERT ON finance_evidence
WHEN NEW.source='customer-claim'
BEGIN
  INSERT INTO communication_outbox(business_id,kind,visit_id,origin,event,due_at,created_at)
  SELECT o.business_id,CASE WHEN o.appointment_id IS NOT NULL THEN 'appointment' ELSE 'walk-in' END,
    coalesce(o.appointment_id,o.queue_id),'finance:'||NEW.id,'payment_claim_submitted',c.at,c.at
  FROM finance_attempts a
  JOIN finance_obligations o ON o.business_id=a.business_id AND o.id=a.obligation_id
  JOIN finance_commands c ON c.business_id=NEW.business_id AND c.id=NEW.id
  JOIN communication_preferences p ON p.business_id=o.business_id
    AND p.kind=CASE WHEN o.appointment_id IS NOT NULL THEN 'appointment' ELSE 'walk-in' END
    AND p.visit_id=coalesce(o.appointment_id,o.queue_id) AND p.enabled=1
  WHERE a.business_id=NEW.business_id AND a.id=NEW.attempt_id
  ON CONFLICT DO NOTHING;
END;

CREATE TRIGGER communication_payment_review AFTER INSERT ON finance_evidence_events
WHEN NEW.state IN ('merchant-acknowledged','rejected','disputed')
BEGIN
  INSERT INTO communication_outbox(business_id,kind,visit_id,origin,event,due_at,created_at)
  SELECT o.business_id,CASE WHEN o.appointment_id IS NOT NULL THEN 'appointment' ELSE 'walk-in' END,
    coalesce(o.appointment_id,o.queue_id),'finance-review:'||NEW.id,
    CASE WHEN NEW.state='merchant-acknowledged' THEN 'payment_reconciled' ELSE 'payment_claim_rejected' END,c.at,c.at
  FROM finance_evidence e
  JOIN finance_attempts a ON a.business_id=e.business_id AND a.id=e.attempt_id
  JOIN finance_obligations o ON o.business_id=a.business_id AND o.id=a.obligation_id
  JOIN finance_commands c ON c.business_id=NEW.business_id AND c.id=NEW.id
  JOIN communication_preferences p ON p.business_id=o.business_id
    AND p.kind=CASE WHEN o.appointment_id IS NOT NULL THEN 'appointment' ELSE 'walk-in' END
    AND p.visit_id=coalesce(o.appointment_id,o.queue_id) AND p.enabled=1
  WHERE e.business_id=NEW.business_id AND e.id=NEW.evidence_id
  ON CONFLICT DO NOTHING;
END;

CREATE TRIGGER communication_refund_requested AFTER INSERT ON finance_refunds
BEGIN
  INSERT INTO communication_outbox(business_id,kind,visit_id,origin,event,due_at,created_at)
  SELECT o.business_id,CASE WHEN o.appointment_id IS NOT NULL THEN 'appointment' ELSE 'walk-in' END,
    coalesce(o.appointment_id,o.queue_id),'refund-req:'||NEW.id,'refund_requested',c.at,c.at
  FROM finance_obligations o
  JOIN finance_commands c ON c.business_id=NEW.business_id AND c.id=NEW.id
  JOIN communication_preferences p ON p.business_id=o.business_id
    AND p.kind=CASE WHEN o.appointment_id IS NOT NULL THEN 'appointment' ELSE 'walk-in' END
    AND p.visit_id=coalesce(o.appointment_id,o.queue_id) AND p.enabled=1
  WHERE o.business_id=NEW.business_id AND o.id=NEW.obligation_id
  ON CONFLICT DO NOTHING;
END;

CREATE TRIGGER communication_refund_completed AFTER INSERT ON finance_refund_events
WHEN NEW.state='merchant-recorded'
BEGIN
  INSERT INTO communication_outbox(business_id,kind,visit_id,origin,event,due_at,created_at)
  SELECT o.business_id,CASE WHEN o.appointment_id IS NOT NULL THEN 'appointment' ELSE 'walk-in' END,
    coalesce(o.appointment_id,o.queue_id),'refund-done:'||NEW.id,'refund_completed',c.at,c.at
  FROM finance_refunds r
  JOIN finance_obligations o ON o.business_id=r.business_id AND o.id=r.obligation_id
  JOIN finance_commands c ON c.business_id=NEW.business_id AND c.id=NEW.id
  JOIN communication_preferences p ON p.business_id=o.business_id
    AND p.kind=CASE WHEN o.appointment_id IS NOT NULL THEN 'appointment' ELSE 'walk-in' END
    AND p.visit_id=coalesce(o.appointment_id,o.queue_id) AND p.enabled=1
  WHERE r.business_id=NEW.business_id AND r.id=NEW.refund_id
  ON CONFLICT DO NOTHING;
END;

UPDATE foundation_config SET value='39',version=39 WHERE key='schema_version';
