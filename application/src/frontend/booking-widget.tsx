import { useEffect, useState } from 'react'
import { Copy } from 'lucide-react'
import { Button } from './components'
import { call, describeError } from './identity-client'
import { publicQrUrl } from './queue-qr'

type Catalogue = { branches: { id: string; name: string }[]; services: { id: string; name: string; branchIds: string[] }[] }

export function BookingWidget({ slug }: { slug: string }) {
  const [catalogue, setCatalogue] = useState<Catalogue>()
  const [opened, setOpened] = useState(false)
  const [branch, setBranch] = useState('')
  const [service, setService] = useState('')
  const [style, setStyle] = useState('link')
  const [message, setMessage] = useState('')

  useEffect(() => {
    if (!opened) return
    const controller = new AbortController()
    void call<Catalogue>('/public/' + slug + '/booking/catalog', { signal: controller.signal }).then(result => {
      if (!controller.signal.aborted) setCatalogue(result)
    }).catch((error: unknown) => { if (!controller.signal.aborted) setMessage(describeError(error)) })
    return () => controller.abort()
  }, [opened, slug])

  const baseUrl = branch
    ? `${location.origin}/book/${encodeURIComponent(slug)}/b/${encodeURIComponent(branch)}` + (service ? `?service=${encodeURIComponent(service)}` : '')
    : publicQrUrl(location.origin, slug, { mode: 'booking', branch: branch || undefined, service: service || undefined })
  const embedUrl = `${location.origin}/embed/${encodeURIComponent(slug)}` +
    (branch ? `/b/${encodeURIComponent(branch)}` : '') + (service ? `?service=${encodeURIComponent(service)}` : '')
  const escaped = (style === 'iframe' ? embedUrl : baseUrl)?.replaceAll('&', '&amp;').replaceAll('"', '&quot;')
  const markup = escaped
    ? (style === 'iframe'
        ? `<iframe src="${escaped}" title="Book an appointment" width="100%" height="640" style="border:0" referrerpolicy="no-referrer"></iframe>`
        : '<a href="' + escaped + '"' + (style === 'button' ? ' class="booking-button"' : '') + '>Book an appointment</a>')
    : ''

  async function copy() {
    try { await navigator.clipboard.writeText(markup); setMessage('Booking link copied.') }
    catch { setMessage('Select and copy the HTML below.') }
  }

  return (
    <details className="panel" onToggle={event => setOpened(event.currentTarget.open)}>
      <summary>Website booking link</summary>
      <div className="grid gap-3">
        <p className="muted text-sm">Share a public branch booking link or isolated embed iframe. Private workspace and staff routes keep frame-ancestors blocked.</p>
        {catalogue && (
          <div className="booking-grid">
            <label className="booking-field">
              <span>Link branch</span>
              <select className="ui-input" value={branch} onChange={event => { setBranch(event.target.value); setService('') }}>
                <option value="">All branches</option>
                {catalogue.branches.map(item => <option value={item.id} key={item.id}>{item.name}</option>)}
              </select>
            </label>
            <label className="booking-field">
              <span>Link service</span>
              <select className="ui-input" value={service} onChange={event => setService(event.target.value)}>
                <option value="">All services</option>
                {catalogue.services.filter(item => !branch || item.branchIds.includes(branch))
                  .map(item => <option value={item.id} key={item.id}>{item.name}</option>)}
              </select>
            </label>
          </div>
        )}
        <label className="booking-field">
          <span>Link presentation</span>
          <select className="ui-input" value={style} onChange={event => setStyle(event.target.value)}>
            <option value="link">Text link</option>
            <option value="button">Site-styled button</option>
            <option value="iframe">Isolated embed iframe</option>
          </select>
        </label>
        <label className="booking-field">
          <span>Booking link HTML</span>
          <textarea className="ui-input" readOnly value={markup} rows={3} />
        </label>
        <div className="sv-actions">
          <Button type="button" variant="primary" disabled={!markup} onClick={() => void copy()}>
            <Copy size={15} aria-hidden="true" /> Copy booking link
          </Button>
          {message && <p role="status" className="muted text-sm">{message}</p>}
        </div>
      </div>
    </details>
  )
}
