import { DB_NOW, sessionGuard, and, type Session } from '../identity/authority'
import { query } from '../persistence/d1/store'

export const activeCustomerGrant=`g.state='active' AND g.expires_at>${DB_NOW} AND c.archived=0
  AND NOT EXISTS(SELECT 1 FROM crm_active_merges x WHERE x.business_id=c.business_id AND x.source_id=c.id)`

export function familyCustomerBookingScope(business:string,branch:string,grant:string,session:Session) {
  return and(sessionGuard(session,true),query(`NOT EXISTS(SELECT 1 FROM restore_quarantine)
    AND EXISTS(SELECT 1 FROM customer_family_grants g JOIN crm_customers c ON c.business_id=g.business_id AND c.id=g.beneficiary_id
      WHERE g.business_id=? AND g.branch_id=? AND g.id=? AND g.actor_id=? AND ${activeCustomerGrant})`,
  business,branch,grant,session.userId))
}
