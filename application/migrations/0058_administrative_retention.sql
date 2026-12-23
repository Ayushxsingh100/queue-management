CREATE TABLE administrative_retention_policy (
  business_id TEXT NOT NULL,
  branch_id TEXT NOT NULL,
  minimum_days INTEGER NOT NULL CHECK(minimum_days BETWEEN 1 AND 365),
  held INTEGER NOT NULL CHECK(held IN (0,1)),
  PRIMARY KEY(business_id,branch_id),
  FOREIGN KEY(business_id,branch_id) REFERENCES operation_branches(business_id,id)
) STRICT;
CREATE INDEX assistant_review_expiry ON assistant_visit_reviews(business_id,branch_id,expires_at) WHERE consumed_at IS NULL;
UPDATE foundation_config SET value='58',version=58 WHERE key='schema_version';
