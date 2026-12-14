import { isCivilDate } from '../domain/availability'
import { csvDocument } from '../domain/csv'
import { meanWaitingCount, waitingTransitionLimit, type WaitingTransition } from '../domain/queue-metrics'
import { pdfReport } from '../domain/pdf'
import { xlsxWorkbook } from '../domain/xlsx'
import { and, type Session } from '../identity/authority'
import { Rejected } from '../identity/protocol'
import { query, type Query, type Store } from '../persistence/d1/store'
import { financeGuard } from './finance-authority'
import { id, invalid } from './operations-input'
import { workspaceReadGuard } from './profile'

const day=86_400_000
type AppointmentMetric={day:string;status:string;total:number}
type QueueMetric={source:string;status:string;total:number;waitMs:number|null;serviceMs:number|null}
type GroupMetric={id:string;name:string;total:number;completed:number;serviceMs:number|null}
type HourMetric={hour:string;total:number}
type Arrival={at:number;zone:string;waitMs:number|null}
type RepeatMetric={repeatCustomers:number;linkedCustomers:number}
type WeeklyMetric={week:string;status:string;total:number}
type MonthlyMetric={month:string;status:string;total:number}
type StaffBooked={id:string;name:string;bookedMinutes:number;appointments:number}

export async function operationalReport(store:Store,business:string,session:Session,params:URLSearchParams) {
  const start=params.get('from'),end=params.get('to')
  if(!start || !end || !isCivilDate(start) || !isCivilDate(end)) return invalid()
  const span=(Date.parse(end)-Date.parse(start))/day
  if(!Number.isInteger(span) || span<0 || span>90) return invalid()
  const scope=and(workspaceReadGuard(session,business,true),query(
    'NOT EXISTS(SELECT 1 FROM platform_entitlements WHERE business_id=? AND (NOT effective OR NOT analytics_feature))',
    business))
  if(!await store.first(query('SELECT 1 WHERE '+scope.text,...scope.values))) throw new Rejected(404,'report_unavailable')
  const filters=['branch','service','staff'].flatMap(field=>{
    const selection=params.get(field)
    return selection ? [{field,value:id(selection)}] : []
  })
  const where=(alias:string)=>query(
    alias+'.business_id=? AND '+alias+'.local_day BETWEEN ? AND ? AND '+scope.text+
    filters.map(({field})=>' AND '+alias+'.'+field+'_id=?').join(''),
    business,start,end,...scope.values,...filters.map(item=>item.value))
  const a=where('a'),e=where('e'),v=where('v')
  const observationStart=Date.parse(start), observationEnd=Math.min(Date.now(),Date.parse(end)+day)
  const windowDays = Math.max(1, span + 1)
  const prevEndMs = Date.parse(start) - day
  const prevStartMs = Date.parse(start) - windowDays * day
  const prevStart = new Date(prevStartMs).toISOString().slice(0, 10)
  const prevEnd = new Date(prevEndMs).toISOString().slice(0, 10)
  const q=(sql:string,scopeQuery:Query)=>query(sql.replace('@WHERE',scopeQuery.text),...scopeQuery.values)
  const results=await store.batch([
    q('SELECT a.local_day AS day,a.status,count(*) AS total FROM appointments a WHERE @WHERE GROUP BY a.local_day,a.status ORDER BY a.local_day',a),
    q('SELECT e.source,e.status,count(*) AS total,sum(CASE WHEN e.started_at IS NOT NULL THEN e.started_at-e.joined_at END) AS waitMs,'+
      ' sum(CASE WHEN e.completed_at IS NOT NULL THEN e.completed_at-e.started_at END) AS serviceMs,'+
      ' count(e.started_at) AS started,count(e.completed_at) AS finished FROM queue_entries e WHERE @WHERE GROUP BY e.source,e.status',e),
    q('SELECT e.service_id AS id,s.name,count(*) AS total,count(e.completed_at) AS completed,'+
      ' avg(e.completed_at-e.started_at) AS serviceMs FROM queue_entries e JOIN operation_services s ON s.business_id=e.business_id AND s.id=e.service_id'+
      ' WHERE @WHERE GROUP BY e.service_id,s.name ORDER BY total DESC,e.service_id LIMIT 20',e),
    q('SELECT e.staff_id AS id,s.name,count(*) AS total,count(e.completed_at) AS completed,'+
      ' avg(e.completed_at-e.started_at) AS serviceMs,sum(CASE WHEN e.completed_at IS NOT NULL THEN (e.completed_at-e.started_at)/60000.0 ELSE 0 END) AS servedMinutes'+
      ' FROM queue_entries e JOIN operation_staff s ON s.business_id=e.business_id AND s.id=e.staff_id'+
      ' WHERE @WHERE GROUP BY e.staff_id,s.name ORDER BY total DESC,e.staff_id LIMIT 20',e),
    q('SELECT e.joined_at AS at,b.time_zone AS zone,CASE WHEN e.started_at IS NOT NULL THEN e.started_at-e.joined_at END AS waitMs'+
      ' FROM queue_entries e JOIN operation_branches b ON b.business_id=e.business_id AND b.id=e.branch_id WHERE @WHERE ORDER BY e.local_day LIMIT 4001',e),
    q('SELECT count(*) AS linkedCustomers,coalesce(sum(visits>1),0) AS repeatCustomers FROM ('+
      'SELECT count(*) AS visits FROM crm_visit_links l JOIN crm_operational_visits v ON v.business_id=l.business_id AND v.kind=l.kind AND v.visit_id=l.visit_id'+
      ' LEFT JOIN crm_active_merges m ON m.business_id=l.business_id AND m.source_id=l.customer_id'+
      " WHERE v.status='completed' AND @WHERE GROUP BY coalesce(m.target_id,l.customer_id))",v),
    query('SELECT id,display_name AS name FROM branches WHERE business_id=? AND '+scope.text+' ORDER BY display_name LIMIT 50',business,...scope.values),
    query('SELECT id,name FROM operation_services WHERE business_id=? AND '+scope.text+' ORDER BY name LIMIT 50',business,...scope.values),
    query('SELECT id,name FROM operation_staff WHERE business_id=? AND '+scope.text+' ORDER BY name LIMIT 50',business,...scope.values),
    query(`SELECT e.id AS entryId, CASE WHEN x.kind='entry.joined' THEN e.joined_at ELSE x.at END AS at,
      x.kind IN ('entry.joined','entry.waiting','entry.called') AS waiting
      FROM queue_entries e JOIN queue_events x ON x.business_id=e.business_id AND x.entry_id=e.id
      WHERE ${e.text} AND x.kind IN ('entry.joined','entry.waiting','entry.called','entry.serving',
        'entry.completed','entry.skipped','entry.cancelled','entry.no-show')
      ORDER BY e.id,at,x.rowid LIMIT ?`,...e.values,waitingTransitionLimit+1),
    q(`SELECT e.branch_id AS id,b.display_name AS name,count(*) AS total,count(e.completed_at) AS completed,
      avg(e.completed_at-e.started_at) AS serviceMs FROM queue_entries e
      JOIN branches b ON b.business_id=e.business_id AND b.id=e.branch_id
      WHERE @WHERE GROUP BY e.branch_id,b.display_name ORDER BY total DESC,e.branch_id LIMIT 20`,e),
    q(`SELECT v.local_day AS day,count(DISTINCT coalesce(m.target_id,l.customer_id)) AS customers,count(*) AS visits
      FROM crm_visit_links l JOIN crm_operational_visits v ON v.business_id=l.business_id AND v.kind=l.kind AND v.visit_id=l.visit_id
      LEFT JOIN crm_active_merges m ON m.business_id=l.business_id AND m.source_id=l.customer_id
      WHERE v.status='completed' AND @WHERE GROUP BY v.local_day ORDER BY v.local_day`,v),
    q(`SELECT count(*) AS total,avg(f.rating) AS average FROM queue_feedback f JOIN queue_entries e
      ON e.business_id=f.business_id AND e.id=f.entry_id WHERE @WHERE`,e),
    q(`SELECT f.rating,f.comment,f.recorded_at AS recordedAt FROM queue_feedback f JOIN queue_entries e
      ON e.business_id=f.business_id AND e.id=f.entry_id WHERE @WHERE AND f.comment<>''
      ORDER BY f.recorded_at DESC,e.id LIMIT 20`,e),
    q(`SELECT strftime('%Y-W%W',a.local_day) AS week,a.status,count(*) AS total FROM appointments a
      WHERE @WHERE GROUP BY week,a.status ORDER BY week LIMIT 40`,a),
    q(`SELECT substr(a.local_day,1,7) AS month,a.status,count(*) AS total FROM appointments a
      WHERE @WHERE GROUP BY month,a.status ORDER BY month LIMIT 12`,a),
    q(`SELECT a.staff_id AS id,s.name,sum(CASE WHEN a.status<>'cancelled' THEN (a.ends_at-a.starts_at)/60000 ELSE 0 END) AS bookedMinutes,
      count(*) AS appointments FROM appointments a JOIN operation_staff s ON s.business_id=a.business_id AND s.id=a.staff_id
      WHERE @WHERE GROUP BY a.staff_id,s.name ORDER BY bookedMinutes DESC LIMIT 20`,a),
    q(`SELECT coalesce(m.target_id,l.customer_id) AS cid,count(*) AS visits,
      min(v.local_day) AS firstDay
      FROM crm_visit_links l JOIN crm_operational_visits v ON v.business_id=l.business_id AND v.kind=l.kind AND v.visit_id=l.visit_id
      LEFT JOIN crm_active_merges m ON m.business_id=l.business_id AND m.source_id=l.customer_id
      WHERE v.status='completed' AND @WHERE GROUP BY cid LIMIT 1000`,v),
    query(`SELECT count(DISTINCT prev.cid) AS priorCustomers,
      count(DISTINCT CASE WHEN cur.cid IS NOT NULL THEN prev.cid END) AS retainedCustomers
      FROM (
        SELECT coalesce(m.target_id,l.customer_id) AS cid FROM crm_visit_links l
        JOIN crm_operational_visits v ON v.business_id=l.business_id AND v.kind=l.kind AND v.visit_id=l.visit_id
        LEFT JOIN crm_active_merges m ON m.business_id=l.business_id AND m.source_id=l.customer_id
        WHERE v.business_id=? AND v.status='completed' AND v.local_day BETWEEN ? AND ? AND ${scope.text}
      ) prev
      LEFT JOIN (
        SELECT DISTINCT coalesce(m.target_id,l.customer_id) AS cid FROM crm_visit_links l
        JOIN crm_operational_visits v ON v.business_id=l.business_id AND v.kind=l.kind AND v.visit_id=l.visit_id
        LEFT JOIN crm_active_merges m ON m.business_id=l.business_id AND m.source_id=l.customer_id
        WHERE v.business_id=? AND v.status='completed' AND v.local_day BETWEEN ? AND ? AND ${scope.text}
      ) cur ON cur.cid=prev.cid`, business, prevStart, prevEnd, ...scope.values, business, start, end, ...scope.values),
    q(`SELECT a.starts_at AS at,b.time_zone AS zone FROM appointments a
      JOIN operation_branches b ON b.business_id=a.business_id AND b.id=a.branch_id
      WHERE @WHERE AND a.status<>'cancelled' AND NOT EXISTS(
        SELECT 1 FROM queue_entries qe WHERE qe.business_id=a.business_id AND qe.appointment_id=a.id
      ) LIMIT 4001`, a),
  ])
  const rows=<T>(index:number)=>results[index]?.results as T[] ?? []
  const queues=rows<QueueMetric & {started:number;finished:number}>(1)
  const sum=(attribute:keyof Pick<(typeof queues)[number],'total'|'waitMs'|'serviceMs'|'started'|'finished'>)=>
    queues.reduce((total,item)=>total+(item[attribute] ?? 0),0)
  const divide=(total:number,count:number)=>count ? total/count/60_000 : null
  const history=rows<RepeatMetric>(5)[0]
  const arrivals=rows<Arrival>(4)
  const unqueuedAppts=rows<{at:number;zone:string}>(19)
  const formats=new Map<string,Intl.DateTimeFormat>(), counts=new Map<string,number>(), waitAccum=new Map<string,{totalMs:number;count:number}>()
  if(arrivals.length<=4000)for(const arrival of arrivals) {
    let format=formats.get(arrival.zone)
    if(!format) {
      format=new Intl.DateTimeFormat('en-GB',{timeZone:arrival.zone,hour:'2-digit',hourCycle:'h23'})
      formats.set(arrival.zone,format)
    }
    const hour=format.format(arrival.at)
    counts.set(hour,(counts.get(hour) ?? 0)+1)
    if (arrival.waitMs !== null && arrival.waitMs >= 0) {
      const prev = waitAccum.get(hour) ?? { totalMs: 0, count: 0 }
      waitAccum.set(hour, { totalMs: prev.totalMs + arrival.waitMs, count: prev.count + 1 })
    }
  }
  const combinedCounts = new Map(counts)
  if(unqueuedAppts.length<=4000)for(const appt of unqueuedAppts) {
    let format=formats.get(appt.zone)
    if(!format) {
      format=new Intl.DateTimeFormat('en-GB',{timeZone:appt.zone,hour:'2-digit',hourCycle:'h23'})
      formats.set(appt.zone,format)
    }
    const hour=format.format(appt.at)
    combinedCounts.set(hour,(combinedCounts.get(hour) ?? 0)+1)
  }
  const hours:HourMetric[]=[...combinedCounts].map(([hour,total])=>({hour,total})).sort((a,b)=>b.total-a.total || a.hour.localeCompare(b.hour))
  const peakWaitingHours = [...counts].map(([hour, count]) => {
    const w = waitAccum.get(hour)
    return { hour, count, avgWaitMinutes: w && w.count ? Math.round((w.totalMs / w.count / 60_000) * 10) / 10 : null }
  }).sort((a, b) => (b.avgWaitMinutes ?? -1) - (a.avgWaitMinutes ?? -1) || b.count - a.count)

  const feedback=rows<{total:number;average:number|null}>(12)[0]
  const queueTotal = sum('total')
  const cancelledQueue = queues.filter(item => item.status === 'cancelled').reduce((t, i) => t + i.total, 0)
  const noShowQueue = queues.filter(item => item.status === 'no-show').reduce((t, i) => t + i.total, 0)
  const abandonedTotal = cancelledQueue + noShowQueue

  const staffRows = rows<GroupMetric & { servedMinutes: number }>(3)
  const bookedRows = rows<StaffBooked>(16)
  const bookedById = new Map(bookedRows.map(item => [item.id, item]))
  const staffIds = new Set([...staffRows.map(s => s.id), ...bookedRows.map(s => s.id)])
  const staffUtilisation = [...staffIds].map(staffId => {
    const qRow = staffRows.find(s => s.id === staffId)
    const bRow = bookedById.get(staffId)
    return {
      id: staffId,
      name: qRow?.name ?? bRow?.name ?? staffId,
      bookedMinutes: bRow?.bookedMinutes ?? 0,
      servedMinutes: Math.round(qRow?.servedMinutes ?? 0),
      totalEntries: qRow?.total ?? 0,
      completed: qRow?.completed ?? 0,
    }
  })

  const customerCo = rows<{ cid: string; visits: number; firstDay: string }>(17)
  const linked = history?.linkedCustomers ?? 0
  const repeat = history?.repeatCustomers ?? 0
  const frequencyBuckets = {
    oneVisit: customerCo.filter(c => c.visits === 1).length,
    twoToThree: customerCo.filter(c => c.visits >= 2 && c.visits <= 3).length,
    fourPlus: customerCo.filter(c => c.visits >= 4).length,
  }
  const newCustomers = customerCo.filter(c => c.visits === 1 && c.firstDay >= start && c.firstDay <= end).length
  const retRow = rows<{ priorCustomers: number; retainedCustomers: number }>(18)[0]
  const priorCustomers = retRow?.priorCustomers ?? 0
  const retainedCustomers = retRow?.retainedCustomers ?? 0
  const retentionRatePct = priorCustomers ? Math.round((retainedCustomers / priorCustomers) * 1000) / 10 : null

  let revenue: { totalNetMinor: number; daily: { day: string; netMinor: number }[]; monthly: { month: string; netMinor: number }[]; currency: string } | null = null
  const finGuard = financeGuard(session, business, 'report.read', query('o.branch_id'))
  const finBranchGuard = financeGuard(session, business, 'report.read', query('o.id'))
  const branchScope = filters.find(f => f.field === 'branch')?.value ?? null
  const ledgerRows = await store.list<{ postedAt: number; netMinor: number }>(query(
    `SELECT l.posted_at AS postedAt,
       CASE l.kind WHEN 'receipt' THEN l.amount_minor WHEN 'refund-reversal' THEN l.amount_minor ELSE -l.amount_minor END AS netMinor
     FROM finance_ledger l JOIN finance_obligations o ON o.business_id=l.business_id AND o.id=l.obligation_id
     WHERE l.business_id=? AND l.posted_at BETWEEN ? AND ? AND (? IS NULL OR o.branch_id=?)
       AND l.kind IN ('receipt','receipt-reversal','refund','refund-reversal')
       AND ${finGuard.text} LIMIT 2000`,
    business, observationStart, observationEnd, branchScope, branchScope, ...finGuard.values))
  if (ledgerRows.length || await store.first(query(`SELECT 1 FROM operation_branches o WHERE o.business_id=? AND ${finBranchGuard.text} LIMIT 1`, business, ...finBranchGuard.values))) {
    const dailyMap = new Map<string, number>()
    const monthlyMap = new Map<string, number>()
    let totalNetMinor = 0
    for (const row of ledgerRows) {
      const d = new Date(row.postedAt).toISOString().slice(0, 10)
      const m = d.slice(0, 7)
      totalNetMinor += row.netMinor
      dailyMap.set(d, (dailyMap.get(d) ?? 0) + row.netMinor)
      monthlyMap.set(m, (monthlyMap.get(m) ?? 0) + row.netMinor)
    }
    revenue = {
      totalNetMinor,
      daily: [...dailyMap].sort((x, y) => x[0].localeCompare(y[0])).map(([d, netMinor]) => ({ day: d, netMinor })),
      monthly: [...monthlyMap].sort((x, y) => x[0].localeCompare(y[0])).map(([m, netMinor]) => ({ month: m, netMinor })),
      currency: 'INR',
    }
  }

  return {
    appointments:rows<AppointmentMetric>(0),
    weeklyTrends:rows<WeeklyMetric>(14),
    monthlyTrends:rows<MonthlyMetric>(15),
    queue:{
      total:queueTotal,walkIns:queues.filter(item=>item.source==='walk-in').reduce((total,item)=>total+item.total,0),
      abandoned:abandonedTotal,
      waitMinutes:divide(sum('waitMs'),sum('started')),serviceMinutes:divide(sum('serviceMs'),sum('finished')),
      meanWaitingCount:meanWaitingCount(rows<WaitingTransition>(9),observationStart,observationEnd),
    },
    abandonment: {
      cancelled: cancelledQueue,
      noShow: noShowQueue,
      total: abandonedTotal,
      ratePct: queueTotal ? Math.round((abandonedTotal / queueTotal) * 1000) / 10 : null,
    },
    services:rows<GroupMetric>(2),staff:staffRows,staffUtilisation,hours,peakWaitingHours,hourlyUnavailable:arrivals.length>4000,
    customers:{
      linked,
      repeat,
      repeatRatePct: linked ? Math.round((repeat / linked) * 1000) / 10 : null,
      newCustomers,
      frequencyBuckets,
      retention: { priorWindow: `${prevStart}..${prevEnd}`, priorCustomers, retainedCustomers, retentionRatePct },
    },
    branches:rows<GroupMetric>(10),
    visitTrends:rows<{day:string;customers:number;visits:number}>(11),
    feedback:{total:feedback?.total ?? 0,average:feedback?.average ?? null,
      comments:rows<{rating:number;comment:string;recordedAt:number}>(13)},
    revenue,
    filters:{branches:rows<{id:string;name:string}>(6),services:rows<{id:string;name:string}>(7),staff:rows<{id:string;name:string}>(8)},
  }
}

export async function exportOperationalReport(
  store: Store,
  business: string,
  session: Session,
  params: URLSearchParams,
  format: 'csv' | 'xlsx' | 'pdf',
) {
  const data = await operationalReport(store, business, session, params)
  const summaryRows = [
    ['Metric', 'Value'],
    ['Queue total', data.queue.total],
    ['Walk-ins', data.queue.walkIns],
    ['Queue abandoned', data.queue.abandoned],
    ['Abandonment rate (%)', data.abandonment.ratePct ?? 'N/A'],
    ['Average wait (minutes)', data.queue.waitMinutes ?? 'N/A'],
    ['Average service (minutes)', data.queue.serviceMinutes ?? 'N/A'],
    ['Mean waiting count', data.queue.meanWaitingCount ?? 'N/A'],
    ['Linked customers', data.customers.linked],
    ['Repeat customers', data.customers.repeat],
    ['Repeat rate (%)', data.customers.repeatRatePct ?? 'N/A'],
    ['Cross-period retention (%)', data.customers.retention?.retentionRatePct ?? 'N/A'],
    ['Revenue net (INR paise)', data.revenue?.totalNetMinor ?? 'Restricted'],
  ]
  const staffRows = [
    ['Staff ID', 'Name', 'Booked Minutes', 'Served Minutes', 'Queue Entries', 'Completed'],
    ...data.staffUtilisation.map(row => [row.id, row.name, row.bookedMinutes, row.servedMinutes, row.totalEntries, row.completed]),
  ]
  const serviceRows = [
    ['Service ID', 'Name', 'Total', 'Completed', 'Avg Service Minutes'],
    ...data.services.map(row => [row.id, row.name, row.total, row.completed, row.serviceMs !== null ? Math.round(row.serviceMs / 60_000) : 'N/A']),
  ]
  const branchRows = [
    ['Branch ID', 'Name', 'Total', 'Completed', 'Avg Service Minutes'],
    ...data.branches.map(row => [row.id, row.name, row.total, row.completed, row.serviceMs !== null ? Math.round(row.serviceMs / 60_000) : 'N/A']),
  ]
  const trendRows = [
    ['Day', 'Status', 'Total'],
    ...data.appointments.map(row => [row.day, row.status, row.total]),
  ]
  if (format === 'pdf') {
    const bytes = pdfReport('Operational Report', new Date().toISOString(), [
      { title: 'Summary', lines: summaryRows.slice(1).map(r => `${r[0]}: ${r[1]}`) },
      { title: 'Staff Utilisation', lines: staffRows.slice(1).map(r => `${r[1]}: booked ${r[2]}m, served ${r[3]}m, entries ${r[4]}, completed ${r[5]}`) },
      { title: 'Peak Hours', lines: data.hours.slice(0, 10).map(h => `${h.hour}:00 -> ${h.total} visits`) },
      { title: 'Services', lines: serviceRows.slice(1).map(r => `${r[1]}: total ${r[2]}, completed ${r[3]}, avg ${r[4]}m`) },
      { title: 'Branches', lines: branchRows.slice(1).map(r => `${r[1]}: total ${r[2]}, completed ${r[3]}, avg ${r[4]}m`) },
    ])
    return { contentType: 'application/pdf', filename: 'operational-report.pdf', body: bytes }
  }
  if (format === 'xlsx') {
    const bytes = xlsxWorkbook([
      { name: 'Summary', rows: summaryRows },
      { name: 'Staff Utilisation', rows: staffRows },
      { name: 'Services', rows: serviceRows },
      { name: 'Branches', rows: branchRows },
      { name: 'Appointments', rows: trendRows },
    ])
    return {
      contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      filename: 'operational-report.xlsx',
      body: bytes,
    }
  }
  const combined = [
    ...summaryRows, [], ...staffRows, [], ...serviceRows, [], ...branchRows, [], ...trendRows,
  ]
  return {
    contentType: 'text/csv; charset=utf-8',
    filename: 'operational-report.csv',
    body: csvDocument(combined),
  }
}
