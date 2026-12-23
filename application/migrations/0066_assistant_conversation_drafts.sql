CREATE TABLE assistant_conversation_drafts (
  business_id TEXT NOT NULL,
  branch_id TEXT NOT NULL,
  id TEXT NOT NULL,
  proof_digest TEXT NOT NULL CHECK(length(proof_digest)=43),
  actor_id TEXT REFERENCES users(id),
  session_id TEXT,
  locale TEXT NOT NULL CHECK(locale IN ('en','hi','hinglish')),
  state TEXT NOT NULL CHECK(state IN ('identify','clarify','select','review','confirmed','committed','conflict','handoff','cancelled')),
  structured TEXT NOT NULL CHECK(json_valid(structured) AND length(structured)<=4096),
  revision INTEGER NOT NULL CHECK(revision>0),
  turns INTEGER NOT NULL CHECK(turns BETWEEN 0 AND 24),
  expires_at INTEGER NOT NULL,
  absolute_expires_at INTEGER NOT NULL,
  PRIMARY KEY(business_id,id),
  FOREIGN KEY(business_id,branch_id) REFERENCES operation_branches(business_id,id),
  CHECK((actor_id IS NULL)=(session_id IS NULL)),
  CHECK(expires_at<=absolute_expires_at)
) STRICT;
CREATE INDEX assistant_conversation_actor ON assistant_conversation_drafts(business_id,branch_id,proof_digest,expires_at);
CREATE INDEX assistant_conversation_retention ON assistant_conversation_drafts(business_id,branch_id,expires_at,id);

CREATE TABLE assistant_conversation_handoffs (
  business_id TEXT NOT NULL,
  branch_id TEXT NOT NULL,
  id TEXT NOT NULL,
  conversation_id TEXT NOT NULL,
  state TEXT NOT NULL CHECK(state IN ('pending','acknowledged','resolved','revoked')),
  revision INTEGER NOT NULL CHECK(revision>0),
  consent_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  PRIMARY KEY(business_id,id),
  FOREIGN KEY(business_id,branch_id) REFERENCES operation_branches(business_id,id),
  FOREIGN KEY(business_id,conversation_id) REFERENCES assistant_conversation_drafts(business_id,id)
) STRICT;
CREATE INDEX assistant_conversation_handoff_inbox ON assistant_conversation_handoffs(business_id,branch_id,consent_at DESC,id);
CREATE INDEX assistant_conversation_handoff_scope ON assistant_conversation_handoffs(business_id,conversation_id,expires_at);
UPDATE foundation_config SET value='66',version=66 WHERE key='schema_version';
