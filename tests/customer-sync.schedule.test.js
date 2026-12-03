import { describe, it, expect } from 'vitest'
import { nextRunAt, createNightlySchedule } from '../src/modules/customer-sync/customer-sync.schedule.js'

// Nightly at 03:00 IST = 21:30 UTC (after the 01:30 IST backup) — spec 2026-12-03.
describe('nextRunAt', () => {
  it('later today when 21:30 UTC is still ahead', () => {
    expect(nextRunAt(new Date('2026-12-03T10:00:00Z')).toISOString()).toBe('2026-12-03T21:30:00.000Z')
  })
  it('tomorrow once it has passed (or is now)', () => {
    expect(nextRunAt(new Date('2026-12-03T21:30:00Z')).toISOString()).toBe('2026-12-04T21:30:00.000Z')
    expect(nextRunAt(new Date('2026-12-03T23:00:00Z')).toISOString()).toBe('2026-12-04T21:30:00.000Z')
  })
})

describe('createNightlySchedule', () => {
  it('starts a run at the time and schedules the next night', async () => {
    const timers = []
    let now = new Date('2026-12-03T10:00:00Z')
    let started = 0
    const schedule = createNightlySchedule({
      startRun: async () => { started++ },
      now: () => now,
      setTimer: (fn, ms) => { timers.push({ fn, ms }); return timers.length },
      clearTimer: () => {},
    })
    schedule.start()
    expect(timers[0].ms).toBe(11.5 * 3600_000)
    now = new Date('2026-12-03T21:30:00Z')
    await timers[0].fn()
    expect(started).toBe(1)
    expect(timers[1].ms).toBe(24 * 3600_000)
  })

  it('a failing start is logged and the next night still scheduled', async () => {
    const timers = []
    const schedule = createNightlySchedule({
      startRun: async () => { throw new Error('boom') },
      now: () => new Date('2026-12-03T21:30:00Z'),
      setTimer: (fn, ms) => { timers.push({ fn, ms }); return 1 },
      clearTimer: () => {},
      log: { error: () => {} },
    })
    schedule.start()
    await timers[0].fn()
    expect(timers).toHaveLength(2)
  })
})
