import { describe, it, expect } from 'vitest'
import { ATTENDANCE_ROLES, dayState, isOffDay, istDay, istMinutes, needsStart } from '../src/lib/attendance.js'

// Part 2 rules (spec docs/superpowers/specs/2026-11-27-technicians-02-attendance-design.md).
// Times are IST: 09:30 start, on time by 10:00, end 18:00.
const at = (day, hhmm) => new Date(`${day}T${hhmm}:00+05:30`)
const TODAY = '2026-11-27'
const PAST = '2026-11-26'
const FUTURE = '2026-11-28'
const rec = (day, start, end, over = {}) => ({
  startedAt: start ? at(day, start) : null,
  endedAt: end ? at(day, end) : null,
  overrideStatus: null,
  ...over,
})
const state = (args) => dayState({ today: TODAY, nowMinutes: 12 * 60, off: null, ...args })

describe('IST helpers', () => {
  it('an instant falls on its India date and minute', () => {
    expect(istDay(new Date('2026-11-26T20:00:00Z'))).toBe('2026-11-27') // 01:30 IST next day
    expect(istMinutes(at(TODAY, '09:45'))).toBe(585)
  })
})

describe('day state, first match wins', () => {
  it('an override beats everything', () => {
    expect(state({ day: PAST, record: rec(PAST, null, null, { overrideStatus: 'PRESENT' }) }).state).toBe('MARKED_PRESENT')
    expect(state({ day: PAST, record: rec(PAST, '09:40', '18:10', { overrideStatus: 'ABSENT' }) }).state).toBe('MARKED_ABSENT')
  })
  it('holiday / off day without work', () => {
    expect(state({ day: PAST, record: null, off: 'HOLIDAY' }).state).toBe('HOLIDAY')
    expect(state({ day: PAST, record: null, off: 'OFF' }).state).toBe('OFF')
  })
  it('working on an off day still counts the times', () => {
    expect(state({ day: PAST, record: rec(PAST, '09:40', '18:05'), off: 'OFF' }).state).toBe('PRESENT')
  })
  it('a past working day with no start is absent', () => {
    expect(state({ day: PAST, record: null }).state).toBe('ABSENT')
  })
  it('started but never ended (a past day)', () => {
    expect(state({ day: PAST, record: rec(PAST, '09:40', null) }).state).toBe('NOT_ENDED')
  })
  it('late and left early, alone or together', () => {
    const late = state({ day: PAST, record: rec(PAST, '10:20', '18:00') })
    expect(late).toMatchObject({ state: 'LATE', late: true, leftEarly: false })
    const early = state({ day: PAST, record: rec(PAST, '09:50', '17:30') })
    expect(early).toMatchObject({ state: 'LEFT_EARLY', late: false, leftEarly: true })
    expect(state({ day: PAST, record: rec(PAST, '10:20', '17:30') })).toMatchObject({ state: 'LATE', late: true, leftEarly: true })
  })
  it('10:00 sharp is on time; 18:00 sharp is a full day', () => {
    expect(state({ day: PAST, record: rec(PAST, '10:00', '18:00') })).toMatchObject({ state: 'PRESENT', late: false, leftEarly: false })
  })
  it('today: working, not started yet, or absent after 18:00', () => {
    expect(state({ day: TODAY, record: rec(TODAY, '10:30', null) })).toMatchObject({ state: 'WORKING', late: true })
    expect(state({ day: TODAY, record: null }).state).toBe('NOT_STARTED')
    expect(state({ day: TODAY, record: null, nowMinutes: 18 * 60 }).state).toBe('ABSENT')
  })
  it('future days are blank', () => {
    expect(state({ day: FUTURE, record: null }).state).toBe('NONE')
  })
})

describe('off days are what the admin chose', () => {
  it('weekly off weekdays and holiday dates', () => {
    const cfg = { weeklyOff: [0], holidays: new Map([['2026-11-12', 'Diwali']]) }
    expect(isOffDay('2026-11-29', cfg)).toBe('OFF') // a Sunday
    expect(isOffDay('2026-11-12', cfg)).toBe('HOLIDAY')
    expect(isOffDay('2026-11-27', cfg)).toBe(null)
    expect(isOffDay('2026-11-29', { weeklyOff: [], holidays: new Map() })).toBe(null)
  })
})

describe('the Start-day gate', () => {
  const gate = (over) => needsStart({ role: 'TECHNICIAN', record: null, off: null, nowMinutes: 9 * 60 + 15, ...over })
  it('blocks an attendance role on a working day 09:00–18:00 until started', () => {
    expect(gate({})).toBe(true)
    expect(gate({ record: rec(TODAY, '09:20', null) })).toBe(false)
    expect(gate({ record: rec(TODAY, null, null, { overrideStatus: 'PRESENT' }) })).toBe(false)
  })
  it('not before 09:00, not from 18:00, not on off days, not for other roles', () => {
    expect(gate({ nowMinutes: 8 * 60 + 59 })).toBe(false)
    expect(gate({ nowMinutes: 18 * 60 })).toBe(false)
    expect(gate({ off: 'HOLIDAY' })).toBe(false)
    expect(gate({ role: 'ADMIN' })).toBe(false)
    expect(gate({ role: 'SALES_MANAGER' })).toBe(false)
  })
  it('the four attendance roles', () => {
    expect([...ATTENDANCE_ROLES].sort()).toEqual(['AREA_HEAD', 'SALES_EXECUTIVE', 'TEAM_LEADER', 'TECHNICIAN'])
  })
})
