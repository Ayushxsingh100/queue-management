export type TokenSequence = Readonly<{
  businessDay: string
  laneId: string
  sequence: number
}>

export type QueueEntryIdentity = Readonly<{ entryId: string; token: TokenSequence }>

export type QueueCursor = Readonly<{ restoreEpoch: string; eventVersion: number }>
export const subscriptionRefreshCode = 4001
export const subscriptionEndedCode = 4002
type QueueAudience = Readonly<{ audience: 'staff' | 'public' }> |
  Readonly<{ audience: 'pass'; passScope: string }>

export type SubscriptionScope = Readonly<{
  readonly businessId: string
  readonly branchId: string
}> & QueueAudience

export type Invalidation = SubscriptionScope & Readonly<{ cursor: QueueCursor }>

export type HintAction = 'ignore' | 'refresh' | 'reset'

export function classifyHint(
  subscribed: SubscriptionScope,
  current: QueueCursor,
  hint: Invalidation,
): HintAction {
  if (hint.businessId !== subscribed.businessId || hint.branchId !== subscribed.branchId ||
      hint.audience !== subscribed.audience || !Number.isSafeInteger(hint.cursor.eventVersion) ||
      hint.cursor.eventVersion < 0 || !hint.cursor.restoreEpoch) return 'ignore'
  if (subscribed.audience === 'pass' && (hint.audience !== 'pass' || hint.passScope !== subscribed.passScope)) return 'ignore'
  if (hint.cursor.restoreEpoch !== current.restoreEpoch) return 'reset'
  return hint.cursor.eventVersion > current.eventVersion ? 'refresh' : 'ignore'
}

export interface OutboxLease {
  readonly businessId: string
  readonly branchId: string
  readonly eventId: string
  readonly leaseId: string
  readonly attempts: number
}
