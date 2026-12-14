CREATE TABLE guest_credential_families (
  business_id TEXT NOT NULL,
  family_kind TEXT NOT NULL CHECK(family_kind IN ('appointment','queue')),
  family_visit_id TEXT NOT NULL,
  generation INTEGER NOT NULL DEFAULT 1 CHECK(generation>=1),
  security_generation INTEGER NOT NULL DEFAULT 1 CHECK(security_generation>=1),
  legacy_proof_revoked INTEGER NOT NULL DEFAULT 0 CHECK(legacy_proof_revoked IN (0,1)),
  fully_revoked INTEGER NOT NULL DEFAULT 0 CHECK(fully_revoked IN (0,1)),
  recovery_mode TEXT NOT NULL CHECK(recovery_mode IN ('normal','lost-device','compromised-link','full-revocation','restored')),
  updated_by TEXT,
  updated_at INTEGER NOT NULL CHECK(updated_at>=0),
  PRIMARY KEY(business_id,family_kind,family_visit_id),
  FOREIGN KEY(business_id,updated_by) REFERENCES memberships(business_id,user_id)
) STRICT;

ALTER TABLE candidate_guest_access ADD COLUMN family_security_generation INTEGER NOT NULL DEFAULT 1 CHECK(family_security_generation>=1);
ALTER TABLE candidate_guest_pending_exchanges ADD COLUMN family_security_generation INTEGER NOT NULL DEFAULT 1 CHECK(family_security_generation>=1);

INSERT INTO guest_credential_families(
  business_id,family_kind,family_visit_id,generation,security_generation,
  legacy_proof_revoked,fully_revoked,recovery_mode,updated_by,updated_at
)
SELECT
  gs.business_id,
  CASE WHEN gs.kind='queue' AND EXISTS(
    SELECT 1 FROM queue_entries qe WHERE qe.business_id=gs.business_id AND qe.id=gs.visit_id AND qe.appointment_id IS NOT NULL
  ) THEN 'appointment' ELSE gs.kind END AS fkind,
  coalesce(
    (SELECT qe.appointment_id FROM queue_entries qe WHERE qe.business_id=gs.business_id AND gs.kind='queue' AND qe.id=gs.visit_id AND qe.appointment_id IS NOT NULL),
    gs.visit_id
  ) AS fvisit,
  MAX(gs.generation),
  CASE
    WHEN MAX(gs.legacy_proof_revoked)=1 OR MAX(gs.fully_revoked)=1 OR MAX(CASE WHEN gs.recovery_mode='restored' THEN 1 ELSE 0 END)=1
      THEN MAX(2, MAX(gs.generation))
    ELSE 1
  END,
  MAX(gs.legacy_proof_revoked),
  MAX(gs.fully_revoked),
  CASE
    WHEN MAX(gs.fully_revoked)=1 THEN 'full-revocation'
    WHEN MAX(gs.legacy_proof_revoked)=1 THEN 'compromised-link'
    ELSE 'lost-device'
  END,
  NULL,
  MAX(gs.updated_at)
FROM guest_credential_states gs
GROUP BY gs.business_id, fkind, fvisit;

UPDATE candidate_guest_access
SET family_security_generation=coalesce((
  SELECT gf.security_generation FROM guest_credential_families gf
  WHERE gf.business_id=candidate_guest_access.business_id
    AND gf.family_kind=candidate_guest_access.kind
    AND gf.family_visit_id=candidate_guest_access.visit_id
    AND gf.generation=candidate_guest_access.credential_generation
), family_security_generation);

CREATE TRIGGER guest_credential_family_monotonic_update
BEFORE UPDATE ON guest_credential_families
BEGIN
  SELECT RAISE(ABORT,'guest_family_generation_regression')
    WHERE NEW.generation<=OLD.generation OR NEW.security_generation<OLD.security_generation;
  SELECT RAISE(ABORT,'guest_legacy_revocation_immutable')
    WHERE OLD.legacy_proof_revoked=1 AND NEW.legacy_proof_revoked=0;
  SELECT RAISE(ABORT,'guest_family_security_fence_required')
    WHERE NEW.recovery_mode IN ('compromised-link','full-revocation','restored')
      AND NEW.security_generation<=OLD.security_generation;
  SELECT RAISE(ABORT,'guest_family_requires_restore')
    WHERE OLD.fully_revoked=1 AND NEW.fully_revoked=0 AND NEW.recovery_mode<>'restored';
END;

CREATE TRIGGER guest_credential_state_monotonic_update
BEFORE UPDATE ON guest_credential_states
BEGIN
  SELECT RAISE(ABORT,'guest_state_generation_regression')
    WHERE NEW.generation<=OLD.generation;
  SELECT RAISE(ABORT,'guest_legacy_revocation_immutable')
    WHERE OLD.legacy_proof_revoked=1 AND NEW.legacy_proof_revoked=0;
  SELECT RAISE(ABORT,'guest_state_requires_restore')
    WHERE OLD.fully_revoked=1 AND NEW.fully_revoked=0 AND NEW.recovery_mode<>'restored';
END;

CREATE TRIGGER candidate_guest_access_family_fence_insert
BEFORE INSERT ON candidate_guest_access
WHEN NEW.session_digest IS NOT NULL
BEGIN
  SELECT RAISE(ABORT,'guest_family_revoked_or_stale')
  WHERE EXISTS(
    SELECT 1 FROM guest_credential_families gf
    LEFT JOIN queue_entries qe ON NEW.kind='queue' AND qe.business_id=NEW.business_id AND qe.id=NEW.visit_id
    WHERE gf.business_id=NEW.business_id
      AND gf.family_kind=CASE WHEN NEW.kind='appointment' OR (qe.id IS NOT NULL AND qe.appointment_id IS NOT NULL) THEN 'appointment' ELSE 'queue' END
      AND gf.family_visit_id=CASE WHEN NEW.kind='queue' AND qe.id IS NOT NULL AND qe.appointment_id IS NOT NULL THEN qe.appointment_id ELSE NEW.visit_id END
      AND (gf.fully_revoked=1 OR gf.security_generation>NEW.family_security_generation)
  );
END;

CREATE TRIGGER candidate_guest_access_family_fence_update
BEFORE UPDATE ON candidate_guest_access
WHEN NEW.session_digest IS NOT NULL
BEGIN
  SELECT RAISE(ABORT,'guest_family_revoked_or_stale')
  WHERE EXISTS(
    SELECT 1 FROM guest_credential_families gf
    LEFT JOIN queue_entries qe ON NEW.kind='queue' AND qe.business_id=NEW.business_id AND qe.id=NEW.visit_id
    WHERE gf.business_id=NEW.business_id
      AND gf.family_kind=CASE WHEN NEW.kind='appointment' OR (qe.id IS NOT NULL AND qe.appointment_id IS NOT NULL) THEN 'appointment' ELSE 'queue' END
      AND gf.family_visit_id=CASE WHEN NEW.kind='queue' AND qe.id IS NOT NULL AND qe.appointment_id IS NOT NULL THEN qe.appointment_id ELSE NEW.visit_id END
      AND (gf.fully_revoked=1 OR gf.security_generation>NEW.family_security_generation)
  );
END;

UPDATE foundation_config SET value='44',version=44 WHERE key='schema_version';
