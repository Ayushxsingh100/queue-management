CREATE TABLE business_industry_template(
  business_id TEXT PRIMARY KEY NOT NULL REFERENCES businesses(id),
  template_id TEXT NOT NULL,
  version INTEGER NOT NULL CHECK(version>0)
) STRICT;
CREATE TABLE integration_credentials(
  business_id TEXT NOT NULL REFERENCES businesses(id),id TEXT NOT NULL,
  digest TEXT NOT NULL UNIQUE CHECK(length(digest)=43),
  capability TEXT NOT NULL CHECK(capability='appointments.read'),
  expires_at INTEGER NOT NULL, revoked_at INTEGER,
  PRIMARY KEY(business_id,id),UNIQUE(id)
) STRICT;
CREATE TABLE local_webhook_endpoints(
  business_id TEXT PRIMARY KEY NOT NULL REFERENCES businesses(id),
  mode TEXT NOT NULL CHECK(mode IN ('mock-accept','mock-retry','disabled')),
  generation INTEGER NOT NULL CHECK(generation>0)
) STRICT;
CREATE TABLE integration_event_outbox(
  business_id TEXT NOT NULL REFERENCES local_webhook_endpoints(business_id),
  id TEXT NOT NULL,
  generation INTEGER NOT NULL,
  body TEXT NOT NULL CHECK(json_valid(body) AND length(body)<1800),
  created_at INTEGER NOT NULL,
  due_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0 CHECK(attempts BETWEEN 0 AND 3),
  status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','delivered','failed','expired')),
  lease TEXT,lease_until INTEGER,
  PRIMARY KEY(business_id,id)
) STRICT;
CREATE INDEX integration_outbox_due ON integration_event_outbox(business_id,due_at,id) WHERE status='pending';
CREATE TABLE integration_delivery_log(
  business_id TEXT NOT NULL,event_id TEXT NOT NULL,attempt INTEGER NOT NULL,at INTEGER NOT NULL,
  outcome TEXT NOT NULL CHECK(outcome IN ('accepted','retry','permanent-failure')),
  PRIMARY KEY(business_id,event_id,attempt),
  FOREIGN KEY(business_id,event_id) REFERENCES integration_event_outbox(business_id,id)
) STRICT;

CREATE TRIGGER integrations_appointment_event AFTER INSERT ON appointment_events
WHEN NEW.version=1 OR NEW.status IN ('confirmed','cancelled')
BEGIN
  INSERT INTO integration_event_outbox(business_id,id,generation,body,created_at,due_at,expires_at)
  SELECT NEW.business_id,'appointment:'||NEW.appointment_id||':'||NEW.version,w.generation,
    json_object('version',1,'type','appointment.'||CASE WHEN NEW.version=1 THEN 'created' ELSE NEW.status END,
      'appointmentId',NEW.appointment_id,'appointmentVersion',NEW.version),
    NEW.at,NEW.at,NEW.at+86400000 FROM local_webhook_endpoints w
  WHERE w.business_id=NEW.business_id AND w.mode<>'disabled';
END;

CREATE TRIGGER integrations_appointment_move AFTER UPDATE OF starts_at ON appointments WHEN NEW.starts_at<>OLD.starts_at
BEGIN
  INSERT INTO integration_event_outbox(business_id,id,generation,body,created_at,due_at,expires_at)
  SELECT NEW.business_id,'move:'||NEW.id||':'||NEW.version,w.generation,json_object('version',1,'type','appointment.rescheduled',
    'appointmentId',NEW.id,'appointmentVersion',NEW.version),unixepoch()*1000,unixepoch()*1000,unixepoch()*1000+86400000
  FROM local_webhook_endpoints w WHERE w.business_id=NEW.business_id AND w.mode<>'disabled';
END;
CREATE TRIGGER integrations_queue_event AFTER INSERT ON queue_events
WHEN NEW.entry_id IS NOT NULL
BEGIN
  INSERT INTO integration_event_outbox(business_id,id,generation,body,created_at,due_at,expires_at)
  SELECT NEW.business_id,'queue:'||NEW.lane_id||':'||NEW.epoch||':'||NEW.event_version,w.generation,
    json_object('version',1,'type',NEW.kind,'entryId',NEW.entry_id,'sequence',NEW.event_version),
    NEW.at,NEW.at,NEW.at+86400000 FROM local_webhook_endpoints w
  WHERE w.business_id=NEW.business_id AND w.mode<>'disabled';
END;
CREATE TRIGGER integrations_finance_command AFTER INSERT ON finance_evidence
BEGIN
  INSERT INTO integration_event_outbox(business_id,id,generation,body,created_at,due_at,expires_at)
  SELECT NEW.business_id,'claim:'||NEW.id,w.generation,json_object('version',1,'type','payment.evidence-submitted','evidenceId',NEW.id),
    c.at,c.at,c.at+86400000 FROM local_webhook_endpoints w JOIN finance_commands c ON c.business_id=w.business_id AND c.id=NEW.id
  WHERE w.business_id=NEW.business_id AND w.mode<>'disabled';
END;
CREATE TRIGGER integrations_finance_reconcile AFTER INSERT ON finance_evidence_events WHEN NEW.state='merchant-acknowledged'
BEGIN
  INSERT INTO integration_event_outbox(business_id,id,generation,body,created_at,due_at,expires_at)
  SELECT NEW.business_id,'reconciliation:'||NEW.id,w.generation,json_object('version',1,'type','payment.merchant-acknowledged','evidenceId',NEW.evidence_id),
    c.at,c.at,c.at+86400000 FROM local_webhook_endpoints w JOIN finance_commands c ON c.business_id=w.business_id AND c.id=NEW.id
  WHERE w.business_id=NEW.business_id AND w.mode<>'disabled';
END;
CREATE TRIGGER integrations_subscription_event AFTER INSERT ON commercial_access_periods
BEGIN
  INSERT INTO integration_event_outbox(business_id,id,generation,body,created_at,due_at,expires_at)
  SELECT NEW.business_id,'subscription:'||NEW.version,w.generation,json_object('version',1,'type','subscription.changed','state',NEW.mode),
    a.at,a.at,a.at+86400000 FROM local_webhook_endpoints w JOIN platform_audit a ON a.id=NEW.audit_id
  WHERE w.business_id=NEW.business_id AND w.mode<>'disabled';
END;

UPDATE foundation_config SET value='26',version=26 WHERE key='schema_version';

CREATE TRIGGER integration_enqueue_active BEFORE INSERT ON integration_event_outbox
WHEN NEW.id NOT LIKE 'subscription:%' AND NOT EXISTS(SELECT 1 FROM platform_entitlements e
  WHERE e.business_id=NEW.business_id AND e.effective=1 AND e.integration_feature=1)
BEGIN SELECT RAISE(IGNORE); END;
