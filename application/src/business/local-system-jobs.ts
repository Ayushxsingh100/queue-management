import { pendingNoShows } from './appointment-jobs'
import { DB_NOW } from '../identity/authority'
import { query, type Store } from '../persistence/d1/store'

const capability = 'appointment-no-show'
const optedIn = `g.enabled=1 AND g.capability='${capability}' AND NOT EXISTS(SELECT 1 FROM restore_quarantine)
  AND EXISTS(SELECT 1 FROM businesses t JOIN operation_branches b ON b.business_id=t.id AND b.active=1
    JOIN appointment_job_policy p ON p.business_id=b.business_id AND p.branch_id=b.id
    WHERE t.id=g.business_id AND t.status='active' AND t.slug LIKE 'synthetic-%'
      AND b.id=g.branch_id AND p.mark_no_show=1)`

interface Claim {
  business_id: string
  branch_id: string
  generation: number
  lease: string
}

export async function claimLocalNoShow(store: Store) {
  return store.first<Claim>(query(`UPDATE local_system_job_grants AS g
    SET generation=generation+1,lease=?,lease_until=${DB_NOW}+30000
    WHERE (g.business_id,g.branch_id,g.capability)=(SELECT g.business_id,g.branch_id,g.capability FROM local_system_job_grants g
      WHERE ${optedIn} AND g.next_at<=${DB_NOW} AND (g.lease_until IS NULL OR g.lease_until<=${DB_NOW})
      ORDER BY g.next_at,g.business_id,g.branch_id LIMIT 1)
    RETURNING business_id,branch_id,generation,lease`, crypto.randomUUID()))
}

export async function finishLocalNoShow(store: Store, claim: Claim, outcome: 'completed' | 'retry' = 'completed') {
  const identity = [claim.business_id, claim.branch_id, capability, claim.generation] as const
  const candidates = outcome === 'completed' ? await store.list<{ id: string; version: number }>(query(
    `SELECT a.id,a.version FROM appointments a WHERE a.business_id=? AND a.branch_id=? AND a.starts_at<${DB_NOW}
     AND ${pendingNoShows} ORDER BY a.starts_at,a.id LIMIT 12`, claim.business_id,claim.branch_id)) : []
  const fence = `g.business_id=? AND g.branch_id=? AND g.capability=? AND g.generation=? AND g.lease=? AND g.lease_until>${DB_NOW}`
  const proof = 'EXISTS(SELECT 1 FROM local_system_job_runs WHERE business_id=? AND branch_id=? AND capability=? AND generation=?)'
  const results = await store.batch([
    query(`INSERT INTO local_system_job_runs SELECT ?,?,?,?,'system:local-scheduler',${DB_NOW},?
      WHERE EXISTS(SELECT 1 FROM local_system_job_grants g WHERE ${fence} AND ${optedIn})
      ON CONFLICT DO NOTHING`, ...identity,outcome,...identity,claim.lease),
    ...candidates.flatMap(candidate => [
      query(`UPDATE appointments AS a SET status='no-show',version=version+1
        WHERE a.business_id=? AND a.branch_id=? AND a.id=? AND a.version=? AND ${pendingNoShows}
          AND ${proof} AND EXISTS(SELECT 1 FROM local_system_job_grants g WHERE ${fence})`,
      claim.business_id,claim.branch_id,candidate.id,candidate.version,...identity,...identity,claim.lease),
      query(`INSERT INTO appointment_events SELECT ?,?,?,'no-show',NULL,${DB_NOW} WHERE changes()=1`,
      claim.business_id,candidate.id,candidate.version+1),
    ]),
    query(`UPDATE local_system_job_grants AS g SET lease=NULL,lease_until=NULL,
      next_at=${DB_NOW}+CASE WHEN ?='completed' THEN 60000 ELSE 60000*(1 << min(failures,6)) END,
      failures=CASE WHEN ?='completed' THEN 0 ELSE min(8,failures+1) END WHERE ${fence} AND ${proof} AND ${optedIn}`,
    outcome,outcome,...identity,claim.lease,...identity),
  ])
  return results[0]?.meta.changes === 1
}

export async function runLocalScheduler(store: Store) {
  const claim = await claimLocalNoShow(store)
  if (!claim) return { claimed: false, completed: false }
  try {
    return { claimed: true, completed: await finishLocalNoShow(store, claim) }
  } catch {
    await finishLocalNoShow(store, claim, 'retry')
    return { claimed: true, completed: false }
  }
}
