import { and, DB_NOW, sessionGuard, type Session } from '../identity/authority'
import { digest, Rejected } from '../identity/protocol'
import { query, type Query, type Store, type Value } from '../persistence/d1/store'
import { identifierKey, isResourceId } from '../api/security'
import { workspaceGuard } from './profile'

export const delegatedCapabilities = ['payment.read','payment.submit','payment.cash','payment.reconcile',
  'refund.request','refund.decide','invoice.read','invoice.issue','report.read','report.export'] as const
type Capability = typeof delegatedCapabilities[number] | 'settings.manage' | 'subscription.manage' | 'grants.manage'

export function financeGuard(session: Session, business: string, capability: Capability, branch?: Query, fresh = false): Query {
  const delegated = branch && (delegatedCapabilities as readonly string[]).includes(capability)
  return and(workspaceGuard(session,business),...(fresh ? [sessionGuard(session,true)] : []),query(
    `EXISTS(SELECT 1 FROM memberships m WHERE m.business_id=? AND m.user_id=? AND m.status='active'
      AND (m.role_id='owner'${delegated ? ` OR EXISTS (
        SELECT 1 FROM finance_grants g WHERE g.business_id=m.business_id AND g.user_id=m.user_id
          AND g.branch_id=${branch.text} AND g.capability=? AND g.granted_for=m.authority_since
          AND (m.role_id='administrator' OR ((m.role_id IS NULL OR m.role_id='receptionist') AND g.capability='payment.cash'
            AND EXISTS (SELECT 1 FROM branch_grants bg WHERE bg.business_id=g.business_id AND bg.user_id=g.user_id
              AND bg.branch_id=g.branch_id AND bg.role_id='receptionist'))))` : ''}))`,
    business,session.userId,...(delegated ? [...branch.values,capability] : [])))
}

export const moneyLimit = 100_000_000
export function integer(value: unknown, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max) {
    throw new Rejected(400,'invalid_financial_number')
  }
  return value
}

export function resource(value: unknown): string {
  if (typeof value !== 'string' || !isResourceId(value)) throw new Rejected(400,'invalid_financial_resource')
  return value
}

export function choice<const T extends string>(value: unknown, values: readonly T[]): T {
  if (typeof value !== 'string' || !(values as readonly string[]).includes(value)) throw new Rejected(400,'invalid_financial_option')
  return value as T
}

export function reference(value: unknown): string {
  if (typeof value !== 'string' || !/^DEMO-[A-Z0-9-]{1,59}$/i.test(value.trim())) throw new Rejected(400,'synthetic_reference_required')
  return value.trim().toUpperCase()
}

export function reason(value: unknown): string {
  if (typeof value !== 'string' || value.trim().length < 3 || value.trim().length > 200) {
    throw new Rejected(400,'financial_reason_required')
  }
  return value.trim()
}

export function fromCommand(id: string, business: string, target: string) {
  return query('EXISTS(SELECT 1 FROM finance_commands WHERE business_id=? AND id=? AND target=?)',business,id,target)
}

export function gateStatement(select: string, values: readonly Value[], gate: Query) {
  return query(select + ' WHERE ' + gate.text,...values,...gate.values)
}

interface Command {
  business: string
  actor: string | null
  principal: string
  key: string
  action: string
  target: string
  reason: string
}

export async function submitFinance(store: Store, command: Command, guard: Query, payload: readonly Value[],
  statements: (id: string, gate: Query) => Query[]) {
  if (!identifierKey(command.key)) throw new Rejected(400,'financial_idempotency_key_required')
  if (!(await store.first(query('SELECT 1 WHERE '+guard.text,...guard.values)))) {
    throw new Rejected(404,'financial_resource_unavailable')
  }
  const c = command
  const fingerprint = await digest(JSON.stringify([c.action,c.target,c.reason,...payload]))
  const id = crypto.randomUUID()
  const lookup = query(`SELECT id,fingerprint FROM finance_commands WHERE business_id=? AND principal=?
    AND request_key=? AND ${guard.text}`,c.business,c.principal,c.key,...guard.values)
  try {
    const results = await store.batch([
      gateStatement(`INSERT INTO finance_commands(business_id,id,actor_id,principal,request_key,fingerprint,action,target,reason,at,detail)
        SELECT ?,?,?,?,?,?,?,?,?,${DB_NOW},?`,
      [c.business,id,c.actor,c.principal,c.key,fingerprint,c.action,c.target,c.reason,JSON.stringify(payload)],guardWithConflict(guard)),
      ...statements(id,fromCommand(id,c.business,c.target)),
      lookup,
    ])
    const recorded = results.at(-1)?.results[0] as { id: string; fingerprint: string } | undefined
    if (results[0]?.meta.changes === 1) return { id, replayed: false }
    if (!recorded) throw new Rejected(404,'financial_resource_unavailable')
    if (recorded.fingerprint !== fingerprint) throw new Rejected(409,'financial_command_conflict')
    return { id: recorded.id, replayed: true }
  } catch (error) {
    if (error instanceof Error && error.message.includes('finance_guest_budget')) {
      throw new Rejected(429,'financial_claim_limit')
    }
    if (error instanceof Error && /(?:constraint|finance_(?:transition|refund_bound|invalid_reversal|attempt_bound|plan_limit|invalid_target))/i.test(error.message)) {
      throw new Rejected(409,'financial_state_conflict')
    }
    throw error
  }
}

function guardWithConflict(guard: Query) {
  return query(guard.text+' ON CONFLICT(business_id,principal,request_key) DO NOTHING',...guard.values)
}
