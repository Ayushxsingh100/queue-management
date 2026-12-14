import { useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react'
import { Button } from './components'
import { call, describeError, write } from './identity-client'
import { csvDocument } from '../domain/csv'
import './customer-ops.css'

interface Customer {
  id:string; name:string; contact:string; notes:string; tags:string[]; archived:boolean; version:number
  preference:'none'|'in-app'
  preferredStaffId?: string | null; preferredServiceId?: string | null
  segment?:string
}
interface Visit { id:string; kind:'walk-in'|'appointment'; name?:string; service?:string; happenedAt:number; status:string;linkedCustomerId?:string }
interface TimelineItem { kind: string; at: number; title: string; id: string }
interface Detail { customer:Customer; history:Visit[]; timeline?:TimelineItem[]; completed:number; lastVisit:number|null;
  merges:{id:string;name:string}[]; mergedInto?:string;
  spending?:{minor:number|null;directMinor?:number|null;mergedAliasMinor?:number|null;currency:string} }
interface CustomerList { customers:Customer[]; next?:string }

function Field({name,children}:{name:string;children:ReactNode}) {
  return <label className="phase-field">{name}{children}</label>
}

const shortDate=(date:number)=>new Intl.DateTimeFormat(undefined,{dateStyle:'medium'}).format(date)
const statusText=(value:string)=>value.replaceAll('-',' ')

function downloadCsv(filename:string,rows:Parameters<typeof csvDocument>[0]) {
  const url=URL.createObjectURL(new Blob(['\ufeff',csvDocument(rows)],{type:'text/csv;charset=utf-8'}))
  const link=document.createElement('a')
  link.href=url
  link.download=filename
  link.click()
  window.setTimeout(()=>URL.revokeObjectURL(url),1000)
}

function CustomerForm({customer,onSave,busy}:{customer?:Customer;onSave:(payload:Record<string,unknown>)=>Promise<void>;busy:boolean}) {
  function save(event:FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const form=new FormData(event.currentTarget)
    const value=(key:string)=>String(form.get(key) ?? '').trim()
    void onSave({id:customer?.id,version:customer?.version,name:value('name'),contact:value('contact'),
      notes:value('notes'),tags:value('tags').split(',').map(tag=>tag.trim()).filter(Boolean),
      archived:form.has('archived'),preference:value('preference'),
      preferredStaffId:value('preferredStaffId') || null,preferredServiceId:value('preferredServiceId') || null})
  }
  return <form className="phase-form" onSubmit={save}>
    <div className="customer-fields">
      <Field name="Customer name"><input name="name" required maxLength={120} defaultValue={customer?.name} className="ui-input" /></Field>
      <Field name="Contact"><input name="contact" maxLength={160} defaultValue={customer?.contact} className="ui-input" /></Field>
      <Field name="Tags (comma separated)"><input name="tags" maxLength={250} defaultValue={customer?.tags.join(', ')} className="ui-input" /></Field>
      <Field name="Communication preference"><select name="preference" className="ui-input" defaultValue={customer?.preference ?? 'none'}>
        <option value="none">None recorded</option><option value="in-app">Prefers in-app updates</option>
      </select></Field>
      <Field name="Preferred staff ID (optional)"><input name="preferredStaffId" maxLength={64} defaultValue={customer?.preferredStaffId ?? ''} className="ui-input" /></Field>
      <Field name="Preferred service ID (optional)"><input name="preferredServiceId" maxLength={64} defaultValue={customer?.preferredServiceId ?? ''} className="ui-input" /></Field>
    </div>
    <Field name="Operational notes"><textarea name="notes" maxLength={800} defaultValue={customer?.notes} className="ui-input" rows={3} /></Field>
    {customer && <label className="check"><input type="checkbox" name="archived" defaultChecked={customer.archived} /> Archive profile</label>}
    <div><Button disabled={busy}>{busy?'Saving…':'Save customer'}</Button></div>
  </form>
}

function CustomerVisits({path,detail,changed}:{path:string;detail:Detail;changed:(detail:Detail)=>void}) {
  const [matches,setMatches]=useState<Visit[]>()
  const [feedback,setFeedback]=useState('')
  const [busy,setBusy]=useState(false)
  const endpoint=path+'/'+encodeURIComponent(detail.customer.id)+'/visits'
  async function search(event:FormEvent<HTMLFormElement>) {
    event.preventDefault()
    setBusy(true)
    setFeedback('')
    try {
      const search=new FormData(event.currentTarget).get('visit-name')
      const result=await call<{visits:Visit[]}>(endpoint+'?'+new URLSearchParams({q:String(search ?? '')}))
      setMatches(result.visits)
    } catch(error) {setFeedback(describeError(error))}
    finally {setBusy(false)}
  }
  async function change(visit:Visit,operation:'link'|'unlink') {
    setBusy(true)
    setFeedback('')
    try {
      changed(await write<Detail>(endpoint,{operation,visitId:visit.id,kind:visit.kind}))
      if(operation==='link')setMatches(current=>current?.filter(item=>item.id!==visit.id || item.kind!==visit.kind))
    } catch(error) {setFeedback(describeError(error))}
    finally {setBusy(false)}
  }

  return <section className="phase-form mt-4" aria-label="Customer visit history">
    <h3 className="phase-section-heading">Visit history</h3>
    <p>{detail.completed} completed {detail.completed===1?'visit':'visits'}{detail.lastVisit!==null ? ' · Last visit '+shortDate(detail.lastVisit) : ''}</p>
    {feedback && <p role="alert">{feedback}</p>}
    {detail.history.length ? <ul className="customer-list">{detail.history.map(visit=>
      <li key={visit.kind+visit.id}><span>{visit.service ?? 'Service'} · {shortDate(visit.happenedAt)} · {statusText(visit.status)}</span>
        {visit.linkedCustomerId===detail.customer.id && !detail.mergedInto ?
          <Button type="button" disabled={busy} onClick={()=>void change(visit,'unlink')}>Unlink visit</Button> :
          <span className="muted">Original profile link</span>}
      </li>)}</ul> : <p className="muted">No linked visits.</p>}
    {!detail.customer.archived && !detail.mergedInto && <>
      <form className="customer-actions" onSubmit={event=>void search(event)}>
        <Field name="Name on recent visit"><input name="visit-name" maxLength={80} className="ui-input" required defaultValue={detail.customer.name.slice(0,80)} /></Field>
        <Button disabled={busy}>Find unlinked visits</Button>
      </form>
      {matches?.length===0 && <p className="muted">No unlinked matches from the last 31 days.</p>}
      {Boolean(matches?.length) && <ul className="customer-list" aria-label="Unlinked matches">{matches?.map(visit=>
        <li key={visit.kind+visit.id}><span>{visit.name} · {visit.service ?? 'Service'} · {shortDate(visit.happenedAt)} · {statusText(visit.kind)}</span>
          <Button type="button" disabled={busy} onClick={()=>void change(visit,'link')}>Link visit</Button>
        </li>)}</ul>}
    </>}
  </section>
}

function CustomerMerge({path,detail,onChange}:{path:string;detail:Detail;onChange:(id:string)=>void}) {
  const [matches,setMatches]=useState<Customer[]>()
  const [busy,setBusy]=useState(false)
  const [feedback,setFeedback]=useState('')
  const endpoint=path+'/'+encodeURIComponent(detail.customer.id)+'/merge'
  async function search(event:FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const name=String(new FormData(event.currentTarget).get('merge-name') ?? '').trim()
    if (!name) return
    setBusy(true)
    setFeedback('')
    try {
      const result=await call<CustomerList>(path+'?'+new URLSearchParams({q:name}))
      setMatches(result.customers.filter(customer=>customer.id!==detail.customer.id))
    } catch (error) {setFeedback(describeError(error))}
    finally {setBusy(false)}
  }
  async function change(operation:'merge'|'reverse', target:string, name:string) {
    if (busy || !window.confirm(operation==='merge' ? 'Merge this profile into '+name+'?' : 'Reverse the merge for '+name+'?')) return
    setBusy(true)
    setFeedback('')
    try {
      await write(endpoint,{operation,confirmed:true,...(operation==='merge'?{targetId:target}:{mergeId:target})})
      onChange(operation==='merge'?target:detail.customer.id)
    } catch (error) {setFeedback(describeError(error))}
    finally {setBusy(false)}
  }
  if (detail.mergedInto) return <p className="mt-4">This profile is merged into another profile. <Button type="button"
    onClick={()=>onChange(detail.mergedInto!)}>Open primary profile</Button></p>
  return <details className="mt-4">
    <summary>Review customer merges</summary>
    <p className="muted">Merging combines the CRM visit view. Original profiles, visit links, and financial attribution stay separate.</p>
    {feedback && <p role="alert">{feedback}</p>}
    {detail.merges.length>0 && <ul className="customer-list">{detail.merges.map(item=><li key={item.id}>
      <span>{item.name}</span><Button type="button" disabled={busy} onClick={()=>void change('reverse',item.id,item.name)}>Reverse merge</Button>
    </li>)}</ul>}
    {!detail.customer.archived && detail.merges.length===0 && <form className="customer-actions mt-2" onSubmit={search}>
      <Field name="Find the primary profile"><input required className="ui-input" name="merge-name" maxLength={70}/></Field>
      <Button disabled={busy}>Search for merge target</Button>
    </form>}
    {matches?.length===0 && <p>No eligible profile matches.</p>}
    {Boolean(matches?.length) && <ul className="customer-list">{matches?.map(item=><li key={item.id}>
      <span>{item.name}{item.contact && ' · '+item.contact}</span>
      <Button type="button" disabled={busy} onClick={()=>void change('merge',item.id,item.name)}>Merge into this profile</Button>
    </li>)}</ul>}
  </details>
}

export function CustomerScreen({business}:{business:string}) {
  const path='/workspaces/'+encodeURIComponent(business)+'/customers'
  const [page,setPage]=useState<CustomerList>()
  const [cursor,setCursor]=useState('')
  const [criteria,setCriteria]=useState({q:'',tag:'',archived:'0',segment:''})
  const [selected,setSelected]=useState('')
  const [detail,setDetail]=useState<Detail>()
  const [adding,setAdding]=useState(false)
  const [message,setMessage]=useState('')
  const [busy,setBusy]=useState(false)
  const [reload,setReload]=useState(0)
  const attempt=useRef<{body:string;key:string}|undefined>(undefined)

  useEffect(()=>{
    const controller=new AbortController()
    void call<CustomerList>(path+'?'+new URLSearchParams({...criteria,after:cursor}),{signal:controller.signal})
      .then(result=>{if(!controller.signal.aborted)setPage(result)})
      .catch((error:unknown)=>{if(!controller.signal.aborted)setMessage(describeError(error))})
    return ()=>controller.abort()
  },[path,criteria,cursor,reload])

  useEffect(()=>{
    const controller=new AbortController()
    if(selected)void call<Detail>(path+'/'+encodeURIComponent(selected),{signal:controller.signal})
      .then(result=>{if(!controller.signal.aborted)setDetail(result)})
      .catch((error:unknown)=>{if(!controller.signal.aborted)setMessage(describeError(error))})
    return ()=>controller.abort()
  },[path,selected,reload])

  function filter(event:FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const form=new FormData(event.currentTarget)
    setCursor('')
    setPage(undefined)
    setMessage('')
    setCriteria({q:String(form.get('q') ?? ''),tag:String(form.get('tag') ?? ''),archived:form.has('archived')?'1':'0',segment:String(form.get('segment') ?? '')})
  }

  async function save(payload:Record<string,unknown>) {
    setMessage('')
    setBusy(true)
    const body=JSON.stringify(payload)
    if(attempt.current?.body!==body)attempt.current={body,key:crypto.randomUUID()}
    try {
      const result=await write<{id:string}>(path,payload,'POST',{'Idempotency-Key':attempt.current.key})
      attempt.current=undefined
      setAdding(false)
      setSelected(result.id)
      setReload(value=>value+1)
    } catch(error) {setMessage(describeError(error))}
    finally {setBusy(false)}
  }

  async function exportProfiles() {
    setBusy(true)
    setMessage('')
    try {
      const matches=await call<CustomerList>(path+'?'+new URLSearchParams({...criteria,export:'1'}))
      downloadCsv('customers.csv',[['Name','Contact','Tags','Preference','Archived'],
        ...matches.customers.map(item=>[item.name,item.contact,item.tags.join(', '),item.preference,item.archived?'Yes':'No'])])
      if(matches.next)setMessage('Export contains the first 500 matching profiles. Narrow the search to export a smaller set.')
    } catch(error) {setMessage(describeError(error))}
    finally {setBusy(false)}
  }

  const active=detail?.customer.id===selected ? detail : undefined
  return <div className="customer-ops">
    <section className="panel" aria-labelledby="customer-heading">
      <h2 id="customer-heading" className="phase-section-heading">Customers</h2>
      <form className="customer-actions mt-3" onSubmit={filter}>
        <Field name="Customer search"><input name="q" maxLength={70} className="ui-input" /></Field>
        <Field name="Tag filter"><input name="tag" maxLength={30} className="ui-input" /></Field>
        <Field name="Visit segment"><select name="segment" className="ui-input"><option value="">All</option>
          {['new','returning','frequent','inactive','unvisited'].map(item=><option key={item}>{item}</option>)}</select></Field>
        <label className="check"><input type="checkbox" name="archived" /> Archived profiles</label>
        <Button>Filter customers</Button>
      </form>
      <div className="customer-actions mt-3">
        <Button type="button" onClick={()=>{setAdding(true);setSelected('');setMessage('')}}>New customer</Button>
        <Button type="button" disabled={busy || !page?.customers.length} onClick={()=>void exportProfiles()}>Export customer CSV</Button>
      </div>
      {message && <p role="status" className="mt-3">{message}</p>}
      {!page && !message && <p className="muted mt-3" role="status">Loading customers…</p>}
      {page?.customers.length===0 && <p className="muted mt-3">No customer profiles match.</p>}
      {Boolean(page?.customers.length) && <ul className="customer-list mt-3">{page?.customers.map(item=>
        <li key={item.id}><span><strong>{item.name}</strong>{item.segment && ' · '+item.segment}{item.tags.length ? ' · '+item.tags.join(', ') : ''}</span>
          <Button type="button" onClick={()=>{setSelected(item.id);setAdding(false);setMessage('')}}>Open profile</Button></li>)}</ul>}
      {page?.next && <Button type="button" className="mt-3" onClick={()=>{setPage(undefined);setCursor(page.next ?? '')}}>Next page</Button>}
      {cursor && <Button type="button" className="mt-3" onClick={()=>{setPage(undefined);setCursor('')}}>First page</Button>}
    </section>
    {(adding || active) && <section className="panel" aria-labelledby="customer-details">
      <h2 id="customer-details" className="phase-section-heading">{active?.customer.name ?? 'New customer'}</h2>
      {!active?.mergedInto && <CustomerForm key={active ? active.customer.id+':'+active.customer.version : 'new'}
        customer={active?.customer} onSave={save} busy={busy} />}
      {active?.spending && <p className="mt-3">
        Recorded net receipts for this profile in authorised branches · {active.spending.minor===null?'Unavailable':
          new Intl.NumberFormat(undefined,{style:'currency',currency:active.spending.currency}).format(active.spending.minor/100)}
        {(active.spending.mergedAliasMinor ?? 0) > 0 && ` (includes ${new Intl.NumberFormat(undefined,{style:'currency',currency:active.spending.currency}).format((active.spending.mergedAliasMinor ?? 0)/100)} from merged aliases)`}
      </p>}
      {active && <CustomerVisits key={active.customer.id} path={path} detail={active} changed={setDetail} />}
      {active?.timeline && active.timeline.length > 0 && <section className="phase-form mt-4" aria-label="Customer timeline">
        <h3 className="phase-section-heading">Customer activity timeline</h3>
        <ul className="customer-list">{active.timeline.map((item, idx) => <li key={item.id + ':' + idx}>
          <span>{shortDate(item.at)} · {item.kind} · {item.title}</span>
        </li>)}</ul>
      </section>}
      {active && <CustomerMerge key={active.customer.id+':'+active.merges.length} path={path} detail={active}
        onChange={id=>{setSelected(id);setReload(value=>value+1)}} />}
    </section>}
  </div>
}


interface Named {id:string;name:string}
interface Breakdown extends Named {total:number;completed:number;serviceMs:number|null}
interface StaffUtilisationRow extends Named { bookedMinutes: number; servedMinutes: number; totalEntries: number; completed: number }
interface Report {
  appointments:{day:string;status:string;total:number}[]
  weeklyTrends?: { week: string; total: number; completed: number }[]
  monthlyTrends?: { month: string; total: number; completed: number }[]
  queue:{total:number;walkIns:number;abandoned:number;waitMinutes:number|null;serviceMinutes:number|null;meanWaitingCount:number|null}
  abandonment?: { cancelled: number; noShow: number; total: number; ratePct: number | null }
  staff:Breakdown[]; staffUtilisation?: StaffUtilisationRow[]; services:Breakdown[]; branches:Breakdown[]
  hours:{hour:string;total:number}[]; peakWaitingHours?: { hour: string; count: number; avgWaitMinutes: number | null }[]
  visitTrends:{day:string;customers:number;visits:number}[]
  feedback:{total:number;average:number|null;comments:{rating:number;comment:string;recordedAt:number}[]}
  hourlyUnavailable?:boolean
  customers:{linked:number;repeat:number;repeatRatePct?:number|null;newCustomers?:number;frequencyBuckets?:{oneVisit:number;twoToThree:number;fourPlus:number};retention?:{priorWindow:string;priorCustomers:number;retainedCustomers:number;retentionRatePct:number|null}}
  revenue?: { totalNetMinor: number; daily: { day: string; netMinor: number }[]; monthly: { month: string; netMinor: number }[]; currency: string } | null
  filters:{branches:Named[];services:Named[];staff:Named[]}
}

const dateInput=(offset:number)=>new Date(Date.now()+offset*86_400_000).toISOString().slice(0,10)
const minutes=(value:number|null)=>value===null?'Unavailable':value.toFixed(1)+' min'

function ReportSelect({name,label,options}:{name:string;label:string;options?:Named[]}) {
  return <Field name={label}><select name={name} className="ui-input">
    <option value="">All</option>
    {options?.map(option=><option key={option.id} value={option.id}>{option.name}</option>)}
  </select></Field>
}

function BreakdownTable({title,items}:{title:string;items:Breakdown[]}) {
  return <section className="mt-4">
    <h3 className="phase-section-heading">{title}</h3>
    {items.length===0 ? <p className="muted mt-2">No activity in this range.</p> :
      <div className="report-scroll"><table className="report-rows">
        <thead><tr><th scope="col">Name</th><th scope="col">Queue visits</th><th scope="col">Completed</th><th scope="col">Mean service time</th></tr></thead>
        <tbody>{items.map(item=><tr key={item.id}><th scope="row">{item.name}</th><td>{item.total}</td>
          <td>{item.completed}</td><td>{minutes(item.serviceMs===null ? null : item.serviceMs/60_000)}</td></tr>)}</tbody>
      </table></div>}
  </section>
}

export function OperationsReport({business}:{business:string}) {
  const path='/workspaces/'+encodeURIComponent(business)+'/reports'
  const [criteria,setCriteria]=useState({from:dateInput(-6),to:dateInput(0)})
  const [report,setReport]=useState<Report>()
  const [loading,setLoading]=useState(true)
  const [feedback,setFeedback]=useState('')
  useEffect(()=>{
    const controller=new AbortController()
    void call<Report>(path+'?'+new URLSearchParams(criteria),{signal:controller.signal}).then(result=>{
      if(!controller.signal.aborted){setReport(result);setLoading(false)}
    }).catch((error:unknown)=>{if(!controller.signal.aborted){setReport(undefined);setFeedback(describeError(error));setLoading(false)}})
    return ()=>controller.abort()
  },[criteria,path])
  function run(event:FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const data=new FormData(event.currentTarget)
    const from=String(data.get('from') ?? ''),to=String(data.get('to') ?? '')
    if(Date.parse(to)-Date.parse(from)>89*86_400_000 || from>to) {
      setFeedback('Choose a period of up to 90 calendar days.')
      return
    }
    setFeedback('')
    setLoading(true)
    setCriteria({from,to,...Object.fromEntries(['branch','service','staff'].map(key=>[key,String(data.get(key) ?? '')]))})
  }

  const totals=new Map<string,number>()
  for(const row of report?.appointments ?? [])totals.set(row.status,(totals.get(row.status) ?? 0)+row.total)
  const series=new Map<string,number>()
  for(const row of report?.appointments ?? [])series.set(row.day,(series.get(row.day) ?? 0)+row.total)
  const largest=Math.max(1,...series.values())
  const stats:[string,string|number][] = report ? [
    ['Appointments',[...totals.values()].reduce((sum,value)=>sum+value,0)],
    ['Confirmed appointments',totals.get('confirmed') ?? 0],['Completed appointments',totals.get('completed') ?? 0],
    ['Cancelled appointments',totals.get('cancelled') ?? 0],['Appointment no-shows',totals.get('no-show') ?? 0],
    ['Queue visits',report.queue.total],['Walk-ins',report.queue.walkIns],
    ['Appointment queue visits',report.queue.total-report.queue.walkIns],
    ['Queue cancellations and no-shows',report.queue.abandoned],
    ['Abandonment rate (%)',report.abandonment?.ratePct ?? 'Unavailable'],
    ['Mean wait',minutes(report.queue.waitMinutes)],['Mean service time',minutes(report.queue.serviceMinutes)],
    ['Mean customers waiting (selected arrivals)',report.queue.meanWaitingCount?.toFixed(2) ?? 'Unavailable'],
    ['Repeat linked customers',report.customers.repeat],['Linked customers served',report.customers.linked],
    ['Repeat customer rate (%)',report.customers.repeatRatePct ?? 'Unavailable'],
    ['New single-visit customers',report.customers.newCustomers ?? 0],
    ['Cross-period retention (%)',report.customers.retention?.retentionRatePct ?? 'Unavailable'],
    ['Feedback responses',report.feedback.total],['Mean visit rating',report.feedback.average?.toFixed(2) ?? 'Unavailable'],
    ...(report.revenue ? [['Recorded net receipts ('+report.revenue.currency+')', (report.revenue.totalNetMinor/100).toFixed(2)] as [string,string]] : []),
  ] : []

  async function downloadBinary(format: 'xlsx' | 'pdf', filename: string) {
    try {
      const response = await fetch('/api/v2' + path + '/export?' + new URLSearchParams({ ...criteria, format }), { credentials: 'include' })
      if (!response.ok) throw new Error('Export failed')
      const blob = await response.blob()
      const url = URL.createObjectURL(blob)
      const link = document.createElement('a')
      link.href = url
      link.download = filename
      link.click()
      window.setTimeout(() => URL.revokeObjectURL(url), 1000)
    } catch (error) { setFeedback(describeError(error)) }
  }

  function exportReport() {
    if(!report)return
    const rows:Parameters<typeof csvDocument>[0]=[
      ['Report from',criteria.from],['Report through',criteria.to],['Metric','Value'],...stats,
      ['Appointment day','Current status','Count'],...report.appointments.map(row=>[row.day,row.status,row.total]),
      ['Queue arrival hour (branch local)','Count'],...report.hours.map(row=>[row.hour,row.total]),
      ['Service','Queue visits','Completed','Mean service minutes'],...report.services.map(row=>[row.name,row.total,row.completed,row.serviceMs!=null?row.serviceMs/60_000:null]),
      ['Employee','Queue visits','Completed','Mean service minutes'],...report.staff.map(row=>[row.name,row.total,row.completed,row.serviceMs!=null?row.serviceMs/60_000:null]),
      ['Branch','Queue visits','Completed','Mean service minutes'],...report.branches.map(row=>[row.name,row.total,row.completed,row.serviceMs!=null?row.serviceMs/60_000:null]),
      ['Visit day','Linked customers served','Linked visits completed'],...report.visitTrends.map(row=>[row.day,row.customers,row.visits]),
    ]
    downloadCsv('operational-report.csv',rows)
  }

  return <section className="panel operational-report" aria-labelledby="report-heading">
    <h2 id="report-heading" className="phase-section-heading">Operational reports</h2>
    <form className="customer-actions mt-3" onSubmit={run}>
      <Field name="From"><input className="ui-input" type="date" name="from" required defaultValue={criteria.from} /></Field>
      <Field name="Through"><input className="ui-input" type="date" name="to" required defaultValue={criteria.to} /></Field>
      <ReportSelect name="branch" label="Report branch" options={report?.filters.branches} />
      <ReportSelect name="service" label="Report service" options={report?.filters.services} />
      <ReportSelect name="staff" label="Report employee" options={report?.filters.staff} />
      <Button disabled={loading}>Run report</Button>
    </form>
    {feedback && <p role="alert" className="mt-3">{feedback}</p>}
    {loading && <p role="status" className="muted mt-3">Loading report…</p>}
    {report && !loading && <>
      <dl className="metrics-grid mt-3">{stats.map(([label,value])=><div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}</dl>
      {series.size>0 && <section className="mt-4">
        <h3 className="phase-section-heading">Appointments by day</h3>
        <ul className="report-chart" aria-label="Appointments by day">{[...series].map(([day,count])=><li key={day}>
          <time dateTime={day}>{day}</time><progress value={count} max={largest} aria-label={day}/><span>{count}</span>
        </li>)}</ul>
      </section>}
      <BreakdownTable title="Most used services" items={report.services} />
      <BreakdownTable title="Staff activity" items={report.staff} />
      {report.staffUtilisation && report.staffUtilisation.length > 0 && <section className="mt-4">
        <h3 className="phase-section-heading">Staff utilisation (booked vs served)</h3>
        <div className="report-scroll"><table className="report-rows">
          <thead><tr><th scope="col">Staff</th><th scope="col">Booked minutes</th><th scope="col">Served minutes</th><th scope="col">Queue visits</th><th scope="col">Completed</th></tr></thead>
          <tbody>{report.staffUtilisation.map(row => <tr key={row.id}><th scope="row">{row.name}</th><td>{row.bookedMinutes}</td><td>{row.servedMinutes}</td><td>{row.totalEntries}</td><td>{row.completed}</td></tr>)}</tbody>
        </table></div>
      </section>}
      <BreakdownTable title="Branch activity" items={report.branches} />
      {report.weeklyTrends && report.weeklyTrends.length > 0 && <section className="mt-4">
        <h3 className="phase-section-heading">Weekly appointment trends</h3>
        <ul>{report.weeklyTrends.map(row => <li key={row.week}>{row.week} · {row.total} appointments · {row.completed} completed</li>)}</ul>
      </section>}
      {report.monthlyTrends && report.monthlyTrends.length > 0 && <section className="mt-4">
        <h3 className="phase-section-heading">Monthly appointment trends</h3>
        <ul>{report.monthlyTrends.map(row => <li key={row.month}>{row.month} · {row.total} appointments · {row.completed} completed</li>)}</ul>
      </section>}
      {report.customers.frequencyBuckets && <p className="mt-3">Customer visit frequency: 1 visit ({report.customers.frequencyBuckets.oneVisit}), 2–3 visits ({report.customers.frequencyBuckets.twoToThree}), 4+ visits ({report.customers.frequencyBuckets.fourPlus})</p>}
      {report.visitTrends.length>0 && <section className="mt-4">
        <h3 className="phase-section-heading">Linked customer visits by day</h3>
        <ul>{report.visitTrends.map(row=><li key={row.day}>
          <time dateTime={row.day}>{row.day}</time> · {row.visits} completed visits · {row.customers} linked customers
        </li>)}</ul>
      </section>}
      {report.feedback.comments.length>0 && <section className="mt-4 report-private-feedback">
        <h3 className="phase-section-heading">Recent visit feedback</h3>
        <ul>{report.feedback.comments.map(({rating,comment,recordedAt},index)=>
          <li key={recordedAt+':'+index}>{rating} / 5 · {comment}</li>)}</ul>
      </section>}
      {report.hours[0] && <p className="mt-3">Busiest queue hour (branch local time) <strong>{report.hours[0].hour}:00</strong> · {report.hours[0].total} arrivals</p>}
      {report.peakWaitingHours && report.peakWaitingHours[0] && <p className="mt-2">Longest wait hour (branch local time) <strong>{report.peakWaitingHours[0].hour}:00</strong> · {minutes(report.peakWaitingHours[0].avgWaitMinutes)} avg wait</p>}
      {report.hourlyUnavailable && <p className="muted mt-3">Narrow the date or branch filter to see the hourly breakdown.</p>}
      <p className="muted mt-3">Wait is measured from registration to service start. Service duration uses completed visits.</p>
      <p className="muted mt-3">Mean customers waiting uses weighted time in waiting or called for selected arrivals, over the elapsed UTC report window. It includes empty time and excludes arrivals outside the selected local dates.</p>
      <div className="customer-actions mt-3">
        <Button type="button" onClick={exportReport}>Export report CSV</Button>
        <Button type="button" onClick={() => void downloadBinary('xlsx', 'operational-report.xlsx')}>Export spreadsheet (.xlsx)</Button>
        <Button type="button" onClick={() => void downloadBinary('pdf', 'operational-report.pdf')}>Download PDF report</Button>
        <Button type="button" onClick={()=>window.print()}>Print view</Button>
      </div>
    </>}
  </section>
}
