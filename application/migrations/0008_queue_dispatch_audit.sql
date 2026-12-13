CREATE INDEX queue_guest_lookup ON queue_entries(id,guest_digest);
CREATE INDEX queue_lane_history ON queue_entries(business_id,lane_id,joined_at);

CREATE TABLE queue_dispatch_decisions (
  business_id TEXT NOT NULL,
  lane_id TEXT NOT NULL,
  epoch TEXT NOT NULL,
  event_version INTEGER NOT NULL,
  entry_id TEXT NOT NULL,
  staff_id TEXT NOT NULL,
  operation TEXT NOT NULL CHECK(operation IN ('next','call')),
  policy TEXT NOT NULL CHECK(policy IN ('fcfs','appointment-priority','balanced')),
  priority INTEGER NOT NULL CHECK(priority BETWEEN 0 AND 100),
  PRIMARY KEY(business_id,lane_id,epoch,event_version),
  FOREIGN KEY(business_id,lane_id,epoch,event_version) REFERENCES queue_events(business_id,lane_id,epoch,event_version),
  FOREIGN KEY(business_id,entry_id) REFERENCES queue_entries(business_id,id),
  FOREIGN KEY(business_id,staff_id) REFERENCES operation_staff(business_id,id)
) STRICT;

UPDATE foundation_config SET value='8',version=8 WHERE key='schema_version';
