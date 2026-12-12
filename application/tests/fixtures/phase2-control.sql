CREATE TRIGGER phase2_fixture_onboarding_fault
BEFORE INSERT ON business_profiles
WHEN EXISTS(SELECT 1 FROM businesses WHERE id=NEW.business_id AND slug='rollback-proof')
BEGIN
  SELECT RAISE(ABORT,'synthetic_onboarding_rollback_probe');
END;
