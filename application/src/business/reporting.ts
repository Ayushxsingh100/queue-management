import { isCivilDate } from '../domain/availability'
import { and, type Session } from '../identity/authority'
import { Rejected } from '../identity/protocol'
import { query, type Query, type Store } from '../persistence/d1/store'
import { id, invalid } from './operations-input'
import { workspaceReadGuard } from './profile'

const day=86_400_000
type AppointmentMetric={day:string;status:string;total:number}
type QueueMetric={source:string;status:string;total:number;waitMs:number|null;serviceMs:number|null}
type GroupMetric={id:string;name:string;total:number;completed:number;serviceMs:number|null}
type HourMetric={hour:string;total:number}
type Arrival={at:number;zone:string}
type RepeatMetric={repeatCustomers:number;linkedCustomers:number}

export async function operationalReport(store:Store,business:string,session:Session,params:URLSearchParams) {
  const start=params.get('from'),end=params.get('to')
  if(!start || !end || !isCivilDate(start) || !isCivilDate(end)) return invalid()
  const span=(Date.parse(end)-Date.parse(start))/day
  if(!Number.isInteger(span) || span<0 || span>30) return invalid()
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
  const q=(sql:string,scope:Query)=>query(sql.replace('@WHERE',scope.text),...scope.values)
  const results=await store.batch([
    q('SELECT a.local_day AS day,a.status,count(*) AS total FROM appointments a WHERE @WHERE GROUP BY a.local_day,a.status ORDER BY a.local_day',a),
    q('SELECT e.source,e.status,count(*) AS total,sum(CASE WHEN e.started_at IS NOT NULL THEN e.started_at-e.joined_at END) AS waitMs,'+
      ' sum(CASE WHEN e.completed_at IS NOT NULL THEN e.completed_at-e.started_at END) AS serviceMs,'+
      ' count(e.started_at) AS started,count(e.completed_at) AS finished FROM queue_entries e WHERE @WHERE GROUP BY e.source,e.status',e),
    q('SELECT e.service_id AS id,s.name,count(*) AS total,count(e.completed_at) AS completed,'+
      ' avg(e.completed_at-e.started_at) AS serviceMs FROM queue_entries e JOIN operation_services s ON s.business_id=e.business_id AND s.id=e.service_id'+
      ' WHERE @WHERE GROUP BY e.service_id,s.name ORDER BY total DESC,e.service_id LIMIT 20',e),
    q('SELECT e.staff_id AS id,s.name,count(*) AS total,count(e.completed_at) AS completed,'+
      ' avg(e.completed_at-e.started_at) AS serviceMs FROM queue_entries e JOIN operation_staff s ON s.business_id=e.business_id AND s.id=e.staff_id'+
      ' WHERE @WHERE GROUP BY e.staff_id,s.name ORDER BY total DESC,e.staff_id LIMIT 20',e),
    q('SELECT e.joined_at AS at,b.time_zone AS zone FROM queue_entries e JOIN operation_branches b'+
      ' ON b.business_id=e.business_id AND b.id=e.branch_id WHERE @WHERE ORDER BY e.local_day LIMIT 4001',e),
    q('SELECT count(*) AS linkedCustomers,coalesce(sum(visits>1),0) AS repeatCustomers FROM ('+
      'SELECT count(*) AS visits FROM crm_visit_links l JOIN crm_operational_visits v ON v.business_id=l.business_id AND v.kind=l.kind AND v.visit_id=l.visit_id'+
      " WHERE v.status='completed' AND @WHERE GROUP BY l.customer_id)",v),
    query('SELECT id,display_name AS name FROM branches WHERE business_id=? AND '+scope.text+' ORDER BY display_name LIMIT 50',business,...scope.values),
    query('SELECT id,name FROM operation_services WHERE business_id=? AND '+scope.text+' ORDER BY name LIMIT 50',business,...scope.values),
    query('SELECT id,name FROM operation_staff WHERE business_id=? AND '+scope.text+' ORDER BY name LIMIT 50',business,...scope.values),
  ])
  const rows=<T>(index:number)=>results[index]?.results as T[] ?? []
  const queues=rows<QueueMetric & {started:number;finished:number}>(1)
  const sum=(attribute:keyof Pick<(typeof queues)[number],'total'|'waitMs'|'serviceMs'|'started'|'finished'>)=>
    queues.reduce((total,item)=>total+(item[attribute] ?? 0),0)
  const divide=(total:number,count:number)=>count ? total/count/60_000 : null
  const history=rows<RepeatMetric>(5)[0]
  const arrivals=rows<Arrival>(4)
  const formats=new Map<string,Intl.DateTimeFormat>(), counts=new Map<string,number>()
  if(arrivals.length<=4000)for(const arrival of arrivals) {
    let format=formats.get(arrival.zone)
    if(!format) {
      format=new Intl.DateTimeFormat('en-GB',{timeZone:arrival.zone,hour:'2-digit',hourCycle:'h23'})
      formats.set(arrival.zone,format)
    }
    const hour=format.format(arrival.at)
    counts.set(hour,(counts.get(hour) ?? 0)+1)
  }
  const hours:HourMetric[]=[...counts].map(([hour,total])=>({hour,total})).sort((a,b)=>b.total-a.total || a.hour.localeCompare(b.hour))
  return {
    appointments:rows<AppointmentMetric>(0),
    queue:{
      total:sum('total'),walkIns:queues.filter(item=>item.source==='walk-in').reduce((total,item)=>total+item.total,0),
      abandoned:queues.filter(item=>item.status==='cancelled' || item.status==='no-show').reduce((total,item)=>total+item.total,0),
      waitMinutes:divide(sum('waitMs'),sum('started')),serviceMinutes:divide(sum('serviceMs'),sum('finished')),
    },
    services:rows<GroupMetric>(2),staff:rows<GroupMetric>(3),hours,hourlyUnavailable:arrivals.length>4000,
    customers:{linked:history?.linkedCustomers ?? 0,repeat:history?.repeatCustomers ?? 0},
    filters:{branches:rows<{id:string;name:string}>(6),services:rows<{id:string;name:string}>(7),staff:rows<{id:string;name:string}>(8)},
  }
}
