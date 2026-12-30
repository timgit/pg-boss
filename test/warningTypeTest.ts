import { describe, it, expect, expectTypeOf } from 'vitest'

import { warningTypes } from '../src/index.ts'
import type { IndexBloat, PgBossEventMap, Warning } from '../src/types.ts'

describe('warning event types', () => {
  it('delivers a Warning to the listener', () => {
    expectTypeOf<PgBossEventMap['warning']>().toEqualTypeOf<[warning: Warning]>()
  })

  it('narrows data by an exported constant', () => {
    const pausedQueue = (warning: Warning) => warning.type === warningTypes.queue_paused ? warning.data.queue : null
    const data = { queue: 'email', name: 'email', pausedOn: new Date(0), queuedCount: 1 }

    expect(pausedQueue({ type: 'queue_paused', message: '', data })).toBe('email')
  })

  it('narrows data by type', () => {
    expectTypeOf<Extract<Warning, { type: 'queue_paused' }>['data']>()
      .toEqualTypeOf<{ queue: string, name: string, pausedOn: Date, queuedCount: number }>()
    expectTypeOf<Extract<Warning, { type: 'index_bloat' }>['data']>().toEqualTypeOf<IndexBloat>()
  })
})
