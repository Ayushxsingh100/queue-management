CREATE TABLE communication_fanout (
  business_id TEXT NOT NULL,
  lane_id TEXT NOT NULL,
  epoch TEXT NOT NULL,
  event_version INTEGER NOT NULL,
  event TEXT NOT NULL CHECK(event IN ('queue_paused','queue_delayed')),
  event_at INTEGER NOT NULL,
  cursor TEXT NOT NULL DEFAULT '',
  completed INTEGER NOT NULL DEFAULT 0 CHECK(completed IN (0,1)),
  PRIMARY KEY(business_id,lane_id,epoch,event_version),
  FOREIGN KEY(business_id,lane_id,epoch,event_version)
    REFERENCES queue_events(business_id,lane_id,epoch,event_version)
) STRICT;
CREATE INDEX communication_fanout_pending ON communication_fanout(business_id,event_at,lane_id,epoch,event_version)
  WHERE completed=0;
CREATE INDEX communication_fanout_walk ON queue_entries(business_id,lane_id,id)
  WHERE status IN ('waiting','called');

DROP TRIGGER communication_queue_event;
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

  INSERT INTO communication_fanout(business_id,lane_id,epoch,event_version,event,event_at)
  SELECT NEW.business_id,NEW.lane_id,NEW.epoch,NEW.event_version,
    CASE NEW.kind WHEN 'lane.updated' THEN 'queue_paused' ELSE 'queue_delayed' END,NEW.at
  FROM queue_lanes q LEFT JOIN queue_waiting_displays d ON d.business_id=q.business_id AND d.lane_id=q.id
  WHERE q.business_id=NEW.business_id AND q.id=NEW.lane_id
    AND ((NEW.kind='lane.updated' AND q.status='paused')
      OR (NEW.kind='display.updated' AND d.enabled=1 AND d.delay_minutes IS NOT NULL));
END;

UPDATE foundation_config SET value='31',version=31 WHERE key='schema_version';
