import { useState } from 'react'
import { Button } from './components'
import { call, describeError, write } from './identity-client'

type DocumentRow={id:string;state:string;revision:number;category?:string;reference?:string;reminder:number;updateAvailable:number}
type Intent={id:string;documentId:string;state:string}
type Collection={documents:DocumentRow[];intents:Intent[]}

export function VisitDocuments({path,secret}:{path:string;secret?:string}) {
  const [data,setData]=useState<Collection>()
  const [message,setMessage]=useState('')
  const [busy,setBusy]=useState(false)
  const headers=secret ? {'X-Booking-Key':secret} : undefined
  async function refresh() {
    setBusy(true)
    try { setData(await call<Collection>(path,{headers})) }
    catch(error){setMessage(describeError(error))}
    finally{setBusy(false)}
  }
  async function act(body:Record<string,unknown>,access=false) {
    setBusy(true);setMessage('')
    try {
      await write(path+(access?'/access':''),body,'POST',headers)
      await refresh()
      setMessage(access?'Access request updated. The content adapter is disabled.':'Collection status updated.')
    } catch(error){setMessage(describeError(error))}
    finally{setBusy(false)}
  }
  return <details className="mt-3" onToggle={event=>{if(event.currentTarget.open&&!data&&!busy) void refresh()}}>
    <summary>Document collection</summary>
    {message && <p role="status">{message}</p>}
    {busy && <p role="status">Updating collection status…</p>}
    {data && <div className="booking-form">
      {data.documents.length===0 && <p>No collection items are recorded.</p>}
      {!secret && <Button disabled={busy} onClick={()=>void act({operation:'create',category:'administrative'})}>Add expected document</Button>}
      <ul className="phase-rows">
        {data.documents.map(doc=>{
          const command=(operation:string)=>()=>void act({operation,documentId:doc.id,revision:doc.revision})
          const intent=data.intents.find(item=>item.documentId===doc.id)
          return <li key={doc.id}>
            <p>{doc.state.replaceAll('-',' ')}{doc.category ? ' · '+doc.category : ''}</p>
            {doc.reference && <p className="text-sm break-all">Reference {doc.reference}</p>}
            {secret && doc.updateAvailable===1 && <p>An update is available for your visit.</p>}
            {!secret && doc.reminder===1 && <p>Collection reminder recorded.</p>}
            {secret ? <>
              {doc.state==='available' && (!intent || ['expired','revoked','denied'].includes(intent.state)) &&
                <Button disabled={busy} onClick={()=>void act({documentId:doc.id,revision:doc.revision},true)}>Request external access review</Button>}
              {intent && <p>Access review {intent.state}. Content access is unavailable.</p>}
            </> : <div className="booking-actions">
              {doc.state==='expected' && <Button disabled={busy} onClick={command('available')}>Mark available</Button>}
              {doc.state==='available' && <Button disabled={busy} onClick={command('handed-off')}>Acknowledge handoff</Button>}
              {doc.state==='available' && doc.reminder===0 && <Button disabled={busy} onClick={command('remind')}>Record collection reminder</Button>}
              {['expected','available'].includes(doc.state) && <>
                <Button disabled={busy} onClick={command('withdrawn')}>Withdraw</Button>
                <Button disabled={busy} onClick={command('rejected')}>Reject</Button>
              </>}
              {intent?.state==='requested' && <>
                <Button disabled={busy} onClick={()=>void act({intentId:intent.id,state:'authorized'},true)}>Authorize access intent</Button>
                <Button disabled={busy} onClick={()=>void act({intentId:intent.id,state:'denied'},true)}>Deny access intent</Button>
              </>}
              {intent?.state==='authorized' && <Button disabled={busy} onClick={()=>void act({intentId:intent.id,state:'revoked'},true)}>Revoke access intent</Button>}
            </div>}
          </li>
        })}
      </ul>
      <Button disabled={busy} onClick={()=>void refresh()}>Refresh collection status</Button>
    </div>}
  </details>
}
