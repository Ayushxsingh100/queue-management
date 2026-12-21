import { and, DB_NOW } from '../identity/authority'
import { query, type Query, type Store } from '../persistence/d1/store'
import { waitlistRank, waitlistSlotScope } from './booking'

export const waitlistEntryEligible = `w.business_id=a.business_id AND w.branch_id=a.branch_id AND w.service_id=a.service_id
  AND w.created_at>${DB_NOW}-604800000 AND ${waitlistSlotScope}
  AND NOT EXISTS(SELECT 1 FROM booking_waitlist_withdrawals x WHERE x.business_id=w.business_id AND x.waitlist_id=w.id)
  AND NOT EXISTS(SELECT 1 FROM booking_waitlist_offers o WHERE o.business_id=w.business_id AND o.waitlist_id=w.id
    AND (o.accepted_id IS NOT NULL OR o.expires_at>${DB_NOW}))
  AND NOT EXISTS(SELECT 1 FROM booking_waitlist_offer_attempts h WHERE h.business_id=a.business_id
    AND h.cancelled_id=a.id AND h.waitlist_id=w.id)`

export const availableWaitlistVacancy = `a.status='cancelled' AND a.starts_at>${DB_NOW}+60000
  AND a.starts_at<${DB_NOW}+604800000
  AND NOT EXISTS(SELECT 1 FROM booking_vacancy_generations v WHERE v.business_id=a.business_id AND v.appointment_id=a.id
    AND v.generation=a.version AND v.state<>'available')
  AND NOT EXISTS(SELECT 1 FROM booking_waitlist_offers o WHERE o.business_id=a.business_id AND o.cancelled_id=a.id
    AND (o.accepted_id IS NOT NULL OR o.expires_at>${DB_NOW}))
  AND (SELECT count(*) FROM booking_waitlist_offer_attempts h WHERE h.business_id=a.business_id AND h.cancelled_id=a.id)<3`

export async function waitlistPage(store:Store,business:string,branch:string,scope:Query) {
  const cursor=await store.first<{starts_at:number;appointment_id:string}>(query(
    `SELECT starts_at,appointment_id FROM waitlist_scan_cursor WHERE business_id=? AND branch_id=? AND ${scope.text}`,
    business,branch,...scope.values))
  const cursorGuard=cursor ? query(`EXISTS(SELECT 1 FROM waitlist_scan_cursor
    WHERE business_id=? AND branch_id=? AND starts_at=? AND appointment_id=?)`,business,branch,cursor.starts_at,cursor.appointment_id)
    : query('NOT EXISTS(SELECT 1 FROM waitlist_scan_cursor WHERE business_id=? AND branch_id=?)',business,branch)
  const slots=query(`SELECT a.business_id,a.id,a.starts_at,
      (SELECT w.id FROM booking_waitlist w WHERE ${waitlistEntryEligible} ORDER BY ${waitlistRank} LIMIT 1) AS candidate
    FROM (SELECT a.* FROM appointments a WHERE a.business_id=? AND a.branch_id=? AND ${availableWaitlistVacancy}
      AND (a.starts_at,a.id)>(?,?) ORDER BY a.starts_at,a.id LIMIT 12) a
    WHERE ${scope.text} ORDER BY a.starts_at,a.id`,business,branch,cursor?.starts_at??0,cursor?.appointment_id??'',...scope.values)
  const list=await store.list<{id:string;starts_at:number;candidate:string|null}>(slots)
  const found=list.find(row=>row.candidate)
  const last=list.length===12 && !found ? list.at(-1) : undefined
  return {
    hasWork:Boolean(found || last || cursor),
    commands(approved:Query) {
      const gate=and(cursorGuard,approved)
      return [
        ...(found ? [query(`INSERT INTO booking_waitlist_offers
          SELECT business_id,id,candidate,starts_at,min(starts_at,${DB_NOW}+900000),NULL FROM (${slots.text})
          WHERE candidate IS NOT NULL AND ${gate.text} ORDER BY starts_at,id LIMIT 1
          ON CONFLICT(business_id,cancelled_id) DO UPDATE SET waitlist_id=excluded.waitlist_id,expires_at=excluded.expires_at
            WHERE booking_waitlist_offers.accepted_id IS NULL AND booking_waitlist_offers.expires_at<=${DB_NOW}`,
        ...slots.values,...gate.values)] : []),
        ...(last ? [query(`INSERT INTO waitlist_scan_cursor SELECT ?,?,?,? WHERE ${gate.text}
          ON CONFLICT(business_id,branch_id) DO UPDATE SET starts_at=excluded.starts_at,appointment_id=excluded.appointment_id`,
        business,branch,last.starts_at,last.id,...gate.values)] : cursor ? [query(
          `DELETE FROM waitlist_scan_cursor WHERE business_id=? AND branch_id=? AND ${gate.text}`,business,branch,...gate.values)] : []),
      ]
    },
  }
}
