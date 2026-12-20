INSERT INTO users VALUES('scheduler-owner','active'),('booking-operator','active');
INSERT INTO businesses VALUES('alpha','synthetic-schedule','active'),('beta','synthetic-other','active');
INSERT INTO business_profiles VALUES('alpha','{"timezone":"UTC"}',1,1,0),('beta','{"timezone":"UTC"}',1,1,0);
INSERT INTO branches(business_id,id,display_name) VALUES('alpha','east','East'),('alpha','west','West'),('alpha','hidden','Hidden'),('beta','east','East');
INSERT INTO roles VALUES('alpha','owner','Owner'),('alpha','receptionist','Reception');
INSERT INTO memberships(business_id,user_id,role_id,status,authority_since) VALUES('alpha','scheduler-owner','owner','active',0),('alpha','booking-operator','receptionist','active',0);

INSERT INTO operation_staff(business_id,id,name,designation,bio,skills,specialisations,active) VALUES
  ('alpha','a','Provider A','','','[]','[]',1),('alpha','b','Provider B','','','[]','[]',1),('alpha','c','Provider C','','','[]','[]',1),
  ('beta','a','Other tenant provider','','','[]','[]',1);
INSERT INTO operation_services(business_id,id,name,description,mode,duration_minutes,before_minutes,after_minutes,
  price_minor,currency,notice_minutes,advance_minutes,instructions,questions,active) VALUES
  ('alpha','service','Synthetic session','','hybrid',30,5,5,0,'INR',0,20160,'','[]',1),
  ('beta','service','Synthetic session','','hybrid',30,5,5,0,'INR',0,20160,'','[]',1);
INSERT INTO operation_staff_branches VALUES('alpha','a','east'),('alpha','b','east'),('alpha','c','west'),('alpha','c','hidden'),('beta','a','east');
INSERT INTO operation_service_staff VALUES('alpha','service','a'),('alpha','service','b'),('alpha','service','c'),('beta','service','a');
INSERT INTO operation_service_branches VALUES('alpha','service','east'),('alpha','service','west'),('alpha','service','hidden'),('beta','service','east');
INSERT INTO operation_calendars(business_id,id,scope,branch_id,staff_id,week,overrides,blocked)
SELECT id,'business','business',NULL,NULL,'[]','[]','[]' FROM businesses WHERE id IN ('alpha','beta')
UNION ALL SELECT business_id,'branch-'||id,'branch',id,NULL,'[]','[]','[]' FROM operation_branches WHERE business_id IN ('alpha','beta')
UNION ALL SELECT business_id,'staff-'||id,'staff',NULL,id,'[]','[]','[]' FROM operation_staff WHERE business_id IN ('alpha','beta');
UPDATE operation_calendars
SET week='[{"weekday":0,"startMinute":0,"endMinute":1440},{"weekday":1,"startMinute":0,"endMinute":1440},{"weekday":2,"startMinute":0,"endMinute":1440},{"weekday":3,"startMinute":0,"endMinute":1440},{"weekday":4,"startMinute":0,"endMinute":1440},{"weekday":5,"startMinute":0,"endMinute":1440},{"weekday":6,"startMinute":0,"endMinute":1440}]'
WHERE business_id IN ('alpha','beta');
