import { currentLegacyRequest, directAppointmentProof } from './guest-provenance'

export const documentOperation='document-collection'
export const documentWorkKey='json_array(h.appointment_id,h.document_id,h.revision,h.consent_at,h.credential_generation,h.security_generation)'
export const documentDispatchSource=`FROM visit_document_reminders h
  JOIN visit_document_coordination d ON d.business_id=h.business_id AND d.appointment_id=h.appointment_id AND d.id=h.document_id
    AND d.state='available' AND d.revision=h.revision
  JOIN appointments a ON a.business_id=d.business_id AND a.id=d.appointment_id AND a.branch_id=d.branch_id
  JOIN communication_preferences p ON p.business_id=a.business_id AND p.kind='appointment' AND p.visit_id=a.id
    AND p.enabled=1 AND p.changed_at=h.consent_at
  WHERE h.business_id=g.business_id AND d.branch_id=g.branch_id AND h.actor_id IS NOT NULL AND a.status NOT IN ('cancelled','no-show')
    AND ${directAppointmentProof} AND ${currentLegacyRequest('h')}
    AND EXISTS(SELECT 1 FROM memberships m JOIN users u ON u.id=m.user_id AND u.status='active'
      WHERE m.business_id=h.business_id AND m.user_id=h.actor_id AND m.status='active'
        AND (m.role_id IN ('owner','administrator') OR EXISTS(SELECT 1 FROM branch_grants b
          WHERE b.business_id=m.business_id AND b.user_id=m.user_id AND b.branch_id=d.branch_id
            AND b.role_id='branch-administrator')))
    AND NOT EXISTS(SELECT 1 FROM visit_document_reminder_deliveries r WHERE r.business_id=h.business_id
      AND r.appointment_id=h.appointment_id AND r.document_id=h.document_id AND r.revision=h.revision)`
