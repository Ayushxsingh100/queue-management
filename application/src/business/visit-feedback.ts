import { DB_NOW } from '../identity/authority'
import { Rejected } from '../identity/protocol'
import { query, type Store } from '../persistence/d1/store'
import { integer, text } from './operations-input'
import { guestAccess } from './queue'

export async function recordVisitFeedback(store: Store, entryId: string, key: string | undefined,
  payload: Record<string, unknown>) {
  const access = await guestAccess(entryId, key)
  const rating = integer(payload.rating, 1, 5)
  const comment = text(payload.comment, 500)
  const active = "e.status='completed' AND " + access.text
  const result = await store.first(query(
    "INSERT INTO queue_feedback(business_id,entry_id,rating,comment,recorded_at)" +
    " SELECT e.business_id,e.id,?,?," + DB_NOW + " FROM queue_entries e WHERE " + active +
    " ON CONFLICT(business_id,entry_id) DO NOTHING RETURNING rating",
    rating, comment, ...access.values))
  if (result) return { recorded: true }
  const existing = await store.first<{ rating: number; comment: string }>(query(
    "SELECT f.rating,f.comment FROM queue_feedback f JOIN queue_entries e" +
    " ON e.business_id=f.business_id AND e.id=f.entry_id WHERE " + active, ...access.values))
  if (!existing) throw new Rejected(404, 'feedback_visit_unavailable')
  if (existing.rating !== rating || existing.comment !== comment) throw new Rejected(409, 'feedback_already_recorded')
  return { recorded: true }
}
