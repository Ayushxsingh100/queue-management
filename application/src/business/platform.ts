import { and, DB_NOW, type Session } from '../identity/authority'
import { Rejected } from '../identity/protocol'
import { query, type Store } from '../persistence/d1/store'
import { choice, gateStatement, integer, moneyLimit, reason, resource, submitFinance } from './finance-authority'
import { invoiceAmounts, periodEnd } from './billing'
import { platformRead, platformWrite } from './platform-authority'
import { workspaceGuard } from './profile'
import { flag, text } from './operations-input'

const actions = [
  'approve-business','pause-public','resume-public','suspend-business','reactivate-business','pilot','announce',
  'edit-announcement','expire-announcement','open-support','close-support','draft-plan','publish-plan','retire-plan',
  'approve-request','reject-request','suspend-access','maintenance',
  'create-subscription-invoice','issue-subscription-invoice','correct-subscription-invoice','void-subscription-invoice',
  'record-subscription-payment','reverse-subscription-payment','set-tenant-integration',
] as const
const day = 86_400_000

export async function platformDashboard(store:Store,session:Session,params?:URLSearchParams) {
  const guard=await platformRead(store,session)
  const filter=' AND '+guard.text
  const today=Date.now()-day
  const search = params?.get('q')?.trim() ?? ''
  const statusFilter = params?.get('status')?.trim() ?? ''
  const limit = Math.min(50, Math.max(1, Number(params?.get('limit') ?? 25) || 25))
  const offset = Math.max(0, Number(params?.get('offset') ?? 0) || 0)
  const [businesses,totalFiltered,counts,bookings,walkIns,plans,requests,audit,policy,notices,support,
    subInvoices,subPayments,messagingRows,fanoutPending,integrationRows] = await Promise.all([
    store.list(query(`SELECT b.id,b.slug,b.status,coalesce(p.published,0) AS published,coalesce(r.approved,0) AS approved,
      e.plan_id AS plan,e.effective_state AS subscription,e.version AS periodVersion,e.period_end AS periodEnd,
      coalesce((SELECT sum(i.total_minor) FROM platform_subscription_invoices i WHERE i.business_id=b.id AND i.status='issued'),0) AS invoicedMinor,
      coalesce((SELECT sum(CASE WHEN pay.status='recorded' THEN pay.amount_minor ELSE -pay.amount_minor END)
        FROM platform_subscription_payments pay JOIN platform_subscription_invoices i ON i.id=pay.invoice_id
        WHERE pay.business_id=b.id AND i.status='issued'),0) AS settledMinor,
      coalesce((SELECT sum(CASE WHEN pay.status='recorded' THEN pay.amount_minor ELSE -pay.amount_minor END)
        FROM platform_subscription_payments pay LEFT JOIN platform_subscription_invoices i ON i.id=pay.invoice_id
        WHERE pay.business_id=b.id AND (pay.invoice_id IS NULL OR i.status='voided')),0) AS unappliedMinor,
      EXISTS(SELECT 1 FROM operation_branches ob WHERE ob.business_id=b.id AND ob.active=1) AS hasBranch,
      EXISTS(SELECT 1 FROM operation_staff os WHERE os.business_id=b.id AND os.active=1) AS hasStaff,
      EXISTS(SELECT 1 FROM operation_services osv WHERE osv.business_id=b.id AND osv.active=1) AS hasService,
      EXISTS(SELECT 1 FROM operation_calendars oc WHERE oc.business_id=b.id) AS hasCalendar
      FROM businesses b
      LEFT JOIN business_profiles p ON p.business_id=b.id LEFT JOIN platform_business_review r ON r.business_id=b.id
      LEFT JOIN platform_entitlements e ON e.business_id=b.id
      WHERE (?='' OR instr(lower(b.slug),lower(?))>0) AND (?='' OR b.status=?) ${filter}
      ORDER BY b.slug LIMIT ? OFFSET ?`, search, search, statusFilter, statusFilter, ...guard.values, limit, offset)),
    store.first<{ n: number }>(query(`SELECT count(*) AS n FROM businesses b
      WHERE (?='' OR instr(lower(b.slug),lower(?))>0) AND (?='' OR b.status=?) ${filter}`,
      search, search, statusFilter, statusFilter, ...guard.values)),
    store.first(query(`SELECT count(*) AS businesses,sum(status='active') AS active FROM businesses WHERE 1=1 ${filter}`,...guard.values)),
    store.first(query('SELECT count(*) AS n FROM appointments WHERE created_at>=?'+filter,today,...guard.values)),
    store.first(query("SELECT count(*) AS n FROM queue_entries WHERE source='walk-in' AND joined_at>=?"+filter,today,...guard.values)),
    store.list(query('SELECT * FROM commercial_catalog WHERE 1=1'+filter+' ORDER BY plan_id,version DESC LIMIT 50',...guard.values)),
    store.list(query(`SELECT r.id,r.business_id,r.plan_id,r.plan_version,r.state,
      coalesce(d.action_kind,'new') AS action_kind,coalesce(d.note,'') AS note
      FROM commercial_requests r LEFT JOIN commercial_request_details d ON d.business_id=r.business_id AND d.request_id=r.id
      WHERE 1=1 ${filter} ORDER BY r.id DESC LIMIT 50`,...guard.values)),
    store.list(query('SELECT id,action,reason,business_id,at FROM platform_audit WHERE 1=1'+filter+' ORDER BY at DESC LIMIT 50',...guard.values)),
    store.first(query('SELECT open,max_active FROM platform_pilot_policy WHERE singleton=1'+filter,...guard.values)),
    store.list(query(`SELECT n.id,coalesce(c.message_override,n.message) AS message,a.at,
      c.expires_at AS expiresAt,coalesce(c.archived,0) AS archived
      FROM platform_announcements n JOIN platform_audit a USING(id)
      LEFT JOIN platform_announcement_controls c ON c.id=n.id
      WHERE coalesce(c.archived,0)=0 AND (c.expires_at IS NULL OR c.expires_at>${DB_NOW}) ${filter}
      ORDER BY a.at DESC LIMIT 20`,...guard.values)),
    store.list(query(`SELECT s.id,s.business_id,s.category,s.status,sr.note AS resolutionNote,sr.resolved_at AS resolvedAt
      FROM platform_support s LEFT JOIN platform_support_resolutions sr ON sr.id=s.id
      WHERE 1=1 ${filter} ORDER BY s.status DESC,s.id DESC LIMIT 40`,...guard.values)),
    store.list(query(`SELECT i.id,i.business_id AS businessId,b.slug,i.invoice_number AS invoiceNumber,
      i.period_kind AS periodKind,i.period_version AS periodVersion,i.status,i.plan_id AS planId,i.plan_name AS planName,
      i.period_start AS periodStart,i.period_end AS periodEnd,i.subtotal_minor AS subtotalMinor,
      i.discount_minor AS discountMinor,i.tax_bps AS taxBps,i.tax_minor AS taxMinor,i.total_minor AS totalMinor,
      i.currency,i.issued_at AS issuedAt,i.created_at AS createdAt
      FROM platform_subscription_invoices i JOIN businesses b ON b.id=i.business_id
      WHERE 1=1 ${filter} ORDER BY i.created_at DESC LIMIT 50`, ...guard.values)),
    store.list(query(`SELECT p.id,p.business_id AS businessId,b.slug,p.invoice_id AS invoiceId,p.period_version AS periodVersion,
      p.amount_minor AS amountMinor,p.currency,p.method,p.reference,p.status,p.reverses_payment_id AS reversesPaymentId,p.recorded_at AS recordedAt
      FROM platform_subscription_payments p JOIN businesses b ON b.id=p.business_id
      WHERE 1=1 ${filter} ORDER BY p.recorded_at DESC LIMIT 50`, ...guard.values)),
    store.list<{ state: string; total: number; retried: number }>(query(
      `SELECT state,count(*) AS total,sum(CASE WHEN attempts>1 THEN 1 ELSE 0 END) AS retried
       FROM communication_outbox WHERE 1=1 ${filter} GROUP BY state`, ...guard.values)),
    store.first<{ pending: number }>(query(
      `SELECT count(*) AS pending FROM communication_fanout WHERE completed=0 ${filter}`, ...guard.values)),
    store.list(query(`SELECT b.id AS businessId,b.slug,
      coalesce(pol.integrations_enabled,1) AS integrationsEnabled,
      coalesce(pol.allowed_capabilities,'["appointments.read"]') AS allowedCapabilities,
      coalesce(w.mode,'disabled') AS webhookMode,
      (SELECT count(*) FROM integration_credentials k WHERE k.business_id=b.id AND k.revoked_at IS NULL AND k.expires_at>${DB_NOW}) AS activeCredentials,
      (SELECT count(*) FROM integration_credentials k WHERE k.business_id=b.id AND k.revoked_at IS NOT NULL) AS revokedCredentials,
      (SELECT count(*) FROM integration_event_outbox o WHERE o.business_id=b.id AND o.status='pending') AS pendingEvents,
      (SELECT count(*) FROM integration_event_outbox o WHERE o.business_id=b.id AND o.status='delivered') AS deliveredEvents,
      (SELECT count(*) FROM integration_event_outbox o WHERE o.business_id=b.id AND o.status='failed') AS failedEvents
      FROM businesses b
      LEFT JOIN platform_integration_policies pol ON pol.business_id=b.id
      LEFT JOIN local_webhook_endpoints w ON w.business_id=b.id
      WHERE 1=1 ${filter} ORDER BY b.slug LIMIT 100`, ...guard.values)),
  ])
  const msgCounts = Object.fromEntries(messagingRows.map(row => [row.state, { total: row.total, retried: row.retried }]))
  return {
    businesses: (businesses as Record<string, unknown>[]).map(b => {
      const done = Number(Boolean(b.published)) + Number(Boolean(b.hasBranch)) + Number(Boolean(b.hasStaff)) +
        Number(Boolean(b.hasService)) + Number(Boolean(b.hasCalendar)) + Number(Boolean(b.approved))
      return {
        ...b,
        onboardingProgress: {
          stepsDone: done, totalSteps: 6,
          published: Boolean(b.published), hasBranch: Boolean(b.hasBranch), hasStaff: Boolean(b.hasStaff),
          hasService: Boolean(b.hasService), hasCalendar: Boolean(b.hasCalendar), reviewApproved: Boolean(b.approved),
        },
      }
    }),
    pagination: { limit, offset, total: totalFiltered?.n ?? businesses.length },
    counts,bookings,walkIns,plans,requests,audit,policy,notices,support,
    subscriptionInvoices: subInvoices,
    subscriptionPayments: subPayments,
    messagingUsage: {
      localEventsTotal: messagingRows.reduce((s, r) => s + r.total, 0),
      pending: msgCounts.pending?.total ?? 0,
      recorded: msgCounts.recorded?.total ?? 0,
      suppressed: msgCounts.suppressed?.total ?? 0,
      stale: msgCounts.stale?.total ?? 0,
      failed: msgCounts.failed?.total ?? 0,
      retriedAttempts: messagingRows.reduce((s, r) => s + (r.retried ?? 0), 0),
      fanoutPending: fanoutPending?.pending ?? 0,
      externalDeliveryEnabled: false,
    },
    integrations: integrationRows.map(row => {
      const r = row as Record<string, unknown>
      return {
        ...r,
        integrationsEnabled: Boolean(r.integrationsEnabled),
        allowedCapabilities: JSON.parse(String(r.allowedCapabilities)),
      }
    }),
    health:{database:'reachable',hostedMetrics:'unavailable',externalIntegrations:'disabled'},
  }
}

export async function changePlatform(store:Store,session:Session,data:Record<string,unknown>) {
  await platformRead(store,session)
  const action=choice(data.action,actions)
  const why=reason(data.reason)
  const always=query('1')
  if (action==='pilot') {
    const open=integer(data.open,0,1),maximum=integer(data.maximum,0,5)
    return platformWrite(store,session,null,action,why,always,(audit,gate)=>[
      query(`INSERT INTO platform_pilot_policy SELECT 1,?,?,? WHERE ${gate.text}
        ON CONFLICT(singleton) DO UPDATE SET open=excluded.open,max_active=excluded.max_active,audit_id=excluded.audit_id`,
      open,maximum,audit,...gate.values),
    ])
  }
  if (action==='announce') {
    const message=text(data.message,400,true)
    const expiresAt = data.expiresAt == null ? null : integer(data.expiresAt, Date.now(), 8_640_000_000_000_000)
    return platformWrite(store,session,null,action,why,always,(audit,gate)=>[
      gateStatement('INSERT INTO platform_announcements SELECT ?,?',[audit,message],gate),
      ...(expiresAt !== null ? [query(`INSERT INTO platform_announcement_controls(id,message_override,expires_at,archived,updated_by,updated_at)
        SELECT ?,NULL,?,0,?,${DB_NOW} WHERE ${gate.text}`, audit, expiresAt, session.userId, ...gate.values)] : []),
    ])
  }
  if (action==='edit-announcement' || action==='expire-announcement') {
    const announcementId=resource(data.announcementId)
    const messageOverride = action==='edit-announcement' ? text(data.message,400,true) : null
    const archived = action==='expire-announcement' ? 1 : 0
    const guard=query('EXISTS(SELECT 1 FROM platform_announcements WHERE id=?)',announcementId)
    return platformWrite(store,session,null,action,why,guard,(_audit,gate)=>[
      query(`INSERT INTO platform_announcement_controls(id,message_override,expires_at,archived,updated_by,updated_at)
        SELECT ?,?,NULL,?,?,${DB_NOW} WHERE ${gate.text}
        ON CONFLICT(id) DO UPDATE SET
          message_override=coalesce(excluded.message_override,platform_announcement_controls.message_override),
          archived=excluded.archived,updated_by=excluded.updated_by,updated_at=excluded.updated_at`,
      announcementId, messageOverride, archived, session.userId, ...gate.values),
    ])
  }
  if (action==='maintenance') {
    const task=choice(data.task,['expired-challenges','expired-sessions'])
    const due=task==='expired-challenges'?`SELECT id FROM webauthn_challenges WHERE expires_at<=${DB_NOW} ORDER BY expires_at LIMIT 30`:
      `SELECT token_digest FROM sessions WHERE expires_at<=${DB_NOW} ORDER BY expires_at LIMIT 30`
    const table=task==='expired-challenges'?'webauthn_challenges':'sessions'
    const key=task==='expired-challenges'?'id':'token_digest'
    return platformWrite(store,session,null,'maintenance.'+task,why,query('1'),(_audit,gate)=>[
      query(`DELETE FROM ${table} WHERE ${key} IN(${due}) AND ${gate.text}`,...gate.values),
    ])
  }
  if (action==='draft-plan'||action==='publish-plan'||action==='retire-plan') return changePlan(store,session,action,why,data)
  if (action==='create-subscription-invoice'||action==='issue-subscription-invoice'||
      action==='correct-subscription-invoice'||action==='void-subscription-invoice') {
    return changeSubscriptionInvoice(store,session,action,why,data)
  }
  if (action==='record-subscription-payment'||action==='reverse-subscription-payment') {
    return changeSubscriptionPayment(store,session,action,why,data)
  }
  if (action==='set-tenant-integration') {
    const target=resource(data.business)
    const enabled=flag(data.enabled)
    const revokeCredentials=data.revokeCredentials===true
    const capabilitiesRaw = Array.isArray(data.capabilities) ? data.capabilities : ['appointments.read']
    const capabilities = [...new Set(capabilitiesRaw.map(c => choice(c, ['appointments.read'])))]
    const tenant=query('EXISTS(SELECT 1 FROM businesses WHERE id=?)',target)
    return platformWrite(store,session,target,action,why,tenant,(audit,gate)=>[
      query(`INSERT INTO platform_integration_policies SELECT ?,?,?,?,?,?,${DB_NOW} WHERE ${gate.text}
        ON CONFLICT(business_id) DO UPDATE SET integrations_enabled=excluded.integrations_enabled,
          allowed_capabilities=excluded.allowed_capabilities,reason=excluded.reason,
          updated_by=excluded.updated_by,audit_id=excluded.audit_id,updated_at=excluded.updated_at`,
      target,enabled,JSON.stringify(capabilities),why,session.userId,audit,...gate.values),
      ...(revokeCredentials ? [
        query(`UPDATE integration_credentials SET revoked_at=${DB_NOW}
          WHERE business_id=? AND revoked_at IS NULL AND ${gate.text}`, target, ...gate.values),
      ] : []),
      ...(!enabled ? [
        query(`UPDATE local_webhook_endpoints SET mode='disabled',generation=generation+1
          WHERE business_id=? AND mode<>'disabled' AND ${gate.text}`, target, ...gate.values),
      ] : []),
    ])
  }
  const target=resource(data.business)
  const tenant=query('EXISTS(SELECT 1 FROM businesses WHERE id=?)',target)
  if (action==='approve-request'||action==='reject-request'||action==='suspend-access') {
    return changeCommercialAccess(store,session,target,action,why,data)
  }
  if (action==='open-support') {
    const category=choice(data.category,['onboarding','operations','integration'])
    return platformWrite(store,session,target,action,why,tenant,(audit,gate)=>[
      gateStatement("INSERT INTO platform_support SELECT ?,?,?,'open'",[audit,target,category],gate),
    ])
  }
  if (action==='close-support') {
    const ticket=resource(data.ticket)
    const guard=query("EXISTS(SELECT 1 FROM platform_support WHERE id=? AND business_id=? AND status='open')",ticket,target)
    return platformWrite(store,session,target,action,why,guard,(_audit,gate)=>[
      query("UPDATE platform_support SET status='closed' WHERE id=? AND business_id=? AND "+gate.text,ticket,target,...gate.values),
      query(`INSERT INTO platform_support_resolutions(id,note,resolved_by,resolved_at)
        SELECT ?,?,?,${DB_NOW} WHERE ${gate.text}
        ON CONFLICT(id) DO UPDATE SET note=excluded.note,resolved_by=excluded.resolved_by,resolved_at=excluded.resolved_at`,
      ticket, why, session.userId, ...gate.values),
    ])
  }
  if (action==='approve-business') return platformWrite(store,session,target,action,why,tenant,(audit,gate)=>[
    gateStatement('INSERT INTO platform_business_review SELECT ?,1,?',[target,audit],gate),
  ])
  const safeToSuspend=query(`NOT EXISTS(SELECT 1 FROM queue_entries WHERE business_id=? AND status IN ('waiting','called','serving'))
    AND NOT EXISTS(SELECT 1 FROM appointments WHERE business_id=? AND status IN ('checked-in','waiting','serving'))`,target,target)
  const approval=query('EXISTS(SELECT 1 FROM platform_business_review WHERE business_id=? AND approved=1)',target)
  const canReactivate=and(approval,query(`EXISTS(SELECT 1 FROM businesses WHERE id=? AND status='suspended')
    AND NOT EXISTS(SELECT 1 FROM platform_pilot_policy p WHERE p.singleton=1 AND
      (p.open=0 OR (SELECT count(*) FROM businesses WHERE status='active')>=p.max_active))`,target))
  const guard=and(tenant,action==='suspend-business'?safeToSuspend:action==='reactivate-business'?canReactivate:always)
  if (action==='resume-public') return platformWrite(store,session,target,action,why,approval,(_audit,gate)=>[
    query('DELETE FROM platform_public_holds WHERE business_id=? AND '+gate.text,target,...gate.values),
  ])
  return platformWrite(store,session,target,action,why,guard,(audit,gate)=>[
    action==='reactivate-business'?query("UPDATE businesses SET status='active' WHERE id=? AND "+gate.text,target,...gate.values):
      query('UPDATE business_profiles SET published=0,version=version+1,updated_at='+DB_NOW+
        ' WHERE business_id=? AND '+gate.text,target,...gate.values),
    ...(action==='suspend-business'?[query("UPDATE businesses SET status='suspended' WHERE id=? AND "+gate.text,target,...gate.values)]:[]),
    ...(action==='pause-public'||action==='suspend-business'?[query(
      `INSERT INTO platform_public_holds SELECT ?,? WHERE ${gate.text}
       ON CONFLICT(business_id) DO UPDATE SET audit_id=excluded.audit_id`,target,audit,...gate.values)]:[]),
  ])
}

async function changeSubscriptionInvoice(
  store: Store,
  session: Session,
  action: 'create-subscription-invoice' | 'issue-subscription-invoice' | 'correct-subscription-invoice' | 'void-subscription-invoice',
  why: string,
  data: Record<string, unknown>,
) {
  const business = resource(data.business)
  if (action === 'create-subscription-invoice') {
    const periodVersion = integer(data.periodVersion ?? 1, 1, 1_000_000)
    const period = await store.first<{
      planId: string; planName: string; periodStart: number; periodEnd: number; priceMinor: number; periodKind: 'commercial' | 'demo'
    }>(query(
      `SELECT c.plan_id AS planId,p.name AS planName,c.period_start AS periodStart,c.period_end AS periodEnd,
         p.price_minor AS priceMinor,'commercial' AS periodKind
       FROM commercial_access_periods c JOIN commercial_plans p ON p.plan_id=c.plan_id AND p.version=c.plan_version
       WHERE c.business_id=? AND c.version=?
       UNION ALL
       SELECT s.plan_id,p.name,s.period_start,s.period_end,p.price_minor,'demo'
       FROM platform_subscription_periods s JOIN platform_plan_versions p ON p.business_id=s.business_id AND p.id=s.plan_id
       WHERE s.business_id=? AND s.version=? AND NOT EXISTS(SELECT 1 FROM commercial_access_periods c WHERE c.business_id=s.business_id)
       LIMIT 1`, business, periodVersion, business, periodVersion))
    if (!period) throw new Rejected(404, 'subscription_period_unavailable')
    const subtotal = data.subtotalMinor !== undefined ? integer(data.subtotalMinor, 0, moneyLimit) : period.priceMinor
    const discount = integer(data.discountMinor ?? 0, 0, subtotal)
    const taxBps = integer(data.taxBps ?? 0, 0, 10000)
    const amounts = invoiceAmounts(subtotal, 1, discount, taxBps)
    const invoiceId = crypto.randomUUID()
    const seqRow = await store.first<{ n: number }>(query('SELECT count(*)+1 AS n FROM platform_subscription_invoices'))
    const number = `SYN-SUB-${String(seqRow?.n ?? 1).padStart(6, '0')}-${invoiceId.slice(0, 4).toUpperCase()}`
    const snapshot = JSON.stringify({
      synthetic: true, statutoryGst: false, businessId: business, planId: period.planId, planName: period.planName,
      periodKind: period.periodKind, periodVersion, periodStart: period.periodStart, periodEnd: period.periodEnd,
      subtotalMinor: amounts.subtotal, discountMinor: discount, taxBps, taxMinor: amounts.tax, totalMinor: amounts.total, currency: 'INR',
    })
    const guard = query('EXISTS(SELECT 1 FROM businesses WHERE id=?)', business)
    return platformWrite(store, session, business, action, why, guard, (audit, gate) => [
      query(`INSERT INTO platform_subscription_invoices(
          id,business_id,invoice_number,period_kind,period_version,status,plan_id,plan_name,
          period_start,period_end,subtotal_minor,discount_minor,tax_bps,tax_minor,total_minor,currency,
          snapshot_json,issued_at,created_by,audit_id,created_at
        )
        SELECT ?,?,?,?,?,'draft',?,?,?,?,?,?,?,?,?,?,?,NULL,?,?,${DB_NOW} WHERE ${gate.text}`,
      invoiceId, business, number, period.periodKind, periodVersion, period.planId, period.planName,
      period.periodStart, period.periodEnd, amounts.subtotal, discount, taxBps, amounts.tax, amounts.total,
      'INR', snapshot, session.userId, audit, ...gate.values),
      query(`INSERT INTO platform_subscription_invoice_events(
          id,invoice_id,version,action,note,total_minor,snapshot_json,actor_id,audit_id,at
        )
        SELECT ?,?,1,'created',?,?,?,?,?,${DB_NOW} WHERE ${gate.text}`,
      crypto.randomUUID(), invoiceId, why, amounts.total, snapshot, session.userId, audit, ...gate.values),
    ])
  }

  const invoiceId = resource(data.invoiceId)
  const existing = await store.first<{
    id: string; status: string; periodKind: string; periodVersion: number; planId: string; planName: string
    periodStart: number; periodEnd: number; subtotalMinor: number; discountMinor: number; taxBps: number
    taxMinor: number; totalMinor: number; snapshot: string; maxEvent: number
  }>(query(
    `SELECT i.id,i.status,i.period_kind AS periodKind,i.period_version AS periodVersion,i.plan_id AS planId,
       i.plan_name AS planName,i.period_start AS periodStart,i.period_end AS periodEnd,i.subtotal_minor AS subtotalMinor,
       i.discount_minor AS discountMinor,i.tax_bps AS taxBps,i.tax_minor AS taxMinor,i.total_minor AS totalMinor,
       i.snapshot_json AS snapshot,
       coalesce((SELECT max(version) FROM platform_subscription_invoice_events e WHERE e.invoice_id=i.id),0) AS maxEvent
     FROM platform_subscription_invoices i WHERE i.id=? AND i.business_id=?`, invoiceId, business))
  if (!existing) throw new Rejected(404, 'invoice_unavailable')

  if (action === 'issue-subscription-invoice') {
    const guard = query(`EXISTS(SELECT 1 FROM platform_subscription_invoices WHERE id=? AND business_id=? AND status='draft')`, invoiceId, business)
    return platformWrite(store, session, business, action, why, guard, (audit, gate) => [
      query(`UPDATE platform_subscription_invoices SET status='issued',issued_at=${DB_NOW}
        WHERE id=? AND business_id=? AND status='draft' AND ${gate.text}`, invoiceId, business, ...gate.values),
      query(`INSERT INTO platform_subscription_invoice_events
        SELECT ?,?,?,'issued',?,?,?, ?,?,${DB_NOW} WHERE ${gate.text}`,
      crypto.randomUUID(), invoiceId, existing.maxEvent + 1, why, existing.totalMinor, existing.snapshot, session.userId, audit, ...gate.values),
    ])
  }

  if (action === 'void-subscription-invoice') {
    const guard = query(`EXISTS(SELECT 1 FROM platform_subscription_invoices WHERE id=? AND business_id=? AND status IN ('draft','issued'))`, invoiceId, business)
    return platformWrite(store, session, business, action, why, guard, (audit, gate) => [
      query(`UPDATE platform_subscription_invoices SET status='voided'
        WHERE id=? AND business_id=? AND status IN ('draft','issued') AND ${gate.text}`, invoiceId, business, ...gate.values),
      query(`INSERT INTO platform_subscription_invoice_events
        SELECT ?,?,?,'voided',?,?,?, ?,?,${DB_NOW} WHERE ${gate.text}`,
      crypto.randomUUID(), invoiceId, existing.maxEvent + 1, why, existing.totalMinor, existing.snapshot, session.userId, audit, ...gate.values),
    ])
  }

  // correct-subscription-invoice (only on draft; issued invoices must be voided and reissued to preserve immutable snapshots)
  if (existing.status !== 'draft') throw new Rejected(409, 'issued_invoice_requires_void_and_reissue')
  const subtotal = data.subtotalMinor !== undefined ? integer(data.subtotalMinor, 0, moneyLimit) : existing.subtotalMinor
  const discount = data.discountMinor !== undefined ? integer(data.discountMinor, 0, subtotal) : existing.discountMinor
  const taxBps = data.taxBps !== undefined ? integer(data.taxBps, 0, 10000) : existing.taxBps
  const amounts = invoiceAmounts(subtotal, 1, discount, taxBps)
  const snapshot = JSON.stringify({
    synthetic: true, statutoryGst: false, businessId: business, planId: existing.planId, planName: existing.planName,
    periodKind: existing.periodKind, periodVersion: existing.periodVersion, periodStart: existing.periodStart, periodEnd: existing.periodEnd,
    subtotalMinor: amounts.subtotal, discountMinor: discount, taxBps, taxMinor: amounts.tax, totalMinor: amounts.total, currency: 'INR',
  })
  const guard = query(`EXISTS(SELECT 1 FROM platform_subscription_invoices WHERE id=? AND business_id=? AND status='draft')`, invoiceId, business)
  return platformWrite(store, session, business, action, why, guard, (audit, gate) => [
    query(`UPDATE platform_subscription_invoices
      SET subtotal_minor=?,discount_minor=?,tax_bps=?,tax_minor=?,total_minor=?,snapshot_json=?
      WHERE id=? AND business_id=? AND status='draft' AND ${gate.text}`,
    amounts.subtotal, discount, taxBps, amounts.tax, amounts.total, snapshot, invoiceId, business, ...gate.values),
    query(`INSERT INTO platform_subscription_invoice_events
      SELECT ?,?,?,'corrected',?,?,?, ?,?,${DB_NOW} WHERE ${gate.text}`,
    crypto.randomUUID(), invoiceId, existing.maxEvent + 1, why, amounts.total, snapshot, session.userId, audit, ...gate.values),
  ])
}

async function changeSubscriptionPayment(
  store: Store,
  session: Session,
  action: 'record-subscription-payment' | 'reverse-subscription-payment',
  why: string,
  data: Record<string, unknown>,
) {
  const business = resource(data.business)
  if (action === 'record-subscription-payment') {
    const periodVersion = integer(data.periodVersion ?? 1, 1, 1_000_000)
    const invoiceId = data.invoiceId ? resource(data.invoiceId) : null
    const amountMinor = integer(data.amountMinor, 1, moneyLimit)
    const method = choice(data.method, ['synthetic-bank', 'synthetic-upi', 'waived', 'trial-credit'])
    const reference = text(data.reference, 80, true)
    if (reference.length < 3) throw new Rejected(400, 'invalid_operation_details')
    const hasPeriod = await store.first(query(
      `SELECT 1 FROM commercial_access_periods WHERE business_id=? AND version=?
       UNION ALL SELECT 1 FROM platform_subscription_periods WHERE business_id=? AND version=? LIMIT 1`,
      business, periodVersion, business, periodVersion))
    if (!hasPeriod) throw new Rejected(404, 'subscription_period_unavailable')
    if (invoiceId) {
      const inv = await store.first<{ status: string; totalMinor: number; paidMinor: number }>(query(
        `SELECT i.status,i.total_minor AS totalMinor,
           coalesce((SELECT sum(CASE WHEN p.status='recorded' THEN p.amount_minor ELSE -p.amount_minor END)
             FROM platform_subscription_payments p WHERE p.invoice_id=i.id),0) AS paidMinor
         FROM platform_subscription_invoices i WHERE i.id=? AND i.business_id=? AND i.period_version=?`,
        invoiceId, business, periodVersion))
      if (!inv || inv.status !== 'issued') throw new Rejected(409, 'invoice_not_payable')
      if (inv.paidMinor + amountMinor > inv.totalMinor) throw new Rejected(409, 'payment_exceeds_invoice_balance')
    }
    const guard = and(
      query('EXISTS(SELECT 1 FROM businesses WHERE id=?)', business),
      query(`(EXISTS(SELECT 1 FROM commercial_access_periods WHERE business_id=? AND version=?)
        OR EXISTS(SELECT 1 FROM platform_subscription_periods WHERE business_id=? AND version=?))`,
      business, periodVersion, business, periodVersion),
      invoiceId ? query(`EXISTS(SELECT 1 FROM platform_subscription_invoices i
        WHERE i.id=? AND i.business_id=? AND i.period_version=? AND i.status='issued'
          AND ? + coalesce((SELECT sum(CASE WHEN p.status='recorded' THEN p.amount_minor ELSE -p.amount_minor END)
            FROM platform_subscription_payments p WHERE p.invoice_id=i.id),0) <= i.total_minor)`,
      invoiceId, business, periodVersion, amountMinor) : query('1'),
    )
    const paymentId = crypto.randomUUID()
    return platformWrite(store, session, business, action, why, guard, (audit, gate) => [
      query(`INSERT INTO platform_subscription_payments
        SELECT ?,?,?,?,?,'INR',?,?,'recorded',NULL,?,?,${DB_NOW} WHERE ${gate.text}`,
      paymentId, business, invoiceId, periodVersion, amountMinor, method, reference, session.userId, audit, ...gate.values),
    ])
  }
  const paymentId = resource(data.paymentId)
  const original = await store.first<{ invoiceId: string | null; periodVersion: number; amountMinor: number; method: string; reference: string }>(query(
    `SELECT invoice_id AS invoiceId,period_version AS periodVersion,amount_minor AS amountMinor,method,reference
     FROM platform_subscription_payments WHERE id=? AND business_id=? AND status='recorded'`, paymentId, business))
  if (!original) throw new Rejected(404, 'payment_unavailable')
  const guard = query(`EXISTS(SELECT 1 FROM platform_subscription_payments WHERE id=? AND business_id=? AND status='recorded')
    AND NOT EXISTS(SELECT 1 FROM platform_subscription_payments WHERE reverses_payment_id=?)`, paymentId, business, paymentId)
  return platformWrite(store, session, business, action, why, guard, (audit, gate) => [
    query(`INSERT INTO platform_subscription_payments
      SELECT ?,?,?,?,?,'INR',?,?,'reversed',?,?,?,${DB_NOW} WHERE ${gate.text}`,
    crypto.randomUUID(), business, original.invoiceId, original.periodVersion, original.amountMinor,
    original.method, original.reference, paymentId, session.userId, audit, ...gate.values),
  ])
}

async function changePlan(store:Store,session:Session,action:'draft-plan'|'publish-plan'|'retire-plan',why:string,data:Record<string,unknown>) {
  const plan=resource(data.plan)
  if (action==='draft-plan') {
    const name=text(data.name,65,true), description=text(data.description,240,true)
    if (!/^Draft /i.test(name)) throw new Rejected(400,'synthetic_plan_name_required')
    const payload=[name,description,choice(data.interval,['monthly','annual']),integer(data.price,0,moneyLimit),integer(data.trialDays,0,90),
      ...['staff','branch','service','booking'].map(key=>integer(data[key],0,1000)),
      ...['queue','analytics','integration'].map(key=>integer(data[key],0,1))]
    return platformWrite(store,session,null,action,why,query('1'),(audit,gate)=>[
      gateStatement('INSERT INTO commercial_plans SELECT ?, (SELECT coalesce(max(version),0)+1 FROM commercial_plans WHERE plan_id=?), '+
        [...payload,audit].map(()=>'?').join(','),[plan,plan,...payload,audit],gate),
    ])
  }
  const version=integer(data.version,1,1_000_000)
  const next=action==='publish-plan'?'published':'retired'
  return platformWrite(store,session,null,action,why,
    query('EXISTS(SELECT 1 FROM commercial_catalog WHERE plan_id=? AND version=? AND state=?)',plan,version,
      next==='published'?'draft':'published'),(audit,gate)=>[
      gateStatement('INSERT INTO commercial_plan_events SELECT ?,?,?,?',[plan,version,next,audit],gate),
    ])
}

async function changeCommercialAccess(store:Store,session:Session,business:string,
  action:'approve-request'|'reject-request'|'suspend-access',why:string,data:Record<string,unknown>) {
  if (action==='suspend-access') {
    const version=integer(data.version,1,1_000_000)
    const current=query('EXISTS(SELECT max(version) FROM commercial_access_periods WHERE business_id=? HAVING max(version)=?)',
      business,version)
    return platformWrite(store,session,business,action,why,current,(audit,gate)=>[
      query(`INSERT INTO commercial_access_periods
        SELECT business_id,version+1,NULL,plan_id,plan_version,'suspended',${DB_NOW},${DB_NOW}+1,?
        FROM commercial_access_periods WHERE business_id=? AND version=? AND ${gate.text}`,
      audit,business,version,...gate.values),
    ])
  }
  const request=resource(data.request)
  const reqKind = await store.first<{ actionKind: string }>(query(
    `SELECT coalesce(d.action_kind,'new') AS actionKind FROM commercial_requests r
     LEFT JOIN commercial_request_details d ON d.business_id=r.business_id AND d.request_id=r.id
     WHERE r.business_id=? AND r.id=?`, business, request))
  const isCancel = reqKind?.actionKind === 'cancel'
  const choiceMode=action==='approve-request'?choice(data.mode,['trial','complimentary']):null
  const guard=and(
    query(`EXISTS(SELECT 1 FROM commercial_requests r JOIN commercial_catalog p ON p.plan_id=r.plan_id AND p.version=r.plan_version
      WHERE r.business_id=? AND r.id=? AND r.state='requested' AND (? IS NULL OR ?=1 OR p.state='published')
        AND (? IS NOT 'trial' OR ?=1 OR p.trial_days>0))`,
    business, request, choiceMode, Number(isCancel), choiceMode, Number(isCancel)),
    choiceMode==='trial' && !isCancel ? query("NOT EXISTS(SELECT 1 FROM commercial_access_periods WHERE business_id=? AND mode='trial')",business):query('1'),
  )
  const now=Date.now()
  return platformWrite(store,session,business,action,why,guard,(audit,gate)=>[
    ...(choiceMode && !isCancel ? [query(`INSERT INTO commercial_access_periods
      SELECT r.business_id,(SELECT coalesce(max(version),0)+1 FROM commercial_access_periods WHERE business_id=r.business_id),
        r.id,r.plan_id,r.plan_version,?,?,CASE WHEN ?='trial' THEN ?+p.trial_days*?
          WHEN p.interval='monthly' THEN ? ELSE ? END,?
      FROM commercial_requests r JOIN commercial_plans p ON p.plan_id=r.plan_id AND p.version=r.plan_version
      WHERE r.business_id=? AND r.id=? AND ${gate.text}`,
    choiceMode,now,choiceMode,now,day,periodEnd(now,'monthly'),periodEnd(now,'annual'),audit,business,request,...gate.values)] : []),
    ...(action==='approve-request' && isCancel ? [query(`INSERT INTO commercial_access_periods
      SELECT business_id,version+1,?,plan_id,plan_version,'suspended',${DB_NOW},${DB_NOW}+1,?
      FROM commercial_access_periods WHERE business_id=? AND version=(SELECT max(version) FROM commercial_access_periods WHERE business_id=?) AND ${gate.text}`,
    request,audit,business,business,...gate.values)] : []),
    query('UPDATE commercial_requests SET state=? WHERE business_id=? AND id=? AND '+gate.text,
      action==='approve-request'?'approved':'rejected',business,request,...gate.values),
  ])
}

export async function tenantPlans(store:Store,session:Session,business:string) {
  const guard=workspaceGuard(session,business)
  if (!await store.first(query('SELECT 1 WHERE '+guard.text,...guard.values))) throw new Rejected(404,'workspace_unavailable')
  const [plans,requests,periods,effective,invoices,payments]=await Promise.all([
    store.list(query(`SELECT plan_id,version,name,description,interval,price_minor,trial_days,staff_limit,branch_limit,service_limit,
      booking_limit,queue_feature,analytics_feature,integration_feature FROM commercial_catalog WHERE state='published'
      AND ${guard.text} ORDER BY plan_id,version DESC LIMIT 50`,...guard.values)),
    store.list(query(`SELECT r.id,r.plan_id,r.plan_version,r.state,
      coalesce(d.action_kind,'new') AS actionKind,coalesce(d.note,'') AS note,coalesce(d.created_at,0) AS createdAt
      FROM commercial_requests r LEFT JOIN commercial_request_details d ON d.business_id=r.business_id AND d.request_id=r.id
      WHERE r.business_id=? AND ${guard.text} ORDER BY r.id DESC LIMIT 30`,business,...guard.values)),
    store.list(query(`SELECT p.version,p.plan_id AS planId,c.name AS planName,p.mode,p.period_start AS periodStart,p.period_end AS periodEnd
      FROM commercial_access_periods p LEFT JOIN commercial_plans c ON c.plan_id=p.plan_id AND c.version=p.plan_version
      WHERE p.business_id=? AND ${guard.text} ORDER BY p.version DESC LIMIT 20`,business,...guard.values)),
    store.first(query(`SELECT * FROM platform_entitlements WHERE business_id=? AND ${guard.text}`,business,...guard.values)),
    store.list(query(`SELECT id,invoice_number AS invoiceNumber,period_version AS periodVersion,status,plan_name AS planName,
      period_start AS periodStart,period_end AS periodEnd,subtotal_minor AS subtotalMinor,discount_minor AS discountMinor,
      tax_bps AS taxBps,tax_minor AS taxMinor,total_minor AS totalMinor,currency,issued_at AS issuedAt
      FROM platform_subscription_invoices WHERE business_id=? AND status IN ('issued','voided') AND ${guard.text}
      ORDER BY created_at DESC LIMIT 20`, business, ...guard.values)),
    store.list(query(`SELECT id,invoice_id AS invoiceId,period_version AS periodVersion,amount_minor AS amountMinor,
      currency,method,reference,status,recorded_at AS recordedAt
      FROM platform_subscription_payments WHERE business_id=? AND ${guard.text}
      ORDER BY recorded_at DESC LIMIT 20`, business, ...guard.values)),
  ])
  return {plans,requests,periods,effective,invoices,payments}
}

export async function tenantPlanRequest(store:Store,session:Session,business:string,key:string,data:Record<string,unknown>) {
  const plan=resource(data.plan)
  const version=integer(data.version,1,1_000_000)
  const actionKind=choice(data.actionKind ?? 'new', ['new','upgrade','downgrade','cancel'])
  const why = reason(data.reason)
  const guard=and(workspaceGuard(session,business,'owner'),
    actionKind==='cancel'
      ? query(`EXISTS(SELECT 1 FROM commercial_access_periods WHERE business_id=? AND plan_id=? AND plan_version=? AND mode<>'suspended')`, business, plan, version)
      : query("EXISTS(SELECT 1 FROM commercial_catalog WHERE plan_id=? AND version=? AND state='published')", plan, version))
  return submitFinance(store,{business,actor:session.userId,principal:session.userId,key,action:'request-commercial-plan',
    target:plan,reason:why},guard,[version,actionKind],(id,gate)=>[
    gateStatement("INSERT INTO commercial_requests(id,business_id,plan_id,plan_version) SELECT ?,?,?,?",[id,business,plan,version],gate),
    gateStatement(`INSERT INTO commercial_request_details(business_id,request_id,action_kind,note,created_at) SELECT ?,?,?,?,?`,
      [business,id,actionKind,why,Date.now()], gate),
  ])
}
