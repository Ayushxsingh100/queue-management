import { DB_NOW } from '../identity/authority'
import type { Query } from '../persistence/d1/store'

export type VerifiedAppointmentProof={scope:Query;requesterDigest:string}

// A generated booking secret cannot prove the beneficiary's identity.
export const directAppointmentProof = `NOT EXISTS(SELECT 1 FROM dependent_appointment_provenance d
  WHERE d.business_id=a.business_id AND d.appointment_id=a.id)`

// A linked entry normally inherits the booking digest. An independently
// issued queue proof has its own digest and only grants queue capabilities.
export const independentQueueProof = `NOT EXISTS(SELECT 1 FROM dependent_appointment_provenance d
  JOIN appointments origin ON origin.business_id=d.business_id AND origin.id=d.appointment_id
  WHERE d.business_id=e.business_id AND d.appointment_id=e.appointment_id AND origin.guest_digest=e.guest_digest)`

export const appointmentCredentialGeneration = `coalesce((SELECT generation FROM guest_credential_states gs
  WHERE gs.business_id=a.business_id AND gs.kind='appointment' AND gs.visit_id=a.id),1)`
export const appointmentSecurityGeneration = `coalesce((SELECT security_generation FROM guest_credential_families gf
  WHERE gf.business_id=a.business_id AND gf.family_kind='appointment' AND gf.family_visit_id=a.id),1)`

export function currentLegacyRequest(row:'i'|'h') {
  return `${row}.credential_generation=${appointmentCredentialGeneration}
    AND ${row}.security_generation=${appointmentSecurityGeneration}
    AND NOT EXISTS(SELECT 1 FROM guest_credential_families gf
      WHERE gf.business_id=a.business_id AND gf.family_kind='appointment' AND gf.family_visit_id=a.id
        AND (gf.legacy_proof_revoked=1 OR gf.fully_revoked=1))
    AND NOT EXISTS(SELECT 1 FROM guest_credential_states gs WHERE gs.business_id=a.business_id
      AND (gs.legacy_proof_revoked=1 OR gs.fully_revoked=1)
      AND ((gs.kind='appointment' AND gs.visit_id=a.id) OR (gs.kind='queue' AND EXISTS(
        SELECT 1 FROM queue_entries e WHERE e.business_id=a.business_id AND e.appointment_id=a.id AND e.id=gs.visit_id))))`
}

export function currentVisitRequest(row:'i'|'h') {
  return `((${row}.requester_digest IS NULL AND ${directAppointmentProof} AND ${currentLegacyRequest(row)})
    OR EXISTS(SELECT 1 FROM candidate_guest_access g WHERE g.business_id=a.business_id AND g.kind='appointment'
      AND g.visit_id=a.id AND g.session_digest=${row}.requester_digest AND g.session_expires>${DB_NOW}
      AND g.credential_generation=${row}.credential_generation AND g.family_security_generation=${row}.security_generation
      AND g.credential_generation=${appointmentCredentialGeneration} AND g.family_security_generation=${appointmentSecurityGeneration}
      AND (g.beneficiary_verified=1 OR ${directAppointmentProof})
      AND NOT EXISTS(SELECT 1 FROM guest_credential_families gf WHERE gf.business_id=a.business_id AND gf.family_kind='appointment'
        AND gf.family_visit_id=a.id AND gf.fully_revoked=1)
      AND NOT EXISTS(SELECT 1 FROM guest_credential_states gs WHERE gs.business_id=a.business_id AND gs.fully_revoked=1
        AND ((gs.kind='appointment' AND gs.visit_id=a.id) OR (gs.kind='queue' AND EXISTS(
          SELECT 1 FROM queue_entries e WHERE e.business_id=a.business_id AND e.appointment_id=a.id AND e.id=gs.visit_id))))))`
}
