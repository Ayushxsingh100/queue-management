import { describe, expect, it } from 'vitest'
import { invalidationVersion } from '../../src/protocol'

describe('queue invalidation', () => {
  it('accepts a nonnegative integer version', () => {
    expect(invalidationVersion('{"type":"invalidate","version":3}')).toBe(3)
  })

  it.each([undefined, 'null', 'broken', '{"version":3}', '{"type":"invalidate","version":-1}', '{"type":"invalidate","version":1.5}', '{"type":"invalidate","version":9007199254740992}'])(
    'discards malformed or unsupported messages (%s)',
    (data) => expect(invalidationVersion(data)).toBeUndefined(),
  )
})
