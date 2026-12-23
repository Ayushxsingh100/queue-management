import { and, DB_NOW, requireFresh, type Session } from '../identity/authority'
import { directAppointmentProof, independentQueueProof } from './guest-provenance'
import { digest, Rejected, validSecret } from '../identity/protocol'
import { query, type Query, type Store, type Value } from '../persistence/d1/store'
import { choice, delegatedCapabilities, financeGuard, gateStatement, integer, moneyLimit, reason,
  reference, resource, submitFinance } from './finance-authority'
import { workspaceGuard } from './profile'

const methods = ['cash','upi','bank'] as const
const modes = ['pay-at-business','advance','full','none'] as const
const actions = ['set-destination','service-policy','grant','revoke','submit-evidence','cash-receipt','review',
  'adjust','reverse-receipt','request-refund','review-refund'] as const
const capabilities = {
  'submit-evidence':'payment.submit','cash-receipt':'payment.cash',review:'payment.reconcile',adjust:'payment.reconcile',
  'reverse-receipt':'payment.reconcile','request-refund':'refund.request','review-refund':'refund.decide',
} as const

function obligationGuard(business: string, target: string, filter?: Query) {
  return query(`EXISTS(SELECT 1 FROM finance_obligations o WHERE o.business_id=? AND o.id=?${filter ? ' AND '+filter.text : ''})`,
    business,target,...(filter?.values ?? []))
}

const branchOf = (business: string, target: string) =>
  query('(SELECT branch_id FROM finance_obligations WHERE business_id=? AND id=?)',business,target)

export function destinationAddress(value: unknown) {
  if (value === '') return value
  if (typeof value !== 'string' || !/^demo-[a-z0-9-]{1,60}@sandbox\.invalid$/.test(value)) {
    throw new Rejected(400,'synthetic_destination_required')
  }
  return value
}

function evidenceStatements(business: string, target: string, method: typeof methods[number], amount: number,
  ref: string, destination: number | null, source: 'customer-claim' | 'merchant-claim', cashReceipt = false) {
  return (id: string, gate: Query) => [
    gateStatement('INSERT INTO finance_attempts SELECT ?,?,?,?,?,?', [business,id,target,method,destination,amount],gate),
    gateStatement('INSERT INTO finance_evidence SELECT ?,?,?,?,?', [business,id,id,ref,source],gate),
    ...(cashReceipt ? [gateStatement("INSERT INTO finance_evidence_events SELECT ?,?,?,1,'merchant-acknowledged'",[business,id,id],gate)] : []),
  ]
}

export async function manageFinance(store: Store, session: Session, business: string, key: string, data: Record<string,unknown>) {
  requireFresh(session)
  const action = choice(data.action,actions)
  const target = resource(data.target ?? business)
  const command = { business, actor: session.userId, principal: session.userId, key, action, target, reason: reason(data.reason) }
  const execute = (guard: Query, values: readonly Value[], effects: (id: string, gate: Query) => Query[]) =>
    submitFinance(store,command,guard,values,effects)
  if (action === 'set-destination') {
    const address = destinationAddress(data.address)
    return execute(financeGuard(session,business,'settings.manage',undefined,true),[address],(id,gate)=>[
      gateStatement(`INSERT INTO finance_destinations SELECT ?,
        (SELECT coalesce(max(version),0)+1 FROM finance_destinations WHERE business_id=?),?,?`,
      [business,business,address,id],gate),
    ])
  }
  if (action === 'service-policy') {
    const mode = choice(data.mode,modes)
    const advance = mode === 'advance' ? integer(data.amount,1,moneyLimit) : 0
    const guard = and(financeGuard(session,business,'settings.manage',undefined,true),
      query("EXISTS(SELECT 1 FROM operation_services WHERE business_id=? AND id=? AND currency='INR')",business,target))
    return execute(guard,[mode,advance],(_id,gate)=>mode==='none' ? [
      query('DELETE FROM finance_service_policy WHERE business_id=? AND service_id=? AND '+gate.text,business,target,...gate.values),
    ] : [
      query(`INSERT INTO finance_service_policy SELECT ?,?,?,? WHERE ${gate.text}
        ON CONFLICT(business_id,service_id) DO UPDATE SET mode=excluded.mode,advance_minor=excluded.advance_minor`,
      business,target,mode,advance,...gate.values),
    ])
  }
  if (action === 'grant' || action === 'revoke') {
    const branch = resource(data.branch)
    const capability = choice(data.capability,delegatedCapabilities)
    const guard = and(financeGuard(session,business,'grants.manage',undefined,true),
      query(`EXISTS(SELECT 1 FROM memberships m JOIN operation_branches b ON b.business_id=m.business_id
        WHERE m.business_id=? AND m.user_id=? AND b.id=? AND m.status='active'
          AND (m.role_id='administrator' OR ((m.role_id IS NULL OR m.role_id='receptionist') AND ?='payment.cash'
            AND EXISTS (SELECT 1 FROM branch_grants g WHERE g.business_id=m.business_id AND g.user_id=m.user_id
              AND g.branch_id=b.id AND g.role_id='receptionist'))))`,business,target,branch,capability))
    return execute(guard,[branch,capability],(_id,gate)=> action==='grant' ? [
      query(`INSERT INTO finance_grants SELECT ?,?,?,?,(SELECT authority_since FROM memberships WHERE business_id=? AND user_id=?)
        WHERE ${gate.text} ON CONFLICT(business_id,user_id,branch_id,capability) DO UPDATE SET granted_for=excluded.granted_for`,
      business,target,branch,capability,business,target,...gate.values),
    ] : [query(`DELETE FROM finance_grants WHERE business_id=? AND user_id=? AND branch_id=? AND capability=? AND ${gate.text}`,
      business,target,branch,capability,...gate.values)])
  }
  const guard = and(financeGuard(session,business,capabilities[action],branchOf(business,target),true),obligationGuard(business,target))
  return obligationCommand(action,data,guard,execute,business,target)
}

type ObligationAction = keyof typeof capabilities
type Execute = (guard: Query, values: readonly Value[], effects: (id: string, gate: Query) => Query[]) =>
  ReturnType<typeof submitFinance>

function obligationCommand(action: ObligationAction, data: Record<string,unknown>, guard: Query,
  execute: Execute, business: string, target: string) {
  switch(action) {
    case 'submit-evidence': case 'cash-receipt': {
      const method = action==='cash-receipt' ? 'cash' : choice(data.method,methods)
      const amount = integer(data.amount,1,moneyLimit)
      const ref = reference(data.reference)
      const destination = method==='upi' ? integer(data.destinationVersion,1,Number.MAX_SAFE_INTEGER) : null
      return execute(guard,[method,amount,ref,destination],
        evidenceStatements(business,target,method,amount,ref,destination,'merchant-claim',action==='cash-receipt'))
    }
    case 'review': {
      const evidence = resource(data.evidence)
      const version = integer(data.version,1,3)
      const state = choice(data.state,['under-review','merchant-acknowledged','rejected','disputed'])
      const scoped = query(`EXISTS(SELECT 1 FROM finance_evidence e JOIN finance_attempts a
        ON a.business_id=e.business_id AND a.id=e.attempt_id WHERE e.business_id=? AND e.id=? AND a.obligation_id=?)`,
      business,evidence,target)
      return execute(and(guard,scoped),[evidence,version,state],(id,gate)=>[
        gateStatement('INSERT INTO finance_evidence_events SELECT ?,?,?,?,?', [business,id,evidence,version,state],gate),
      ])
    }
    case 'adjust': case 'reverse-receipt': {
      const ledger = action==='reverse-receipt' ? resource(data.ledger) : null
      const amount = ledger ? null : integer(data.amount,-moneyLimit,moneyLimit)
      const scoped = ledger ? query(`EXISTS(SELECT 1 FROM finance_ledger WHERE business_id=? AND id=? AND obligation_id=? AND kind='receipt')`,
        business,ledger,target) : query('1')
      return execute(and(guard,scoped),[amount,ledger],(id,gate)=>[
        gateStatement(`INSERT INTO finance_ledger(business_id,id,obligation_id,kind,amount_minor,reverses_id,posted_at)
          SELECT ?,?,?,?,coalesce(?,(SELECT amount_minor FROM finance_ledger WHERE business_id=? AND id=?)),?,${DB_NOW}`,
        [business,id,target,ledger ? 'receipt-reversal' : 'adjustment',amount,business,ledger,ledger],gate),
      ])
    }
    case 'request-refund': {
      const amount = integer(data.amount,1,moneyLimit)
      return execute(guard,[amount],(id,gate)=>[
        gateStatement('INSERT INTO finance_refunds(business_id,id,obligation_id,amount_minor) SELECT ?,?,?,?', [business,id,target,amount],gate),
      ])
    }
    case 'review-refund': {
      const refund = resource(data.refund)
      const version = integer(data.version,0,9)
      const state = choice(data.state,['under-review','approved','rejected','external-pending','merchant-recorded','reversed'])
      const ref = state==='merchant-recorded' ? reference(data.reference) : null
      const scoped = query('EXISTS(SELECT 1 FROM finance_refunds WHERE business_id=? AND id=? AND obligation_id=?)',business,refund,target)
      return execute(and(guard,scoped),[refund,version,state,ref],(id,gate)=>[
        gateStatement('INSERT INTO finance_refund_events SELECT ?,?,?,?,?,?', [business,id,refund,version,state,ref],gate),
      ])
    }
  }
}

function guestAccess(visit: 'appointment' | 'walk-in', visitId: string, tokenDigest: string) {
  const table = visit==='appointment' ? 'appointments' : 'queue_entries'
  const proof=visit==='appointment' ? directAppointmentProof.replaceAll('a.','v.') : independentQueueProof.replaceAll('e.','v.')
  const column = visit==='appointment' ? 'appointment_id' : 'queue_id'
  const revocationFilter = visit === 'appointment'
    ? `(gs.kind='appointment' AND gs.visit_id=v.id) OR EXISTS(SELECT 1 FROM queue_entries qe WHERE qe.business_id=v.business_id AND qe.appointment_id=v.id AND gs.kind='queue' AND gs.visit_id=qe.id)`
    : `(gs.kind='queue' AND gs.visit_id=v.id) OR (v.appointment_id IS NOT NULL AND gs.kind='appointment' AND gs.visit_id=v.appointment_id)`
  const familyFilter = visit === 'appointment'
    ? `gf.family_kind='appointment' AND gf.family_visit_id=v.id`
    : `gf.family_kind=CASE WHEN v.appointment_id IS NOT NULL THEN 'appointment' ELSE 'queue' END AND gf.family_visit_id=coalesce(v.appointment_id,v.id)`
  return query(`o.business_id=(SELECT v.business_id FROM ${table} v JOIN businesses b ON b.id=v.business_id
    WHERE b.status='active' AND v.id=? AND v.guest_digest=? AND ${proof}
      AND NOT EXISTS(SELECT 1 FROM restore_quarantine)
      AND NOT EXISTS(SELECT 1 FROM guest_credential_states gs
        WHERE gs.business_id=v.business_id AND (gs.legacy_proof_revoked=1 OR gs.fully_revoked=1) AND (${revocationFilter}))
      AND NOT EXISTS(SELECT 1 FROM guest_credential_families gf
        WHERE gf.business_id=v.business_id AND (gf.legacy_proof_revoked=1 OR gf.fully_revoked=1) AND ${familyFilter})
    LIMIT 1) AND o.${column}=?`,
  visitId,tokenDigest,visitId)
}

export async function guestFinance(store: Store, visit: 'appointment' | 'walk-in', visitId: string, token: string | undefined,
  command?: { key: string; data: Record<string,unknown> }) {
  if (!validSecret(token)) throw new Rejected(404,'financial_resource_unavailable')
  const access = guestAccess(visit,visitId,await digest(token))
  const target = (visit==='appointment' ? 'a-' : 'w-')+visitId
  const row = await store.first<{ businessId: string; status: string; address: string | null; destinationVersion: number | null }>(
    query(`SELECT o.business_id AS businessId,o.description,o.mode,o.currency,o.original_minor AS originalMinor,
      min(o.required_minor,o.due_minor) AS requiredMinor,o.due_minor-o.settled_minor AS outstandingMinor,
      o.settled_minor AS acknowledgedMinor,o.refunded_minor AS refundedMinor,d.address,d.version AS destinationVersion
      FROM finance_obligations o LEFT JOIN finance_destinations d ON d.business_id=o.business_id
        AND d.version=(SELECT max(version) FROM finance_destinations WHERE business_id=o.business_id)
      WHERE o.id=? AND ${access.text}`,target,...access.values))
  if (!row) throw new Rejected(404,'financial_resource_unavailable')
  const { businessId,address,destinationVersion,...details } = row
  if (!command) return {
    ...details, address: address || null, destinationVersion,
    claims: await store.list(query(`SELECT a.amount_minor AS amountMinor,a.method,
      coalesce((SELECT state FROM finance_evidence_events WHERE business_id=e.business_id AND evidence_id=e.id ORDER BY version DESC LIMIT 1),
        'submitted') AS state
      FROM finance_attempts a JOIN finance_evidence e ON e.business_id=a.business_id AND e.attempt_id=a.id
      JOIN finance_commands c ON c.business_id=a.business_id AND c.id=a.id
      WHERE a.business_id=? AND a.obligation_id=? AND c.action='customer-claim' ORDER BY c.at DESC,a.id LIMIT 32`,businessId,target)),
  }
  const method = choice(command.data.method,['upi','bank'])
  const amount = integer(command.data.amount,1,moneyLimit)
  const ref = reference(command.data.reference)
  const destination = method==='upi' ? integer(command.data.destinationVersion,1,Number.MAX_SAFE_INTEGER) : null
  return submitFinance(store,{ business:businessId, actor:null, principal:'guest:'+target, key:command.key,
    action:'customer-claim', target,reason:'Synthetic customer claim' },
  obligationGuard(businessId,target,access),
  [method,amount,ref,destination],evidenceStatements(businessId,target,method,amount,ref,destination,'customer-claim'))
}

export async function financeDesk(store: Store, session: Session, business: string, branch: string, target?: string) {
  const branchValue = query('?',branch)
  const guard = financeGuard(session,business,'payment.read',branchValue)
  if (!(await store.first(query('SELECT 1 WHERE '+guard.text,...guard.values)))) {
    throw new Rejected(404,'financial_resource_unavailable')
  }
  const obligations = await store.list(query(`SELECT id,description,service_id AS serviceId,appointment_id AS appointmentId,
    customer_name AS customerName,currency,original_minor AS originalMinor,due_minor AS dueMinor,
    settled_minor AS settledMinor,refunded_minor AS refundedMinor,due_minor-settled_minor AS outstandingMinor
    FROM finance_obligations WHERE business_id=? AND branch_id=? AND (? IS NULL OR id=?) AND ${guard.text}
    ORDER BY opened_at DESC,id LIMIT 50`,business,branch,target??null,target??null,...guard.values))
  if (!target) return { obligations }
  if (obligations.length!==1) throw new Rejected(404,'financial_resource_unavailable')
  const matches = (alias: string) =>
    `WHERE ${alias}.business_id=? AND ${alias}.obligation_id=? AND ${guard.text}`
  const scope = [business,target,...guard.values] as const
  const evidence = await store.list(query(`SELECT e.id,e.reference,e.source,a.method,a.amount_minor AS amountMinor,a.destination_version AS destinationVersion,
    d.address AS destination,
    coalesce((SELECT max(version) FROM finance_evidence_events WHERE business_id=e.business_id AND evidence_id=e.id),0) AS version,
    coalesce((SELECT state FROM finance_evidence_events WHERE business_id=e.business_id AND evidence_id=e.id ORDER BY version DESC LIMIT 1),
      'submitted') AS state
    FROM finance_attempts a JOIN finance_evidence e ON e.business_id=a.business_id AND e.attempt_id=a.id
    LEFT JOIN finance_destinations d ON d.business_id=a.business_id AND d.version=a.destination_version
    JOIN finance_commands c ON c.business_id=a.business_id AND c.id=a.id
    ${matches('a')} ORDER BY state NOT IN ('submitted','under-review'),c.at DESC,a.id LIMIT 64`,...scope))
  const refunds = await store.list(query(`SELECT r.id,r.amount_minor AS amountMinor,r.state,r.version
    FROM finance_refunds r ${matches('r')} LIMIT 50`,...scope))
  const ledger = await store.list(query(`SELECT l.id,l.kind,l.amount_minor AS amountMinor,l.posted_at AS postedAt,c.reason
    FROM finance_ledger l JOIN finance_commands c ON c.business_id=l.business_id AND c.id=l.id
    ${matches('l')} ORDER BY l.posted_at DESC,l.id LIMIT 50`,...scope))
  return { obligations,evidence,refunds,ledger }
}

export async function financeSettings(store: Store, session: Session, business: string) {
  const guard = financeGuard(session,business,'settings.manage')
  if (!(await store.first(query('SELECT 1 WHERE '+guard.text,...guard.values)))) {
    throw new Rejected(404,'financial_resource_unavailable')
  }
  const destination = await store.first(query(`SELECT version,address FROM finance_destinations WHERE business_id=? AND ${guard.text}
    ORDER BY version DESC LIMIT 1`,business,...guard.values))
  const services = await store.list(query(`SELECT s.id,s.name,s.price_minor AS priceMinor,s.currency,p.mode,p.advance_minor AS advanceMinor
    FROM operation_services s LEFT JOIN finance_service_policy p ON p.business_id=s.business_id AND p.service_id=s.id
    WHERE s.business_id=? AND s.active=1 AND s.currency='INR' AND ${guard.text} ORDER BY s.name LIMIT 200`,business,...guard.values))
  return { destination,services }
}
export async function financeNavigation(store: Store, session: Session, business: string, branch: string) {
  const owner = financeGuard(session,business,'settings.manage')
  if (await store.first(query('SELECT 1 WHERE '+owner.text,...owner.values))) {
    return ['settings.manage',...delegatedCapabilities]
  }
  const member = workspaceGuard(session,business)
  const grants = await store.list<{ capability:string }>(query(`SELECT g.capability FROM finance_grants g
    JOIN memberships m ON m.business_id=g.business_id AND m.user_id=g.user_id
    WHERE g.business_id=? AND g.user_id=? AND g.branch_id=? AND g.granted_for=m.authority_since
      AND (m.role_id='administrator' OR ((m.role_id IS NULL OR m.role_id='receptionist') AND g.capability='payment.cash'
        AND EXISTS (SELECT 1 FROM branch_grants bg WHERE bg.business_id=g.business_id AND bg.user_id=g.user_id
          AND bg.branch_id=g.branch_id AND bg.role_id='receptionist'))) AND ${member.text}`,
  business,session.userId,branch,...member.values))
  return grants.map(grant=>grant.capability)
}
