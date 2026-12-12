import { DB_NOW, guardedWrite, requireFresh, type Session } from '../identity/authority'
import { Rejected } from '../identity/protocol'
import { query, type Store } from '../persistence/d1/store'
import { workspaceGuard, workspaceReadGuard } from './profile'

export type MediaSlot = 'logo' | 'cover'
const pngMagic = Uint8Array.of(137,80,78,71,13,10,26,10)
const limits = {
  logo: { bytes: 16384, width: 256, height: 256 },
  cover: { bytes: 32768, width: 480, height: 240 },
}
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

export async function sanitizePng(input: Uint8Array<ArrayBuffer>, slot: MediaSlot): Promise<ArrayBuffer> {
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
  return clean.buffer
}

export async function storeMedia(store: Store, session: Session, business: string, slot: MediaSlot, input: ArrayBuffer | null) {
  requireFresh(session)
  const authority = workspaceGuard(session, business, 'manager')
  if (!await store.first(query(`SELECT 1 WHERE ${authority.text}`, ...authority.values))) {
    throw new Rejected(404, 'workspace_unavailable')
  }
  const image = input ? await sanitizePng(new Uint8Array(input), slot) : null
  const done = await guardedWrite(store, { type: image ? 'branding.image_updated' : 'branding.image_removed', actor: session.userId, business },
    authority, gate => image ? [
      query(`INSERT INTO business_media SELECT ?,?,? WHERE ${gate.text}
        ON CONFLICT(business_id,slot) DO UPDATE SET png=excluded.png`, business, slot, image, ...gate.values),
      query(`UPDATE business_profiles SET updated_at=${DB_NOW},version=version+1 WHERE business_id=? AND ${gate.text}`, business, ...gate.values),
    ] : [
      query(`DELETE FROM business_media WHERE business_id=? AND slot=? AND ${gate.text}`, business, slot, ...gate.values),
    ])
  if (!done) throw new Rejected(404, 'workspace_unavailable')
}

export async function readMedia(store: Store, id: string, slot: MediaSlot, session?: Session) {
  const scope = session ? workspaceReadGuard(session, id) : query("b.status='active' AND p.published=1")
  const result = await store.first<{ png: ArrayBuffer | number[] }>(query(`
    SELECT m.png FROM business_media m JOIN businesses b ON b.id=m.business_id
    JOIN business_profiles p ON p.business_id=b.id
    WHERE ${session ? 'b.id' : 'b.slug'}=? AND m.slot=? AND ${scope.text}`, id, slot, ...scope.values))
  if (!result) throw new Rejected(404, 'media_unavailable')
  return new Response(result.png instanceof ArrayBuffer ? result.png : Uint8Array.from(result.png), {
    headers: { 'Content-Type': 'image/png', 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'no-store' },
  })
}
