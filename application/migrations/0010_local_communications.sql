CREATE TABLE communication_preferences (
  business_id TEXT NOT NULL REFERENCES businesses(id),
  kind TEXT NOT NULL CHECK(kind IN ('appointment','walk-in')),
  visit_id TEXT NOT NULL,
  appointment_id TEXT,
  entry_id TEXT,
  enabled INTEGER NOT NULL CHECK(enabled IN (0,1)),
  changed_at INTEGER NOT NULL CHECK(changed_at >= 0),
  PRIMARY KEY(business_id,kind,visit_id),
  FOREIGN KEY(business_id,appointment_id) REFERENCES appointments(business_id,id),
  FOREIGN KEY(business_id,entry_id) REFERENCES queue_entries(business_id,id),
  CHECK((kind='appointment' AND appointment_id IS NOT NULL AND appointment_id=visit_id AND entry_id IS NULL)
    OR (kind='walk-in' AND entry_id IS NOT NULL AND entry_id=visit_id AND appointment_id IS NULL))
) STRICT;

CREATE TABLE communication_outbox (
  business_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  visit_id TEXT NOT NULL,
  origin TEXT NOT NULL,
  event TEXT NOT NULL CHECK(event IN ('booking_requested','booking_confirmed','booking_rescheduled','booking_cancelled',
    'appointment_reminder','appointment_check_in','token_generated','turn_called','queue_paused','queue_delayed','visit_completed','queue_cancelled')),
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
  SELECT NEW.business_id,p.kind,p.visit_id,'queue:'||NEW.lane_id||':'||NEW.epoch||':'||NEW.event_version,
    CASE NEW.kind WHEN 'lane.updated' THEN 'queue_paused' ELSE 'queue_delayed' END,NEW.at,NEW.at
  FROM queue_entries e
  JOIN communication_preferences p ON p.business_id=e.business_id AND p.enabled=1
    AND p.kind=CASE WHEN e.appointment_id IS NULL THEN 'walk-in' ELSE 'appointment' END
    AND p.visit_id=coalesce(e.appointment_id,e.id)
  JOIN queue_lanes q ON q.business_id=e.business_id AND q.id=e.lane_id
  LEFT JOIN queue_waiting_displays d ON d.business_id=q.business_id AND d.lane_id=q.id
  WHERE e.business_id=NEW.business_id AND e.lane_id=NEW.lane_id AND e.status IN ('waiting','called')
    AND ((NEW.kind='lane.updated' AND q.status='paused') OR (NEW.kind='display.updated' AND d.enabled=1 AND d.delay_minutes IS NOT NULL))
  LIMIT 64
  ON CONFLICT DO NOTHING;
END;

UPDATE foundation_config SET value='10',version=10 WHERE key='schema_version';
