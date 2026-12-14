import { DB_NOW, guardedWrite, requireFresh, type Session } from '../identity/authority'
import { digest, Rejected } from '../identity/protocol'
import { query, type Store } from '../persistence/d1/store'
import { id } from './operations-input'
import { workspaceGuard, workspaceReadGuard } from './profile'

export type MediaSlot = 'logo' | 'cover'
export type EntityMediaKind = 'staff' | 'service'
export type MediaVisibility = 'private' | 'public'
const MAX_TENANT_MEDIA_BYTES = 1_048_576
const pngMagic = Uint8Array.of(137,80,78,71,13,10,26,10)
const limits = {
  logo: { bytes: 16384, width: 256, height: 256 },
  cover: { bytes: 32768, width: 480, height: 240 },
  staff: { bytes: 16384, width: 256, height: 256 },
  service: { bytes: 24576, width: 320, height: 240 },
} as const
const crcTable = Uint32Array.from({ length: 256 }, (_, index) => {
  let value = index
  for (let bit = 0; bit < 8; bit++) value = (value >>> 1) ^ (value & 1 ? 0xedb88320 : 0)
  return value
})
function crc(bytes: Uint8Array): number {
  let value = 0xffffffff
  for (const byte of bytes) value = (crcTable[(value ^ byte) & 255]! ^ (value >>> 8))
  return (value ^ 0xffffffff) >>> 0
}

export function mediaSlot(value: string): MediaSlot {
  if (value !== 'logo' && value !== 'cover') throw new Rejected(404, 'media_unavailable')
  return value
}

export function entityMediaKind(value: string): EntityMediaKind {
  if (value !== 'staff' && value !== 'service') throw new Rejected(404, 'media_unavailable')
  return value
}

export async function sanitizePngWithMeta(
  input: Uint8Array<ArrayBuffer>,
  slot: MediaSlot | EntityMediaKind,
): Promise<{ clean: ArrayBuffer; width: number; height: number }> {
  const limit = limits[slot]
  const invalid = () => new Rejected(400, 'invalid_png')
  if (input.length > limit.bytes) throw new Rejected(413, 'media_too_large')
  if (input.length < 45 || !pngMagic.every((v, i) => v === input[i])) throw invalid()
  const view = new DataView(input.buffer, input.byteOffset, input.byteLength)
  const output: Uint8Array[] = [pngMagic]
  const compressed: Uint8Array<ArrayBuffer>[] = []
  let width = 0, height = 0, channels = 0, ended = false, dataClosed = false
  let chunks = 0
  for (let offset = 8; offset < input.length;) {
    if (++chunks > 64 || ended || offset + 12 > input.length) throw invalid()
    const length = view.getUint32(offset)
    const end = offset + 12 + length
    if (end > input.length) throw invalid()
    const kind = String.fromCharCode(...input.subarray(offset + 4, offset + 8))
    if (!/^[A-Za-z]{4}$/.test(kind) || (input[offset + 6]! & 32) ||
        crc(input.subarray(offset + 4, end - 4)) !== view.getUint32(end - 4)) throw invalid()
    if (offset === 8 && kind !== 'IHDR') throw invalid()
    if (kind === 'IHDR') {
      const data = offset + 8
      if (offset !== 8 || length !== 13) throw invalid()
      width = view.getUint32(data)
      height = view.getUint32(data + 4)
      const colour = input[data + 9]
      channels = colour === 0 ? 1 : colour === 2 ? 3 : colour === 4 ? 2 : colour === 6 ? 4 : 0
      if (!width || !height || width > limit.width || height > limit.height || !channels ||
          input[data + 8] !== 8 || input[data + 10] !== 0 || input[data + 11] !== 0 || input[data + 12] !== 0) throw invalid()
      output.push(input.subarray(offset, end))
    } else if (kind === 'IDAT') {
      if (dataClosed) throw invalid()
      compressed.push(input.subarray(offset + 8, end - 4))
      output.push(input.subarray(offset, end))
    } else if (kind === 'IEND') {
      if (length !== 0 || !compressed.length) throw invalid()
      ended = true
      output.push(input.subarray(offset, end))
    } else {
      if (!(input[offset + 4]! & 32) || kind === 'acTL' || kind === 'fdAT' || kind === 'fcTL') throw invalid()
      dataClosed ||= compressed.length > 0
    }
    offset = end
  }
  if (!ended) throw invalid()
  const rowSize = 1 + width * channels
  const decodedSize = rowSize * height
  const reader = new Blob(compressed).stream().pipeThrough(new DecompressionStream('deflate')).getReader()
  let decoded = 0
  try {
    for (;;) {
      const { value, done } = await reader.read()
      if (done) break
      if (decoded + value.length > decodedSize) throw invalid()
      for (let i = (rowSize - decoded % rowSize) % rowSize; i < value.length; i += rowSize) {
        if (value[i]! > 4) throw invalid()
      }
      decoded += value.length
    }
    if (decoded !== decodedSize) throw invalid()
  } catch {
    await reader.cancel().catch(() => undefined)
    throw invalid()
  } finally { reader.releaseLock() }
  const clean = new Uint8Array(output.reduce((sum, part) => sum + part.length, 0))
  let offset = 0
  for (const part of output) { clean.set(part, offset); offset += part.length }
  return { clean: clean.buffer, width, height }
}

export async function sanitizePng(input: Uint8Array<ArrayBuffer>, slot: MediaSlot): Promise<ArrayBuffer> {
  return (await sanitizePngWithMeta(input, slot)).clean
}

export async function storeMedia(store: Store, session: Session, business: string, slot: MediaSlot, input: ArrayBuffer | null) {
  requireFresh(session)
  const authority = workspaceGuard(session, business, 'manager')
  if (!await store.first(query(`SELECT 1 WHERE ${authority.text}`, ...authority.values))) {
    throw new Rejected(404, 'workspace_unavailable')
  }
  const image = input ? await sanitizePng(new Uint8Array(input), slot) : null
  const quotaGuard = image ? query(
    `(coalesce((SELECT sum(length(png)) FROM business_media WHERE business_id=? AND slot<>?),0)+
      coalesce((SELECT sum(byte_size) FROM business_media_blobs WHERE business_id=?),0)+?)<=?`,
    business, slot, business, image.byteLength, MAX_TENANT_MEDIA_BYTES) : query('1')
  const done = await guardedWrite(store, { type: image ? 'branding.image_updated' : 'branding.image_removed', actor: session.userId, business },
    authority, gate => image ? [
      query(`INSERT INTO business_media SELECT ?,?,? WHERE ${gate.text} AND ${quotaGuard.text}
        ON CONFLICT(business_id,slot) DO UPDATE SET png=excluded.png`, business, slot, image, ...gate.values, ...quotaGuard.values),
      query(`UPDATE business_profiles SET updated_at=${DB_NOW},version=version+1 WHERE business_id=? AND ${gate.text} AND ${quotaGuard.text}`,
        business, ...gate.values, ...quotaGuard.values),
    ] : [
      query(`DELETE FROM business_media WHERE business_id=? AND slot=? AND ${gate.text}`, business, slot, ...gate.values),
    ])
  if (!done) throw new Rejected(409, 'media_quota_or_workspace_unavailable')
}

export async function readMedia(store: Store, idValue: string, slot: MediaSlot, session?: Session) {
  const scope = session ? workspaceReadGuard(session, idValue) : query("b.status='active' AND p.published=1")
  const result = await store.first<{ png: ArrayBuffer | number[] }>(query(`
    SELECT m.png FROM business_media m JOIN businesses b ON b.id=m.business_id
    JOIN business_profiles p ON p.business_id=b.id
    WHERE ${session ? 'b.id' : 'b.slug'}=? AND m.slot=? AND ${scope.text}`, idValue, slot, ...scope.values))
  if (!result) throw new Rejected(404, 'media_unavailable')
  return new Response(result.png instanceof ArrayBuffer ? result.png : Uint8Array.from(result.png), {
    headers: { 'Content-Type': 'image/png', 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'no-store' },
  })
}

async function blobDigest(bytes: ArrayBuffer): Promise<string> {
  const hash = await crypto.subtle.digest('SHA-256', bytes)
  return digest(btoa(String.fromCharCode(...new Uint8Array(hash))))
}

export async function storeEntityMedia(
  store: Store,
  session: Session,
  business: string,
  kind: EntityMediaKind,
  rawEntityId: string,
  input: ArrayBuffer | null,
  rawVisibility?: string | null,
) {
  requireFresh(session)
  const entityId = id(rawEntityId)
  const authority = workspaceGuard(session, business, 'manager')
  const table = kind === 'staff' ? 'operation_staff' : 'operation_services'
  if (!await store.first(query(`SELECT 1 FROM ${table} WHERE business_id=? AND id=? AND ${authority.text}`,
    business, entityId, ...authority.values))) {
    throw new Rejected(404, 'media_unavailable')
  }
  if (input === null) {
    const removed = await guardedWrite(
      store,
      { type: `operations.${kind}.image_removed`, actor: session.userId, business },
      authority,
      gate => [
        query(`DELETE FROM entity_media WHERE business_id=? AND kind=? AND entity_id=? AND ${gate.text}`,
          business, kind, entityId, ...gate.values),
        query(`DELETE FROM business_media_blobs WHERE business_id=? AND NOT EXISTS(
          SELECT 1 FROM entity_media e WHERE e.business_id=business_media_blobs.business_id
            AND e.digest=business_media_blobs.digest) AND ${gate.text}`, business, ...gate.values),
      ],
    )
    if (!removed) throw new Rejected(404, 'media_unavailable')
    return { removed: true }
  }

  const visibility: MediaVisibility = kind === 'service' ? 'public' : (rawVisibility === 'public' ? 'public' : 'private')
  const { clean, width, height } = await sanitizePngWithMeta(new Uint8Array(input), kind)
  const hash = await blobDigest(clean)
  const existingBlob = await store.first<{ digest: string }>(query(
    `SELECT digest FROM business_media_blobs WHERE business_id=? AND digest=?`, business, hash))
  const addedBytes = existingBlob ? 0 : clean.byteLength
  const quotaRow = await store.first<{ used: number }>(query(
    `SELECT coalesce((SELECT sum(length(png)) FROM business_media WHERE business_id=?),0) +
            coalesce((SELECT sum(byte_size) FROM business_media_blobs WHERE business_id=?),0) AS used`,
    business, business))
  if ((quotaRow?.used ?? 0) + addedBytes > MAX_TENANT_MEDIA_BYTES) {
    throw new Rejected(409, 'media_quota_exceeded')
  }
  const quotaGate = query(
    `(coalesce((SELECT sum(length(png)) FROM business_media WHERE business_id=?),0)+
      coalesce((SELECT sum(byte_size) FROM business_media_blobs WHERE business_id=?),0)+
      CASE WHEN EXISTS(SELECT 1 FROM business_media_blobs WHERE business_id=? AND digest=?) THEN 0 ELSE ? END)<=?`,
    business, business, business, hash, clean.byteLength, MAX_TENANT_MEDIA_BYTES)
  const entityExists = query(`EXISTS(SELECT 1 FROM ${table} WHERE business_id=? AND id=?)`, business, entityId)
  const done = await guardedWrite(
    store,
    { type: `operations.${kind}.image_updated`, actor: session.userId, business },
    authority,
    gate => [
      query(`INSERT INTO business_media_blobs SELECT ?,?,'image/png',?,?,?,?,${DB_NOW}
        WHERE ${gate.text} AND ${entityExists.text} AND ${quotaGate.text}
        ON CONFLICT(business_id,digest) DO NOTHING`,
      business, hash, clean.byteLength, width, height, clean, ...gate.values, ...entityExists.values, ...quotaGate.values),
      query(`INSERT INTO entity_media SELECT ?,?,?,?,?,${DB_NOW}
        WHERE ${gate.text} AND EXISTS(SELECT 1 FROM business_media_blobs WHERE business_id=? AND digest=?)
        ON CONFLICT(business_id,kind,entity_id) DO UPDATE SET digest=excluded.digest,
          visibility=CASE WHEN excluded.kind='service' THEN 'public' ELSE excluded.visibility END,
          updated_at=excluded.updated_at`,
      business, kind, entityId, hash, visibility, ...gate.values, business, hash),
      query(`DELETE FROM business_media_blobs WHERE business_id=? AND NOT EXISTS(
        SELECT 1 FROM entity_media e WHERE e.business_id=business_media_blobs.business_id
          AND e.digest=business_media_blobs.digest) AND ${gate.text}`, business, ...gate.values),
    ],
  )
  if (!done) throw new Rejected(409, 'media_quota_exceeded')
  return { digest: hash, visibility, width, height, bytes: clean.byteLength, deduplicated: Boolean(existingBlob) }
}

export async function setStaffMediaVisibility(
  store: Store,
  session: Session,
  business: string,
  rawStaffId: string,
  visibility: unknown,
) {
  requireFresh(session)
  const staffId = id(rawStaffId)
  if (visibility !== 'public' && visibility !== 'private') throw new Rejected(400, 'invalid_operation_details')
  const authority = workspaceGuard(session, business, 'manager')
  const exists = query(`EXISTS(SELECT 1 FROM entity_media WHERE business_id=? AND kind='staff' AND entity_id=?)`, business, staffId)
  const updated = await guardedWrite(
    store,
    { type: 'operations.staff.image_visibility', actor: session.userId, business },
    authority,
    gate => [
      query(`UPDATE entity_media SET visibility=?,updated_at=${DB_NOW}
        WHERE business_id=? AND kind='staff' AND entity_id=? AND ${gate.text} AND ${exists.text}`,
      visibility, business, staffId, ...gate.values, ...exists.values),
    ],
  )
  if (!updated) throw new Rejected(404, 'media_unavailable')
  return { staffId, visibility }
}

export async function readEntityMedia(
  store: Store,
  idOrSlug: string,
  kind: EntityMediaKind,
  rawEntityId: string,
  session?: Session,
) {
  const entityId = id(rawEntityId)
  const scope = session ? workspaceReadGuard(session, idOrSlug) : query("b.status='active' AND p.published=1")
  const publicFilter = session ? '' : kind === 'staff'
    ? "AND em.visibility='public' AND EXISTS(SELECT 1 FROM operation_staff st WHERE st.business_id=b.id AND st.id=em.entity_id AND st.active=1)"
    : "AND em.visibility='public' AND EXISTS(SELECT 1 FROM operation_services sv WHERE sv.business_id=b.id AND sv.id=em.entity_id AND sv.active=1)"
  const result = await store.first<{ png: ArrayBuffer | number[] }>(query(`
    SELECT mb.png FROM entity_media em
    JOIN business_media_blobs mb ON mb.business_id=em.business_id AND mb.digest=em.digest
    JOIN businesses b ON b.id=em.business_id
    JOIN business_profiles p ON p.business_id=b.id
    WHERE ${session ? 'b.id' : 'b.slug'}=? AND em.kind=? AND em.entity_id=? ${publicFilter} AND ${scope.text}`,
  idOrSlug, kind, entityId, ...scope.values))
  if (!result) throw new Rejected(404, 'media_unavailable')
  return new Response(result.png instanceof ArrayBuffer ? result.png : Uint8Array.from(result.png), {
    headers: { 'Content-Type': 'image/png', 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'no-store' },
  })
}
