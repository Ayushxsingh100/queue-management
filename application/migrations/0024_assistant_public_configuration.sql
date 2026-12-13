CREATE TABLE assistant_service_aliases(
  business_id TEXT NOT NULL,service_id TEXT NOT NULL,
  aliases TEXT NOT NULL CHECK(json_valid(aliases) AND json_type(aliases)='array' AND json_array_length(aliases)<=5),
  PRIMARY KEY(business_id,service_id),
  FOREIGN KEY(business_id,service_id) REFERENCES operation_services(business_id,id)
) STRICT;
CREATE TABLE assistant_branch_publication(
  business_id TEXT NOT NULL,branch_id TEXT NOT NULL,
  show_address INTEGER NOT NULL CHECK(show_address IN(0,1)),
  PRIMARY KEY(business_id,branch_id),
  FOREIGN KEY(business_id,branch_id) REFERENCES operation_branches(business_id,id)
) STRICT;
UPDATE foundation_config SET value='24',version=24 WHERE key='schema_version';
