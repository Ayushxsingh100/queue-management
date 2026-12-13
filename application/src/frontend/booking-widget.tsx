import { useEffect,useState } from 'react'
import { Button } from './components'
import { call,describeError } from './identity-client'
import { publicQrUrl } from './queue-qr'

type Catalogue={branches:{id:string;name:string}[];services:{id:string;name:string;branchIds:string[]}[]}

export function BookingWidget({slug}:{slug:string}) {
  const [catalogue,setCatalogue]=useState<Catalogue>()
  const [opened,setOpened]=useState(false)
  const [branch,setBranch]=useState('')
  const [service,setService]=useState('')
  const [style,setStyle]=useState('link')
  const [message,setMessage]=useState('')
  useEffect(()=>{
    if (!opened) return
    const controller=new AbortController()
    void call<Catalogue>('/public/'+slug+'/booking/catalog',{signal:controller.signal}).then(result=>{
      if (!controller.signal.aborted) setCatalogue(result)
    }).catch((error:unknown)=>{if (!controller.signal.aborted) setMessage(describeError(error))})
    return ()=>controller.abort()
  },[opened,slug])
  const url=publicQrUrl(location.origin,slug,{mode:'booking',branch:branch||undefined,service:service||undefined})
  const escaped=url?.replaceAll('&','&amp;').replaceAll('"','&quot;')
  const markup=escaped?'<a href="'+escaped+'"'+(style==='button'?' class="booking-button"':'')+'>Book an appointment</a>':''
  async function copy() {
    try {await navigator.clipboard.writeText(markup);setMessage('Booking link copied.')}
    catch {setMessage('Select and copy the HTML below.')}
  }
  return <details className="panel" onToggle={event=>setOpened(event.currentTarget.open)}>
    <summary>Website booking link</summary>
    <p>Add this link to an external site to open your public booking page. A button can use your site’s CSS.</p>
    {catalogue && <div className="booking-grid">
      <label className="booking-field">Link branch<select className="ui-input" value={branch}
        onChange={event=>{setBranch(event.target.value);setService('')}}>
        <option value="">All branches</option>{catalogue.branches.map(item=><option value={item.id} key={item.id}>{item.name}</option>)}
      </select></label>
      <label className="booking-field">Link service<select className="ui-input" value={service} onChange={event=>setService(event.target.value)}>
        <option value="">All services</option>{catalogue.services.filter(item=>!branch||item.branchIds.includes(branch))
          .map(item=><option value={item.id} key={item.id}>{item.name}</option>)}
      </select></label>
    </div>}
    <label className="booking-field">Link presentation<select className="ui-input" value={style} onChange={event=>setStyle(event.target.value)}>
      <option value="link">Text link</option><option value="button">Site-styled button</option>
    </select></label>
    <label className="booking-field">Booking link HTML<textarea className="ui-input" readOnly value={markup} rows={3}/></label>
    <Button type="button" disabled={!markup} onClick={()=>void copy()}>Copy booking link</Button>
    {message && <p role="status">{message}</p>}
  </details>
}
