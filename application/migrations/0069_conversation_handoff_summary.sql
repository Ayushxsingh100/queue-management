CREATE TABLE assistant_conversation_handoff_summaries (
  business_id TEXT NOT NULL,
  handoff_id TEXT NOT NULL,
  intent TEXT CHECK(intent IN ('booking','cancel','reschedule','availability','price','hours','branch','queue','recommend','policy','visit','waitlist','family','reception')),
  requested_date TEXT,
  grant_id TEXT,
  PRIMARY KEY(business_id,handoff_id),
  FOREIGN KEY(business_id,handoff_id) REFERENCES assistant_conversation_handoffs(business_id,id),
  FOREIGN KEY(business_id,grant_id) REFERENCES customer_family_grants(business_id,id)
) STRICT;

UPDATE foundation_config SET value='69',version=69 WHERE key='schema_version';
