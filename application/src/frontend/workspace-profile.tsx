import { useState, type FormEvent } from 'react'
import { Button, Input } from './components'
import { ApiFailure, call, describeError, write } from './identity-client'

export interface ProfileSettings {
  name: string; category: string; description: string; address: string; email: string; phone: string
  highlights?: string[]
  website: string; social: string; map: string; region: string; timezone: string
  colour: string; layout: 'standard' | 'feature'; theme?: 'classic' | 'warm' | 'minimal' | 'contrast'
  operatingStatus?: 'open' | 'temporarily-closed'; publishContact: boolean
}
export type PublicBranchHours = {
  id: string; name: string; timeZone: string
  hours: { weekday: number; startMinute: number; endMinute: number }[]
  closures: string[]
}
export type PublicProfile = Pick<ProfileSettings, 'name' | 'category' | 'description' | 'highlights' | 'address' | 'website' | 'social' | 'map' | 'colour' | 'layout' | 'theme' | 'operatingStatus'> &
  { slug: string; email?: string; phone?: string; logo?: boolean; cover?: boolean; branches?: PublicBranchHours[] }

const dayLabels = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday']
const clock = (minutes: number) => String(Math.floor(minutes / 60)).padStart(2, '0') + ':' + String(minutes % 60).padStart(2, '0')
const themeStyles: Record<string, { backgroundColor?: string; color?: string }> = {
  classic: {},
  warm: { backgroundColor: '#fdf8f3' },
  minimal: { backgroundColor: '#fafafa' },
  contrast: { backgroundColor: '#ffffff', color: '#111827' },
}

export function profileValues(form: HTMLFormElement) {
  const formData = new FormData(form)
  const values = Object.fromEntries(formData)
  const highlights = String(values.highlights ?? '').split(/\r?\n/).map(line => line.trim()).filter(Boolean)
  return { ...values, highlights, publishContact: formData.has('publishContact'), published: formData.has('published') }
}

export function ProfileFields({ initial, create = false }: { initial?: ProfileSettings; create?: boolean }) {
  return (
    <div className="profile-fields">
      <Input label="Business name" id="business-name" name="name" required maxLength={80} defaultValue={initial?.name} />
      <Input label="Business category" id="business-category" name="category" required maxLength={50} defaultValue={initial?.category} />
      {create && <Input label="Public address slug" id="business-slug" name="slug" required minLength={3} maxLength={48} />}
      <Input label="Timezone" id="business-timezone" name="timezone" defaultValue={initial?.timezone ?? 'Asia/Kolkata'} required />
      <Input label="Region code" id="business-region" name="region" maxLength={2} defaultValue={initial?.region ?? 'IN'} required />
      <label className="phase-field wide" htmlFor="description">Description
        <textarea id="description" name="description" className="ui-input" rows={3} maxLength={600} defaultValue={initial?.description} />
      </label>
      <label className="phase-field wide" htmlFor="business-highlights">Business highlights
        <textarea id="business-highlights" name="highlights" className="ui-input" maxLength={504} rows={4}
          aria-describedby="business-highlights-help" defaultValue={initial?.highlights?.join('\n')} />
        <span id="business-highlights-help" className="muted">Up to five highlights, one per line, with up to 100 characters each.</span>
      </label>
      <Input label="Address" id="business-address" name="address" maxLength={220} defaultValue={initial?.address} />
      <Input label="Email (unverified)" id="business-email" name="email" type="email" maxLength={120} defaultValue={initial?.email} />
      <Input label="Phone (unverified)" id="business-phone" name="phone" type="tel" maxLength={36} defaultValue={initial?.phone} />
      <Input label="Website HTTPS URL" id="business-website" name="website" type="url" defaultValue={initial?.website} />
      <Input label="Social HTTPS URL" id="business-social" name="social" type="url" defaultValue={initial?.social} />
      <Input label="Maps HTTPS URL" id="business-map" name="map" type="url" defaultValue={initial?.map} />
      <Input label="Brand colour" id="business-colour" name="colour" type="color" defaultValue={initial?.colour ?? '#185c40'} />
      <label className="phase-field" htmlFor="layout">Public layout
        <select name="layout" id="layout" className="ui-input" defaultValue={initial?.layout ?? 'standard'}>
          <option value="standard">Standard</option><option value="feature">Feature cover</option>
        </select>
      </label>
      <label className="phase-field" htmlFor="theme">Visual theme
        <select name="theme" id="theme" className="ui-input" defaultValue={initial?.theme ?? 'classic'}>
          <option value="classic">Classic</option><option value="warm">Warm sand</option>
          <option value="minimal">Minimal slate</option><option value="contrast">High contrast</option>
        </select>
      </label>
      <label className="phase-field" htmlFor="operatingStatus">Operating status
        <select name="operatingStatus" id="operatingStatus" className="ui-input" defaultValue={initial?.operatingStatus ?? 'open'}>
          <option value="open">Open for bookings</option>
          <option value="temporarily-closed">Temporarily closed</option>
        </select>
      </label>
      <label className="check wide"><input type="checkbox" name="publishContact" defaultChecked={initial?.publishContact} /> Show the business email and phone on the public profile</label>
    </div>
  )
}

export function ProfileCard({ profile, mediaBase, preview = false }: { profile: PublicProfile; mediaBase: string; preview?: boolean }) {
  const [failed, setFailed] = useState<string[]>([])
  const colour = /^#[a-f0-9]{6}$/i.test(profile.colour) ? profile.colour : '#185c40'
  const media = (slot: 'logo' | 'cover') => {
    if (!(profile[slot] || preview) || failed.includes(mediaBase + slot)) return null
    return <img className={'brand-' + slot} alt={slot === 'logo' ? profile.name + ' logo' : ''} src={mediaBase + slot}
      onError={() => setFailed(current => [...current, mediaBase + slot])} />
  }
  const links = [['Website',profile.website], ['Social profile',profile.social], ['Map directions',profile.map]] as const
  const themeStyle = themeStyles[profile.theme ?? 'classic'] ?? {}
  return (
    <article className={'brand-card ' + (profile.layout === 'feature' ? 'brand-feature' : '')}
      style={{ borderTopColor: colour, ...themeStyle }}>
      {media('cover')}
      <div className="brand-card-main">
        <div className="flex flex-wrap items-center gap-4">
          {media('logo')}
          <div>
            <p className="eyebrow">{profile.category}</p>
            <h1 className="phase-title">{profile.name}</h1>
            {profile.operatingStatus === 'temporarily-closed' && (
              <p role="status" className="queue-state mt-1">Temporarily closed</p>
            )}
          </div>
        </div>
        {profile.description && <p className="mt-5 whitespace-pre-wrap">{profile.description}</p>}
        {Boolean(profile.highlights?.length) && <ul aria-label="Business highlights" className="mt-4 list-disc pl-5">
          {profile.highlights?.map((highlight, index) => <li key={index}>{highlight}</li>)}
        </ul>}
        {profile.address && <p className="muted mt-3">{profile.address}</p>}
        {profile.email && <p className="mt-3">{profile.email}</p>}
        {profile.phone && <p>{profile.phone}</p>}
        {Boolean(profile.branches?.length) && (
          <details className="mt-4">
            <summary>Branch opening hours and closures</summary>
            <ul className="mt-2 list-disc pl-5">
              {profile.branches!.map(branch => (
                <li key={branch.id}>
                  <strong>{branch.name}</strong> ({branch.timeZone})
                  {branch.hours.length > 0 && <ul className="mt-1">
                    {branch.hours.map((h, i) => <li key={i}>{dayLabels[h.weekday]} {clock(h.startMinute)}–{clock(h.endMinute)}</li>)}
                  </ul>}
                  {branch.closures.length > 0 && <p className="muted">Upcoming closures: {branch.closures.join(', ')}</p>}
                </li>
              ))}
            </ul>
          </details>
        )}
        {links.some(([, address]) => Boolean(address?.startsWith('https://'))) && (
          <ul className="phase-links mt-4">
            {links.filter(([, address]) => Boolean(address?.startsWith('https://'))).map(([label,address]) => (
              <li key={label}><a href={address} rel="noopener noreferrer">{label}</a></li>
            ))}
          </ul>
        )}
      </div>
    </article>
  )
}

export function ProfileEditor({ id, settings, published, preview, refresh }: {
  id: string; settings: ProfileSettings; published: boolean; preview: PublicProfile; refresh: () => void
}) {
  const [status, setStatus] = useState('')
  const [busy, setBusy] = useState(false)
  const [mediaVersion, setMediaVersion] = useState(0)
  const [livePreview, setLivePreview] = useState<PublicProfile>(preview)
  const base = '/workspaces/' + id
  async function perform(fn: () => Promise<void>, success: string) {
    setBusy(true); setStatus('')
    try { await fn(); setStatus(success) } catch (error) { setStatus(describeError(error)) } finally { setBusy(false) }
  }
  function handleFormChange(form: HTMLFormElement) {
    const v = profileValues(form) as Record<string, unknown>
    setLivePreview(curr => ({
      ...curr,
      name: String(v.name || curr.name),
      category: String(v.category || curr.category),
      description: String(v.description ?? ''),
      highlights: Array.isArray(v.highlights) ? v.highlights as string[] : curr.highlights,
      address: String(v.address ?? ''),
      website: String(v.website ?? ''),
      social: String(v.social ?? ''),
      map: String(v.map ?? ''),
      colour: String(v.colour ?? curr.colour),
      layout: (v.layout === 'feature' ? 'feature' : 'standard'),
      theme: (typeof v.theme === 'string' ? v.theme as ProfileSettings['theme'] : curr.theme),
      operatingStatus: (v.operatingStatus === 'temporarily-closed' ? 'temporarily-closed' : 'open'),
      email: v.publishContact ? String(v.email ?? '') : undefined,
      phone: v.publishContact ? String(v.phone ?? '') : undefined,
    }))
  }
  function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const data = profileValues(event.currentTarget)
    void perform(async () => { await write(base + '/profile', data, 'PUT'); refresh() }, 'Profile saved.')
  }
  function upload(event: FormEvent<HTMLFormElement>, slot: 'logo' | 'cover') {
    event.preventDefault()
    const file = new FormData(event.currentTarget).get('image')
    if (!(file instanceof File) || !file.size || file.type !== 'image/png') {
      setStatus('Choose a PNG image.'); return
    }
    void perform(async () => {
      await call(base + '/media/' + slot, { method: 'PUT', body: file, headers: { 'Content-Type': 'image/png' } })
      setMediaVersion(current => current + 1)
    }, 'Image saved.')
  }
  const previewBase = '/api/v2' + base + '/media/'
  return (
    <>
      <section className="panel">
        <h2 className="phase-section-heading">Business profile</h2>
        <form className="phase-form" onSubmit={save} onChange={e => handleFormChange(e.currentTarget)}>
          <ProfileFields initial={settings} />
          <label className="check"><input name="published" type="checkbox" defaultChecked={published} /> Publish this profile</label>
          <Button disabled={busy}>Save profile</Button>
        </form>
        <p className="muted mt-3 text-sm">Public address <a className="text-link ml-1" href={'/profile/' + preview.slug}>/profile/{preview.slug}</a></p>
      </section>
      <section className="panel">
        <h2 className="phase-section-heading">Logo and cover</h2>
        <p className="muted mt-2">PNG only. Logo up to 256 × 256 and 16 KiB. Cover up to 480 × 240 and 32 KiB.</p>
        {(['logo','cover'] as const).map(slot => (
          <form key={slot} className="phase-form compact" onSubmit={event => upload(event, slot)}>
            <Input id={'image-' + slot} name="image" type="file" accept="image/png" label={'Upload ' + slot} required />
            <div className="phase-actions"><Button disabled={busy}>Save {slot}</Button>
              <Button type="button" disabled={busy} onClick={() => void perform(async () => {
                await call(base + '/media/' + slot, { method:'DELETE' })
                setMediaVersion(value => value + 1)
              }, 'Image removed.')}>Remove {slot}</Button></div>
          </form>
        ))}
      </section>
      <p role="status" className="phase-feedback">{status}</p>
      <section className="panel">
        <h2 className="phase-section-heading mb-4">Public profile preview</h2>
        <ProfileCard profile={livePreview} key={mediaVersion} mediaBase={previewBase} preview />
      </section>
    </>
  )
}

export function isAuthenticationFailure(error: unknown) {
  return error instanceof ApiFailure && error.status === 401
}
