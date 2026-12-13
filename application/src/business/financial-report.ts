import type { Session } from '../identity/authority'
import { Rejected } from '../identity/protocol'
import { csvDocument } from '../domain/csv'
import { query, type Store } from '../persistence/d1/store'
import { financeGuard } from './finance-authority'

const day = 86_400_000
const rowLimit = 10_000

function startOfDay(value: string | null, fallback: number) {
  if (value===null) return fallback
  const date = Date.parse(value+'T00:00:00Z')
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value) || !Number.isFinite(date) || new Date(date).toISOString().slice(0,10)!==value) {
    throw new Rejected(400,'invalid_financial_period')
  }
  return date
}

interface Posting {
  kind: string; amount: number; branch: string; service: string; staff: string | null
  customer: string | null; method: string | null
}

export async function financialReport(store: Store, session: Session, business: string, branch: string, period: URLSearchParams,
  exporting: boolean) {
  const guard = financeGuard(session,business,exporting?'report.export':'report.read',query('?',branch))
  if (!(await store.first(query('SELECT 1 WHERE '+guard.text,...guard.values)))) throw new Rejected(404,'financial_resource_unavailable')
  const now = Math.floor(Date.now()/day)*day
  const end = startOfDay(period.get('to'),now+day)
  const start = startOfDay(period.get('from'),end-7*day)
  if (end<=start || end-start>31*day) throw new Rejected(400,'invalid_financial_period')

  const [cohortResult,documentResult,postingResult,claimResult]=await store.batch([
    query(
    `SELECT original_minor AS booked,due_minor-settled_minor AS outstanding FROM finance_obligations
      WHERE business_id=? AND branch_id=? AND opened_at>=? AND opened_at<? AND ${guard.text} LIMIT ?`,
    business,branch,start,end,...guard.values,rowLimit+1),
    query(`SELECT i.total_minor AS total FROM finance_invoices i
    JOIN finance_obligations o ON o.business_id=i.business_id AND o.id=i.obligation_id
    WHERE i.business_id=? AND o.branch_id=? AND i.at>=? AND i.at<? AND i.stage='issued' AND ${guard.text} LIMIT ?`,
  business,branch,start,end,...guard.values,rowLimit+1),
    query(
    `SELECT l.kind,l.amount_minor AS amount,o.branch_id AS branch,o.service_id AS service,
      CASE WHEN q.staff_id IS NOT NULL THEN q.staff_id WHEN a.status='completed' THEN a.staff_id END AS staff,
      c.customer_id AS customer,t.method
      FROM finance_ledger l JOIN finance_obligations o ON o.business_id=l.business_id AND o.id=l.obligation_id
      LEFT JOIN queue_entries q ON q.business_id=o.business_id AND q.id=o.queue_id
      LEFT JOIN appointments a ON a.business_id=o.business_id AND a.id=o.appointment_id
      LEFT JOIN crm_visit_links c ON c.business_id=o.business_id AND c.kind=CASE WHEN o.appointment_id IS NULL THEN 'walk-in' ELSE 'appointment' END
        AND c.visit_id=coalesce(o.appointment_id,o.queue_id)
      LEFT JOIN finance_ledger reverse ON reverse.business_id=l.business_id AND reverse.id=l.reverses_id
      LEFT JOIN finance_evidence e ON e.business_id=l.business_id AND e.id=coalesce(l.evidence_id,reverse.evidence_id)
      LEFT JOIN finance_attempts t ON t.business_id=e.business_id AND t.id=e.attempt_id
      WHERE l.business_id=? AND o.branch_id=? AND l.posted_at>=? AND l.posted_at<? AND ${guard.text} LIMIT ?`,
    business,branch,start,end,...guard.values,rowLimit+1),
    query(`SELECT coalesce((SELECT state FROM finance_evidence_events x
    WHERE x.business_id=e.business_id AND x.evidence_id=e.id ORDER BY version DESC LIMIT 1),'submitted') AS state
    FROM finance_evidence e JOIN finance_attempts a ON a.business_id=e.business_id AND a.id=e.attempt_id
    JOIN finance_obligations o ON o.business_id=a.business_id AND o.id=a.obligation_id
    JOIN finance_commands c ON c.business_id=e.business_id AND c.id=e.id
    WHERE e.business_id=? AND o.branch_id=? AND c.at>=? AND c.at<? AND ${guard.text} LIMIT ?`,
    business,branch,start,end,...guard.values,rowLimit+1),
  ])
  const cohort=cohortResult?.results as { booked:number;outstanding:number }[]
  const documents=documentResult?.results as { total:number }[]
  const postings=postingResult?.results as Posting[]
  const claims=claimResult?.results as {state:string}[]
  if ([cohort,documents,postings,claims].some(rows=>rows.length>rowLimit)) throw new Rejected(409,'financial_report_too_large')
  const totals = { booked:0, invoiced:0, receipts:0, reversedReceipts:0, refunds:0, reversedRefunds:0,
    acknowledged:0, independentlyVerified:0, outstanding:0, net:0 }
  for (const row of cohort) { totals.booked+=row.booked; totals.outstanding+=row.outstanding }
  for (const row of documents) totals.invoiced+=row.total
  const dimensions = { branch:new Map<string,number>(),service:new Map<string,number>(),staff:new Map<string,number>(),
    customer:new Map<string,number>(),method:new Map<string,number>() }
  for (const row of postings) {
    if (row.kind==='adjustment') continue
    let signed = row.amount
    switch(row.kind) {
      case 'receipt': totals.receipts+=row.amount; break
      case 'receipt-reversal': totals.reversedReceipts+=row.amount; signed=-signed; break
      case 'refund': totals.refunds+=row.amount; signed=-signed; break
      case 'refund-reversal': totals.reversedRefunds+=row.amount; break
    }
    totals.net+=signed
    for (const [dimension, map] of Object.entries(dimensions)) {
      const field = dimension as keyof typeof dimensions
      const label = row[field] ?? 'unattributed'
      map.set(label,(map.get(label) ?? 0)+signed)
    }
  }
  totals.acknowledged=totals.receipts-totals.reversedReceipts
  const reconciliation = new Map<string,number>()
  for (const claim of claims) reconciliation.set(claim.state,(reconciliation.get(claim.state)??0)+1)
  if (exporting) return csvDocument([
    ['Section','Metric','Value','Unit'],
    ...Object.entries(totals).map(([key,value])=>['Totals',key,value,'INR minor']),
    ...Object.entries(dimensions).flatMap(([key,values])=>[...values].map(([id,value])=>[key,id,value,'INR minor'])),
    ...[...reconciliation].map(([state,count])=>['Reconciliation',state,count,'claims']),
  ])
  return { start,end,currency:'INR',totals,dimensions:Object.fromEntries(Object.entries(dimensions).map(([k,v])=>[k,[...v]])),
    reconciliation:[...reconciliation] }
}
