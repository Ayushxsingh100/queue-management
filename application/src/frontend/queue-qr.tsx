import { useId, useRef, useState } from 'react'
import { QRCodeSVG } from 'qrcode.react'
import { Button } from './components'
import './queue-qr.css'

export interface QrChoice {
  id: string
  name: string
  active?: boolean
}

export interface QrService extends QrChoice {
  mode?: string
  branchIds?: readonly string[]
}

export interface QrDestination {
  mode: 'booking' | 'walk-in'
  branch?: string
  service?: string
}

const publicSlug = /^[a-z0-9]+(?:-[a-z0-9]+)*$/
const identifier = /^[a-z0-9-]{1,64}$/
const guestKey = /^[a-zA-Z0-9_-]{43}$/

export function publicQrUrl(origin: string, slug: string, destination: QrDestination): string | undefined {
  if (slug.length > 48 || !publicSlug.test(slug)) return
  if (destination.branch && !identifier.test(destination.branch)) return
  if (destination.service && !identifier.test(destination.service)) return
  const url = new URL('/profile/' + encodeURIComponent(slug), origin)
  url.searchParams.set('mode', destination.mode)
  if (destination.branch) url.searchParams.set('branch', destination.branch)
  if (destination.service) url.searchParams.set('service', destination.service)
  return url.href
}

export function privateCheckInQrUrl(origin: string, value: string): string | undefined {
  try {
    const url = new URL(value, origin)
    const route = /^\/appointment\/([a-z0-9-]{1,64})\/?$/.exec(url.pathname)
    const fragment = new URLSearchParams(url.hash.slice(1))
    const key = fragment.get('key')
    if (url.origin !== origin || url.username || url.password || url.search || !route ||
        !key || !guestKey.test(key) || fragment.size !== 1) return
    const address = new URL('/appointment/' + route[1], origin)
    address.hash = new URLSearchParams({ key }).toString()
    return address.href
  } catch {
    return undefined
  }
}

function Code({ title, value, privateCode = false, fgColor = '#111827', caption = '' }: {
  title: string; value: string; privateCode?: boolean; fgColor?: string; caption?: string
}) {
  const svg = useRef<SVGSVGElement>(null)
  const poster = useRef<HTMLDivElement>(null)
  const [feedback, setFeedback] = useState('')

  function download() {
    if (!svg.current) return
    const markup = new XMLSerializer().serializeToString(svg.current)
    const url = URL.createObjectURL(new Blob([markup], { type: 'image/svg+xml' }))
    const anchor = document.createElement('a')
    anchor.href = url
    anchor.download = privateCode ? 'private-appointment-qr.svg' : 'business-qr.svg'
    document.body.appendChild(anchor)
    anchor.click()
    anchor.remove()
    window.setTimeout(() => URL.revokeObjectURL(url), 1_000)
    setFeedback('QR download started.')
  }

  function print() {
    const node = poster.current
    if (!node) return
    node.dataset.print = 'true'
    const reset = () => { delete node.dataset.print }
    window.addEventListener('afterprint', reset, { once: true })
    window.print()
  }

  return <>
    <div ref={poster} className="qr-poster">
      <h3>{title}</h3>
      {caption && <p className="muted">{caption}</p>}
      <QRCodeSVG ref={svg} value={value} size={224} fgColor={fgColor} bgColor="#ffffff" level="M" marginSize={4} title={title + ' QR code'} />
      {privateCode ? <p>Private appointment check-in. Share only with the appointment holder.</p> :
        <p>Scan the code or open <a className="text-link" href={value}>{value}</a>.</p>}
    </div>
    <div className="qr-actions">
      <Button type="button" onClick={download}>Download QR code</Button>
      <Button type="button" onClick={print}>Print QR code</Button>
    </div>
    <p className="muted" role="status">{feedback}</p>
  </>
}

export function QueueQr({ slug, businessName, lanes, services = [], branches = [] }: {
  slug: string
  businessName: string
  lanes?: readonly { branchId: string; serviceId?: string | null; status?: string }[]
  services?: readonly QrService[]
  branches?: readonly QrChoice[]
}) {
  const heading = useId()
  const [mode, setMode] = useState<QrDestination['mode']>('booking')
  const [branch, setBranch] = useState('')
  const [service, setService] = useState('')
  const [fgColor, setFgColor] = useState('#111827')
  const [caption, setCaption] = useState('')

  const activeBranches = branches.filter(item => item.active !== false)
  const selectedBranch = activeBranches.some(item => item.id === branch) ? branch : ''
  const activeServices = services.filter(item => item.active !== false &&
    (mode === 'booking' ? item.mode !== 'walk-in' : item.mode !== 'appointment') &&
    (!selectedBranch || !item.branchIds || item.branchIds.includes(selectedBranch)) &&
    (mode === 'booking' || !lanes || lanes.some(lane =>
      lane.status === 'open' && (!selectedBranch || lane.branchId === selectedBranch) &&
      (!lane.serviceId || lane.serviceId === item.id) && (!item.branchIds || item.branchIds.includes(lane.branchId)))))
  const selectedService = activeServices.some(item => item.id === service) ? service : ''
  const value = publicQrUrl(location.origin, slug, { mode, branch: selectedBranch, service: selectedService })
  if (!value) return null
  const label = mode === 'booking' ? 'Appointment booking' : 'Walk-in registration'

  return <section className="panel qr-tools" aria-labelledby={heading}>
    <h2 id={heading} className="phase-section-heading">Business QR codes</h2>
    <div className="qr-fields">
      <label className="phase-field">Destination
        <select className="ui-input" value={mode} onChange={event => {
          setMode(event.target.value === 'walk-in' ? 'walk-in' : 'booking')
          setService('')
        }}>
          <option value="booking">Appointment booking</option>
          <option value="walk-in">Walk-in registration</option>
        </select>
      </label>
      {activeBranches.length > 0 && <label className="phase-field">Branch
        <select className="ui-input" value={selectedBranch} onChange={event => { setBranch(event.target.value); setService('') }}>
          <option value="">Let visitors choose</option>
          {activeBranches.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
        </select>
      </label>}
      {activeServices.length > 0 && <label className="phase-field">Service
        <select className="ui-input" value={selectedService} onChange={event => setService(event.target.value)}>
          <option value="">Let visitors choose</option>
          {activeServices.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
        </select>
      </label>}
      <label className="phase-field">QR colour<input className="ui-input" type="color" value={fgColor} onChange={event => setFgColor(event.target.value)} /></label>
      <label className="phase-field">QR poster note<input className="ui-input" maxLength={80} value={caption} placeholder="Scan at reception" onChange={event => setCaption(event.target.value)} /></label>
    </div>
    <Code key={value + fgColor} title={businessName + ' · ' + label} value={value} fgColor={fgColor} caption={caption} />
    <div><a className="text-link" target="_blank" rel="noopener noreferrer"
      href={'https://wa.me/?text='+encodeURIComponent(businessName+' · '+label+' '+value)}>Share public link on WhatsApp</a></div>
  </section>
}

export function AppointmentCheckInQr({ privateLink }: { privateLink: string }) {
  const [visible, setVisible] = useState(false)
  const value = privateCheckInQrUrl(location.origin, privateLink)
  if (!value) return null
  return <section className="qr-tools panel" aria-label="Private appointment QR">
    <Button type="button" aria-expanded={visible} onClick={() => setVisible(current => !current)}>
      {visible ? 'Hide private check-in QR' : 'Show private check-in QR'}
    </Button>
    {visible && <Code title="Appointment check-in" value={value} privateCode />}
  </section>
}
