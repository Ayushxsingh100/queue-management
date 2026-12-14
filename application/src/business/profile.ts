import { afterEvent, and, audit, DB_NOW, guardedWrite, requireFresh, sessionGuard, sessionIssue, type Session } from '../identity/authority'
import { isConstraint } from '../identity/passkeys'
import { DAY, digest, Rejected } from '../identity/protocol'
import { query, type Query, type Store } from '../persistence/d1/store'

export const roles = ['owner', 'administrator', 'receptionist', 'staff', 'branch-member'] as const
export type Role = typeof roles[number]
export const CLOCK = DB_NOW

export const profileThemes = ['classic', 'warm', 'minimal', 'contrast'] as const
export type ProfileTheme = typeof profileThemes[number]
export type OperatingStatus = 'open' | 'temporarily-closed'

export interface BusinessProfile {
  name: string
  category: string
  description: string
  highlights?: string[]
  email: string
  phone: string
  address: string
  website: string
  social: string
  map: string
  timezone: string
  region: string
  colour: string
  layout: 'standard' | 'feature'
  theme?: ProfileTheme
  operatingStatus?: OperatingStatus
  publishContact: boolean
}

function field(data: Record<string, unknown>, key: string, length: number): string {
  const type = data[key]
  if (type === undefined) return ''
  if (typeof type !== 'string') throw new Rejected(400, 'invalid_business_details')
  const value = type.trim().normalize('NFC')
  if (value.length > length || /[\p{Cc}\p{Cf}]/u.test(value)) throw new Rejected(400, 'invalid_business_details')
  return value
}

function website(data: Record<string, unknown>, key: string): string {
  const value = field(data, key, 250)
  if (!value) return ''
  try {
    const url = new URL(value)
    if (url.protocol === 'https:' && !url.username && !url.password && url.hostname.includes('.')) return url.href
  } catch { /* return the bounded validation error */ }
  throw new Rejected(400, 'invalid_external_url')
}

function profileHighlights(value: unknown): string[] {
  if (value === undefined) return []
  if (!Array.isArray(value) || value.length > 5) throw new Rejected(400, 'invalid_business_details')
  return value.map(item => field({ highlight: item }, 'highlight', 100)).filter(Boolean)
}

export function profileInput(data: Record<string, unknown>): BusinessProfile {
  const timezone = field(data, 'timezone', 64) || 'UTC'
  const name = field(data, 'name', 80)
  const category = field(data, 'category', 50)
  const region = (field(data, 'region', 2) || 'IN').toUpperCase()
  const email = field(data, 'email', 120)
  const phone = field(data, 'phone', 36)
  const colour = field(data, 'colour', 7) || '#185c40'
  const layout = data.layout ?? 'standard'
  const theme = data.theme === undefined ? 'classic' : data.theme
  const operatingStatus = data.operatingStatus === undefined ? 'open' : data.operatingStatus
  if (!name || !category || !/^[A-Z]{2}$/.test(region) || !/^#[a-f0-9]{6}$/i.test(colour) ||
      (layout !== 'standard' && layout !== 'feature') ||
      (typeof theme !== 'string' || !(profileThemes as readonly string[]).includes(theme)) ||
      (operatingStatus !== 'open' && operatingStatus !== 'temporarily-closed') ||
      (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) ||
      (phone && !/^[+0-9() .-]+$/.test(phone))) throw new Rejected(400, 'invalid_business_details')
  try { new Intl.DateTimeFormat('en', { timeZone: timezone }) } catch { throw new Rejected(400, 'invalid_timezone') }
  return {
    name, category, description: field(data, 'description', 600),
    ...(data.highlights === undefined ? {} : { highlights: profileHighlights(data.highlights) }), email, phone,
    address: field(data, 'address', 220), website: website(data, 'website'), social: website(data, 'social'),
    map: website(data, 'map'), timezone, region, colour, layout, theme: theme as ProfileTheme,
    operatingStatus, publishContact: data.publishContact === true,
  }
}

export function publicSlug(value: unknown) {
  if (typeof value !== 'string') throw new Rejected(400, 'invalid_slug')
  const slug = value.trim().toLowerCase()
  if (!/^[a-z0-9](?:[a-z0-9-]{1,46})[a-z0-9]$/.test(slug) || slug.includes('--') ||
      ['api','app','admin','about','assets','workspace','login','support','account'].includes(slug)) {
    throw new Rejected(400, 'invalid_slug')
  }
  return slug
}

export function workspaceGuard(session: Session, business: string, access: 'member' | 'manager' | 'owner' = 'member') {
  const constraint = access === 'owner' ? "AND m.role_id='owner'" :
    access === 'manager' ? "AND m.role_id IN ('owner','administrator')" : ''
  return and(sessionGuard(session, access !== 'member'), query(`
    EXISTS(SELECT 1 FROM memberships m JOIN businesses b ON b.id=m.business_id
      JOIN business_profiles p ON p.business_id=b.id
      WHERE m.user_id=? AND m.business_id=? AND m.authority_since<=? AND m.status='active' AND b.status='active'
      AND (m.role_id IS NOT NULL OR EXISTS (
        SELECT 1 FROM branch_grants g WHERE g.business_id=m.business_id AND g.user_id=m.user_id
      )) ${constraint})
  `, session.userId, business, session.authAt))
}

export function workspaceReadGuard(session: Session, business: string, management = false) {
  const member = workspaceGuard(session, business)
  return management
    ? and(member, query(`EXISTS(SELECT 1 FROM memberships m WHERE m.user_id=? AND m.business_id=?
      AND m.status='active' AND m.role_id IN ('owner','administrator'))`, session.userId, business))
    : member
}

const rolePermissions: Record<Role, readonly string[]> = {
  owner: ['branch:read','branch:manage','profile:manage','membership:manage','ownership:transfer'],
  administrator: ['branch:read','branch:manage','profile:manage','membership:manage'],
  receptionist: ['branch:read'],
  staff: ['branch:read'],
  'branch-member': ['branch:read'],
}

export function rotateAfter(
  gate: Query, session: Session, issued: Awaited<ReturnType<typeof sessionIssue>>, revokeOtherSessions = false,
): Query[] {
  const revoke = revokeOtherSessions
    ? query(`UPDATE sessions SET revoked_at=${DB_NOW} WHERE user_id=? AND revoked_at IS NULL AND ${gate.text}`,
      session.userId, ...gate.values)
    : query(`UPDATE sessions SET revoked_at=${DB_NOW} WHERE token_digest=? AND ${gate.text}`, session.digest, ...gate.values)
  return [
    revoke,
    issued.statement(gate),
  ]
}

export async function onboard(store: Store, session: Session, input: Record<string, unknown>, key: string) {
  requireFresh(session)
  if (!/^[a-zA-Z0-9-]{16,64}$/.test(key)) throw new Rejected(400, 'idempotency_key_required')
  const profile = profileInput(input)
  const slug = publicSlug(input.slug)
  const structure = JSON.stringify(profile)
  const fingerprint = await digest(JSON.stringify([slug, profile]))
  const newBusiness = crypto.randomUUID()
  const command = crypto.randomUUID()
  const gate = query('EXISTS(SELECT 1 FROM onboarding_receipts WHERE command_id=?)', command)
  const authority = sessionGuard(session, true)
  const rotated = await sessionIssue(session.userId, session.authAt, session.expiresAt)
  const ownerSlots = query("3>(SELECT count(*) FROM memberships WHERE user_id=? AND role_id='owner' AND status='active')", session.userId)
  const definitions = roles.flatMap(role => [
    query(`INSERT INTO roles SELECT ?,?,? WHERE ${gate.text}`, newBusiness, role, role, ...gate.values),
    ...rolePermissions[role].map(permission => query(`INSERT INTO role_permissions SELECT ?,?,? WHERE ${gate.text}`,
      newBusiness, role, permission, ...gate.values)),
  ])
  const statements = [
    query(`INSERT INTO onboarding_receipts SELECT ?,?,?,?,?,?,${DB_NOW}+?
      WHERE ${authority.text} AND ${ownerSlots.text}
      ON CONFLICT(user_id,request_key) DO NOTHING`,
      session.userId, key, fingerprint, command, newBusiness, slug, DAY, ...authority.values, ...ownerSlots.values),
    query(`INSERT INTO businesses SELECT ?,?,'active' WHERE ${gate.text}`, newBusiness, slug, ...gate.values),
    query(`INSERT INTO business_profiles (business_id,profile_json,updated_at)
      SELECT ?,?,${DB_NOW} WHERE ${gate.text}`, newBusiness, structure, ...gate.values),
    query(`INSERT INTO branches (business_id,id,display_name) SELECT ?,'main','Main branch' WHERE ${gate.text}`,
      newBusiness, ...gate.values),
    ...definitions,
    query(`INSERT INTO memberships(business_id,user_id,role_id,status) SELECT ?,?,'owner','active' WHERE ${gate.text}`,
      newBusiness, session.userId, ...gate.values),
    audit(command, 'business.created', session.userId, newBusiness, null, gate),
    query(`SELECT business_id AS businessId,slug,command_id AS command,request_hash AS hash
      FROM onboarding_receipts WHERE user_id=? AND request_key=? AND expires_at>${DB_NOW} AND ${authority.text}`,
      session.userId, key, ...authority.values),
    ...rotateAfter(afterEvent(command), session, rotated, true),
  ]
  let results: Awaited<ReturnType<Store['batch']>>
  try { results = await store.batch(statements) }
  catch (error) {
    if (isConstraint(error, 'businesses.slug')) throw new Rejected(409, 'slug_unavailable')
    throw error
  }
  const receipt = results.at(-3)?.results[0] as { businessId: string; slug: string; command: string; hash: string } | undefined
  if (!receipt) throw new Rejected(403, 'onboarding_unavailable')
  if (receipt.hash !== fingerprint) throw new Rejected(409, 'onboarding_payload_conflict')
  return {
    businessId: receipt.businessId, slug: receipt.slug,
    replayed: receipt.command !== command, issued: receipt.command === command ? rotated : undefined,
  }
}

export async function workspaces(store: Store, session: Session) {
  const guard = sessionGuard(session)
  return store.list<{ businessId: string; slug: string; name: string; role: Role | null }>(query(`
    SELECT b.id AS businessId,b.slug,json_extract(p.profile_json,'$.name') AS name,m.role_id AS role
    FROM memberships m JOIN businesses b ON b.id=m.business_id JOIN business_profiles p ON p.business_id=b.id
    WHERE m.user_id=? AND m.authority_since<=? AND m.status='active' AND b.status='active'
      AND (m.role_id IS NOT NULL OR EXISTS(
        SELECT 1 FROM branch_grants g WHERE g.business_id=m.business_id AND g.user_id=m.user_id
      )) AND ${guard.text}
    ORDER BY name,b.id LIMIT 50
  `, session.userId, session.authAt, ...guard.values))
}

export async function readWorkspace(store: Store, session: Session, business: string) {
  const guard = workspaceReadGuard(session, business)
  const row = await store.first<{ slug: string; role: Role | null; published: number; profile_json: string }>(query(`
    SELECT b.slug,m.role_id AS role,p.published,p.profile_json
    FROM businesses b JOIN memberships m ON m.business_id=b.id JOIN business_profiles p ON p.business_id=b.id
    WHERE b.id=? AND m.user_id=? AND ${guard.text}`, business, session.userId, ...guard.values))
  if (!row) throw new Rejected(404, 'workspace_unavailable')
  const branches = await store.list<{ id: string; name: string }>(query(`
    SELECT b.id,b.display_name AS name FROM branches b
    JOIN operation_branches ob ON ob.business_id=b.business_id AND ob.id=b.id
    WHERE b.business_id=? AND ob.active=1 AND ${guard.text}
      AND EXISTS (SELECT 1 FROM memberships m WHERE m.business_id=b.business_id AND m.user_id=?
        AND (m.role_id IS NOT NULL OR EXISTS(SELECT 1 FROM branch_grants g
          WHERE g.business_id=b.business_id AND g.branch_id=b.id AND g.user_id=m.user_id)))
    ORDER BY b.id LIMIT 50`, business, ...guard.values, session.userId))
  const profile = JSON.parse(row.profile_json) as BusinessProfile
  const delegated = row.role==='receptionist' || row.role==='staff' ? [row.role] : await store.list<{role:string}>(query(
    "SELECT DISTINCT role_id AS role FROM branch_grants WHERE business_id=? AND user_id=? AND role_id IN('receptionist','staff','branch-administrator') AND "+guard.text,
    business,session.userId,...guard.values)).then(rows=>rows.map(item=>item.role))
  const preview = publicProjection(row.slug, profile)
  return {
    slug: row.slug, role: row.role, status: 'active', published: Boolean(row.published), branches,
    preview,delegated,
    ...(['owner','administrator'].some(role => role === row.role) ? {
      settings: profile, contactVerification: { email: 'unverified', phone: 'unverified' },
    } : {}),
  }
}

export async function saveProfile(store: Store, session: Session, business: string, input: Record<string, unknown>) {
  requireFresh(session)
  const profile = profileInput(input)
  const published = input.published
  if (typeof published !== 'boolean') throw new Rejected(400, 'invalid_publication_status')
  const saved = await guardedWrite(store, { type: published ? 'profile.published_or_updated' : 'profile.unpublished_or_updated',
    actor: session.userId, business }, workspaceGuard(session, business, 'manager'), gate => [
    query(`UPDATE business_profiles SET profile_json=json_patch(
        json_object('highlights',coalesce(json_extract(profile_json,'$.highlights'),json('[]'))),?),
        published=?,updated_at=${DB_NOW},version=version+1
      WHERE business_id=? AND ${gate.text}`, JSON.stringify(profile), Number(published), business, ...gate.values),
  ])
  if (!saved) throw new Rejected(404, 'workspace_unavailable')
}

export function publicProjection(slug: string, profile: BusinessProfile) {
  return {
    slug, name: profile.name, category: profile.category, description: profile.description, address: profile.address,
    website: profile.website, social: profile.social, map: profile.map, colour: profile.colour, layout: profile.layout,
    theme: profile.theme ?? 'classic',
    operatingStatus: profile.operatingStatus ?? 'open',
    ...(profile.highlights?.length ? { highlights: profile.highlights } : {}),
    ...(profile.publishContact ? { email: profile.email, phone: profile.phone } : {}),
  }
}

export async function readPublic(store: Store, slug: string) {
  const row = await store.first<{ id: string; profile_json: string; logo: number; cover: number }>(query(`
    SELECT b.id, p.profile_json,
      EXISTS(SELECT 1 FROM business_media m WHERE m.business_id=b.id AND m.slot='logo') AS logo,
      EXISTS(SELECT 1 FROM business_media m WHERE m.business_id=b.id AND m.slot='cover') AS cover
    FROM businesses b JOIN business_profiles p ON p.business_id=b.id
    WHERE b.slug=? AND b.status='active' AND p.published=1`, slug))
  if (!row) throw new Rejected(404, 'profile_unavailable')
  const branches = await store.list<{ id: string; name: string; timeZone: string; week: string | null; overrides: string | null }>(query(`
    SELECT b.id,b.display_name AS name,o.time_zone AS timeZone,c.week,c.overrides
    FROM operation_branches o JOIN branches b USING(business_id,id)
    LEFT JOIN operation_calendars c ON c.business_id=o.business_id AND c.scope='branch' AND c.branch_id=o.id
    WHERE o.business_id=? AND o.active=1 ORDER BY b.display_name LIMIT 16`, row.id))
  const today = new Date().toISOString().slice(0, 10)
  const horizon = new Date(Date.now() + 14 * DAY).toISOString().slice(0, 10)
  return {
    ...publicProjection(slug, JSON.parse(row.profile_json) as BusinessProfile),
    logo: Boolean(row.logo),
    cover: Boolean(row.cover),
    branches: branches.map(branch => {
      const overrides = branch.overrides ? JSON.parse(branch.overrides) as { date: string; windows: unknown[] }[] : []
      return {
        id: branch.id,
        name: branch.name,
        timeZone: branch.timeZone,
        hours: branch.week ? JSON.parse(branch.week) : [],
        closures: overrides
          .filter(o => o.windows.length === 0 && o.date >= today && o.date <= horizon)
          .map(o => o.date)
          .sort(),
      }
    }),
  }
}
