import { describe, it, expectTypeOf } from 'vitest'

import type { IndexBloat, PgBossEventMap, Warning } from '../src/types.ts'

describe('warning event types', () => {
  it('delivers a Warning to the listener', () => {
    expectTypeOf<PgBossEventMap['warning']>().toEqualTypeOf<[warning: Warning]>()
  })

  it('narrows data by type', () => {
    expectTypeOf<Extract<Warning, { type: 'queue_paused' }>['data']>()
      .toEqualTypeOf<{ name: string, pausedOn: Date, queuedCount: number }>()
    expectTypeOf<Extract<Warning, { type: 'index_bloat' }>['data']>().toEqualTypeOf<IndexBloat>()
  })
})
