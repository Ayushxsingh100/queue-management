import { useEffect,useState } from 'react'
import { industryTemplates,industryTemplateIds } from '../contracts/industry-templates'
import { Button } from './components'
import { call,describeError,write } from './identity-client'
type Template=typeof industryTemplateIds[number]

export function IndustryTemplate({business}:{business:string}) {
  const path='/workspaces/'+business+'/industry-template'
  const [selected,setSelected]=useState<Template>('general')
  const [current,setCurrent]=useState<{template:Template|null;version:number}>()
  const [message,setMessage]=useState('')
  const [open,setOpen]=useState(false)
  const [busy,setBusy]=useState(false)
  useEffect(()=>{
    if (!open) return
    const controller=new AbortController()
    void call<{template:Template|null;version:number}>(path,{signal:controller.signal}).then(info=>{
      if (!controller.signal.aborted) {setCurrent(info);setSelected(info.template??'general')}
    }).catch((error:unknown)=>{if (!controller.signal.aborted) setMessage(describeError(error))})
    return ()=>controller.abort()
  },[path,open])
  const guide=industryTemplates.find(row=>row.id===selected)
  async function save() {
    if (!current || busy || !window.confirm('Apply this guidance to the business workspace?')) return
    setBusy(true);setMessage('')
    try {setCurrent(await write(path,{template:selected,version:current.version,confirm:true}));setMessage('Industry template applied.')}
    catch(error) {setMessage(describeError(error))}
    finally {setBusy(false)}
  }
  return <details className="panel" onToggle={event=>setOpen(event.currentTarget.open)}>
    <summary>Industry setup template</summary>
    {open && <><p>{current?.template?'Applied template: '+industryTemplates.find(row=>row.id===current.template)?.name:'Choose guidance for your shared booking and queue setup.'}</p>
    <label className="phase-field">Industry template<select className="ui-input" value={selected}
      onChange={event=>setSelected(event.target.value as Template)}>
      {industryTemplates.map(row=><option key={row.id} value={row.id}>{row.name}</option>)}
    </select></label>
    {guide && <ul><li>Suggested service: {guide.service}</li><li>Suggested staff title: {guide.operator}</li>
      <li>Suggested scheduling policy: {guide.queue}</li><li>{guide.instructions}</li></ul>}
    <Button type="button" disabled={!current||busy} onClick={()=>void save()}>Apply industry guidance</Button>
    {message && <p role="status">{message}</p>}</>}
  </details>
}
