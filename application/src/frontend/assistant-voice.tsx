import { useEffect, useRef, useState } from 'react'
import { Button } from './components'

type SpeechResult={ results:ArrayLike<ArrayLike<{transcript:string}>> }
interface LocalRecognition {
  lang:string; processLocally:boolean; onresult:((event:SpeechResult)=>void)|null
  onerror:((event:{error:string})=>void)|null; onend:(()=>void)|null
  start():void; stop():void; abort():void
}
interface RecognitionFactory {
  new():LocalRecognition
  available?(options:{langs:string[];processLocally:boolean}):Promise<string>
}

export function AssistantVoice({ onTranscript }: {onTranscript:(value:string)=>void}) {
  const [language,setLanguage]=useState('en-IN')
  const [status,setStatus]=useState('')
  const [listening,setListening]=useState(false)
  const active=useRef<LocalRecognition|undefined>(undefined)
  const browser=window as unknown as {SpeechRecognition?:RecognitionFactory}
  const Recognition=browser.SpeechRecognition
  useEffect(()=>()=>active.current?.abort(),[])

  async function start() {
    if (active.current || !Recognition || typeof Recognition.available!=='function') return
    const recognition=new Recognition()
    if (!('processLocally' in recognition)) return
    active.current=recognition
    setStatus('Checking on-device language support…')
    try {
      const availability=await Recognition.available({langs:[language],processLocally:true})
      if (availability!=='available') {
        active.current=undefined
        setStatus('This on-device language pack is unavailable. Use the text field.')
        return
      }
      recognition.lang=language
      recognition.processLocally=true
      recognition.onresult=event=>{
        const transcript=Array.from(event.results).map(result=>result[0]?.transcript??'').join(' ')
        onTranscript(transcript)
        setStatus('Review or edit the transcript before continuing.')
      }
      recognition.onerror=event=>setStatus(event.error==='not-allowed'?'Microphone access was declined. Use the text field.':
        'On-device recognition failed. Try again or use the text field.')
      recognition.onend=()=>{active.current=undefined;setListening(false)}
      recognition.start()
      setStatus('Listening on this device…')
      setListening(true)
    } catch {
      active.current=undefined
      setListening(false)
      setStatus('Voice input is unavailable. Use the text field.')
    }
  }
  if (!Recognition || typeof Recognition.available!=='function') return <p className="muted">On-device voice input is unavailable in this browser. You can type your request.</p>
  return <div className="phase-actions">
    <label className="phase-field">Voice language<select className="ui-input" value={language} disabled={listening}
      onChange={event=>setLanguage(event.target.value)}>
      <option value="en-IN">English</option><option value="hi-IN">Hindi</option>
    </select></label>
    <Button type="button" disabled={listening} onClick={()=>void start()}>Start on-device voice</Button>
    <Button type="button" disabled={!listening} onClick={()=>active.current?.stop()}>Stop listening</Button>
    {status && <p role="status">{status}</p>}
  </div>
}
