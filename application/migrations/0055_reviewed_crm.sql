CREATE INDEX crm_reviewed_contact ON crm_customers(
  business_id,
  lower(replace(replace(replace(replace(replace(trim(contact),' ',''),'-',''),'(',''),')',''),'+','')),
  id
) WHERE archived=0;

CREATE TABLE crm_family_invitations (
  business_id TEXT NOT NULL,
  id TEXT NOT NULL,
  branch_id TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  beneficiary_id TEXT NOT NULL,
  sponsor_id TEXT NOT NULL,
  proof_digest TEXT NOT NULL UNIQUE CHECK(length(proof_digest)=43),
  state TEXT NOT NULL CHECK(state IN ('invited','active','rejected','revoked')),
  expires_at INTEGER NOT NULL,
  changed_at INTEGER NOT NULL,
  PRIMARY KEY(business_id,id),
  FOREIGN KEY(business_id,branch_id) REFERENCES operation_branches(business_id,id),
  FOREIGN KEY(business_id,actor_id) REFERENCES memberships(business_id,user_id),
  FOREIGN KEY(business_id,beneficiary_id) REFERENCES crm_customers(business_id,id),
  FOREIGN KEY(sponsor_id) REFERENCES users(id)
) STRICT;
CREATE INDEX crm_family_active ON crm_family_invitations(business_id,branch_id,actor_id,state,expires_at);

UPDATE foundation_config SET value='55',version=55 WHERE key='schema_version';
