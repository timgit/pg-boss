// Verifies Nurse's event loop delay meter on the real Bun runtime (#1037). Bun's
// monitorEventLoopDelay() shares one process-wide histogram and already omits the timer's
// resolution from its samples. Nurse samples its own interval into a private histogram instead.
import { monitorEventLoopDelay, performance } from 'node:perf_hooks'
import { describe, expect, test } from 'bun:test'
import Nurse from '../../src/nurse.ts'

describe('Nurse event loop delay on Bun', () => {
  test('measures stalls accurately without sharing or resetting monitorEventLoopDelay', async () => {
    const nurse = new Nurse()
    const external = monitorEventLoopDelay({ resolution: 20 })
    external.enable()
    nurse.start()

    try {
      await nurse.check()

      await Bun.sleep(60)
      const until = performance.now() + 80
      while (performance.now() < until);
      await Bun.sleep(60)

      // On Bun, monitorEventLoopDelay() returns a process-wide singleton; resetting it must not
      // wipe Nurse's samples, and the 80 ms stall must not read 20 ms short.
      external.reset()

      const sample = await nurse.check()
      expect(sample.loopDelayMax).toBeGreaterThan(55)
      expect(sample.loopDelay).toBeGreaterThanOrEqual(0)

      await Bun.sleep(80)
      const countBefore = external.count
      expect(countBefore).toBeGreaterThan(0)
      await nurse.check()
      expect(external.count).toBeGreaterThanOrEqual(countBefore)
    } finally {
      nurse.stop()
      external.disable()
    }
  })
})
