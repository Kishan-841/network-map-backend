import { describe, it, expect } from 'vitest'
import { silenceOf, alertPlan, alertText } from '../src/lib/tracking-alerts.js'

// GPS-off / silent-technician notifications (owner, 30 Nov 2026).
const T = (h, m) => new Date(Date.UTC(2026, 10, 30, h, m) - 5.5 * 3600_000) // IST clock
describe('when a technician counts as silent', () => {
  const day = { startedAt: T(9, 40), endedAt: null }
  it('no point for 30 minutes during an open day, 09:45–18:00 IST', () => {
    expect(silenceOf({ day, lastAt: T(11, 0), now: T(11, 29) })).toBeNull()
    expect(silenceOf({ day, lastAt: T(11, 0), now: T(11, 31) })).toEqual({ since: T(11, 0) })
  })
  it('no point at all: counted from Start day', () => {
    expect(silenceOf({ day, lastAt: null, now: T(10, 15) })).toEqual({ since: T(9, 40) })
  })
  it('never outside the working window, before Start day or after End day', () => {
    expect(silenceOf({ day, lastAt: T(17, 0), now: T(18, 5) })).toBeNull()
    expect(silenceOf({ day: { startedAt: null, endedAt: null }, lastAt: null, now: T(12, 0) })).toBeNull()
    expect(silenceOf({ day: { startedAt: T(9, 40), endedAt: T(12, 0) }, lastAt: T(11, 0), now: T(12, 30) })).toBeNull()
  })
})

describe('who is told, and when', () => {
  const since = T(11, 0)
  it('first time: the technician and their area head', () => {
    expect(alertPlan(null, since, T(11, 31))).toEqual({ technician: true, areaHead: true })
  })
  it('then the technician every 30 minutes, at most 3 times; the area head once', () => {
    const a = { since, techCount: 1, techAt: T(11, 31), headAt: T(11, 31) }
    expect(alertPlan(a, since, T(11, 50))).toEqual({ technician: false, areaHead: false })
    expect(alertPlan(a, since, T(12, 2))).toEqual({ technician: true, areaHead: false })
    expect(alertPlan({ ...a, techCount: 3, techAt: T(12, 30) }, since, T(13, 30))).toEqual({ technician: false, areaHead: false })
  })
  it('a technician part that never got through is tried again; a delivered area-head part is not', () => {
    expect(alertPlan({ since, techCount: 0, techAt: null, headAt: T(11, 31) }, since, T(11, 36))).toEqual({ technician: true, areaHead: false })
  })
  it('wording: GPS off when the phone said so', () => {
    expect(alertText({ name: 'Ravi Kumar', since, gpsOff: false }).areaHead).toEqual({ title: 'No location from Ravi Kumar', body: 'Nothing since 11:00. Their phone may be off, or Gazon stopped.' })
    expect(alertText({ name: 'Ravi Kumar', since, gpsOff: true }).areaHead.title).toBe('Ravi Kumar’s GPS is off')
    expect(alertText({ name: 'Ravi', since, gpsOff: true }).technician.title).toBe('Your location is off')
  })
})
