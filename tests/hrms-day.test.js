import { describe, it, expect } from 'vitest'
import { hrmsDay, punchTimes, readItems } from '../src/lib/hrms/day.js'

// What the HRMS's words mean (spec 2026-12-29-hrms-attendance-design). Every shape below was seen live on 29 Dec 2026.
const TODAY = '2026-12-29'
const LATER = new Date('2026-12-30T12:00:00Z')
const view = (items, day = '2026-12-10', nowMinutes = 12 * 60) => hrmsDay({ day, today: TODAY, nowMinutes, row: { items, ...punchTimes(day, items, LATER) } })
const state = (...a) => view(...a).state

describe('punch times', () => {
  it('are India time', () => {
    const { inAt, outAt } = punchTimes('2026-12-06', ['In:10:04 AM', 'Out:06:54 PM'], LATER)
    expect(inAt.toISOString()).toBe('2026-12-06T04:34:00.000Z')
    expect(outAt.toISOString()).toBe('2026-12-06T13:24:00.000Z')
    expect(punchTimes('2026-12-06', ['In:12:10 AM', 'Out:12:30 PM'], LATER).inAt.toISOString()).toBe('2026-12-05T18:40:00.000Z')
  })
  it('an Out before the In is the next morning', () => {
    expect(punchTimes('2026-12-08', ['In:09:08 AM', 'Out:09:00 AM'], LATER).outAt.toISOString()).toBe('2026-12-09T03:30:00.000Z')
  })
  it('one punch seen twice, a missed punch, or an Out still to come is no Out', () => {
    expect(punchTimes('2026-12-13', ['In:10:08 AM', 'Out:10:08 AM'], LATER).outAt).toBe(null)
    expect(punchTimes('2026-12-13', ['In:10:08 AM', 'Out:Missed Punch'], LATER).outAt).toBe(null)
    expect(punchTimes(TODAY, ['In:10:08 AM', 'Out:09:00 AM'], new Date('2026-12-29T08:00:00Z')).outAt).toBe(null)
    expect(punchTimes('2026-12-13', [], LATER)).toEqual({ inAt: null, outAt: null })
  })
})

describe('a finished day', () => {
  it('present, late, left early: the HRMS decides, not our clock', () => {
    expect(state(['In:11:40 AM', 'Out:06:54 PM', 'InOut:P', 'Shift:Broadband'])).toBe('PRESENT')
    expect(state(['In:10:04 AM', 'Out:06:54 PM', 'InOut:P', 'l_t_m_k:Late Mark'])).toBe('LATE')
    expect(state(['In:10:04 AM', 'Out:04:54 PM', 'InOut:P', 'e_d_m_k:Early Departure Mark'])).toBe('LEFT_EARLY')
    expect(state(['InOut:P', 'Shift:Flexi Shift'])).toBe('PRESENT')
    expect(state(['In:10:04 AM', 'Out:06:54 PM'])).toBe('PRESENT')
  })
  it('absent and half day, also when there are punches', () => {
    expect(state(['InOut:A', 'Shift:Broadband'])).toBe('ABSENT')
    expect(state(['In:10:04 AM', 'Out:11:54 AM', 'InOut:A', 'InOut:A'])).toBe('ABSENT')
    expect(state(['In:10:04 AM', 'Out:01:54 PM', 'InOut:ABSHD'])).toBe('HALF_DAY')
  })
  it('a missed punch out', () => {
    expect(state(['In:10:04 AM', 'Out:Missed Punch', 'InOut:HRADJOD'])).toBe('NOT_ENDED')
    expect(state(['In:10:08 AM', 'Out:10:08 AM', 'InOut:P'])).toBe('NOT_ENDED')
  })
  it('weekly off and holidays; someone who worked that day is present', () => {
    expect(state(['InOut:WEO'])).toBe('OFF')
    expect(state(['InOut:A', 'InOut:WEO'])).toBe('OFF')
    expect(state(['AR:WEO (Day Basis) [ACCEPT]', 'Shift:Broadband'])).toBe('OFF')
    expect(view(['Holiday:Dhulivandan', 'InOut:PHY'])).toMatchObject({ state: 'HOLIDAY', holidayName: 'Dhulivandan' })
    expect(state(['In:10:04 AM', 'Out:06:54 PM', 'InOut:WEO'])).toBe('PRESENT')
    expect(state(['In:10:04 AM', 'Out:06:54 PM', 'InOut:A', 'InOut:WEO'])).toBe('PRESENT')
  })
  it('a code we do not know is shown by its punches, else as its own entry', () => {
    expect(state(['In:10:04 AM', 'Out:06:54 PM', 'InOut:HRADJOD'])).toBe('PRESENT')
    expect(state(['InOut:HRADJOD', 'Shift:Broadband'])).toBe('OTHER')
    expect(state([])).toBe('NONE')
  })
})

describe('leave: the latest status of the day', () => {
  it('approved is leave, asked for is "requested" — never absent', () => {
    expect(view(['Leave:PL [ACCEPT]', 'Shift:Broadband'])).toMatchObject({ state: 'LEAVE', notes: ['Leave (PL) approved'] })
    expect(view(['Leave:CL [SUBMIT]', 'InOut:A'])).toMatchObject({ state: 'LEAVE_REQUESTED', notes: ['Leave (CL) requested'] })
    expect(state(['AR:WEO (Day Basis) [SUBMIT]'])).toBe('OFF_REQUESTED')
  })
  it('punches win over leave, and the leave stays in the notes', () => {
    expect(view(['+ Leave:COMP OFF ADJUST [SUBMIT]', 'In:10:04 AM', 'Out:06:54 PM', 'InOut:WEO'])).toMatchObject({ state: 'PRESENT', notes: ['Leave (COMP OFF ADJUST) requested'] })
  })
  it('a refused leave changes nothing but is still said', () => {
    expect(view(['Leave:PL [REJECT]', 'InOut:A'])).toMatchObject({ state: 'ABSENT', notes: ['Leave (PL) reject'] })
  })
  it('a correction request is a note', () => {
    expect(view(['AR:FPC (Time) 10:00-19:00 [SUBMIT]', 'In:10:04 AM', 'Out:06:54 PM', 'InOut:P'])).toMatchObject({ state: 'PRESENT', notes: ['Correction requested'] })
  })
  it('several leaves in one entry', () => {
    expect(readItems(['Leave:PL [ACCEPT] + Leave:CL [SUBMIT]']).leaves).toEqual([{ type: 'PL', status: 'approved' }, { type: 'CL', status: 'requested' }])
  })
})

describe('today and the days ahead', () => {
  it('someone at work is Working, whatever the HRMS calls the unfinished day', () => {
    for (const code of ['InOut:ABSHD', 'InOut:A', 'InOut:WEO']) expect(state(['In:10:15 AM', code], TODAY)).toBe('WORKING')
    expect(state(['In:10:15 AM'], TODAY)).toBe('WORKING')
  })
  it('no punch yet is "not started" until 18:00, then what the HRMS says', () => {
    expect(state(['InOut:A'], TODAY)).toBe('NOT_STARTED')
    expect(state([], TODAY, 19 * 60)).toBe('NOT_STARTED')
    expect(state(['InOut:A'], TODAY, 18 * 60)).toBe('ABSENT')
    expect(state(['Leave:PL [ACCEPT]'], TODAY)).toBe('LEAVE')
  })
  it('punched out today is not called absent or half day before the HRMS closes the day', () => {
    expect(state(['In:09:15 AM', 'Out:12:30 PM', 'InOut:A'], TODAY)).toBe('PRESENT')
  })
  it('a day ahead shows only leave, offs and holidays', () => {
    expect(state(['InOut:A'], '2026-12-31')).toBe('NONE')
    expect(state(['Leave:PL [SUBMIT]'], '2026-12-31')).toBe('LEAVE_REQUESTED')
    expect(state(['InOut:WEO'], '2026-12-31')).toBe('OFF')
  })
  it('nothing copied', () => {
    expect(hrmsDay({ day: TODAY, row: null, today: TODAY, nowMinutes: 700 }).state).toBe('NOT_STARTED')
    expect(hrmsDay({ day: '2026-12-01', row: null, today: TODAY, nowMinutes: 700 }).state).toBe('NONE')
  })
})

// Shapes met in the real HRMS on its first copy, 29 Dec 2026.
describe('real entries', () => {
  const read = (items) => hrmsDay({ day: '2026-12-10', row: { items, ...punchTimes('2026-12-10', items) }, today: '2026-12-29', nowMinutes: 840 })
  it('leave shown only as a status code is leave', () => {
    expect(read(['InOut:COL']).state).toBe('LEAVE')
    expect(read(['InOut:CL', 'InOut:WEO']).state).toBe('LEAVE')
  })
  it('a cancelled request is said so and does not count; a part-day approval does', () => {
    expect(read(['Leave:COL [CANCEL]', 'InOut:WEO'])).toMatchObject({ state: 'OFF', notes: ['Leave (COL) cancelled'] })
    expect(read(['Leave:PL [CANCEL(1)]', 'Leave:PL [ACCEPT(0.5)]'])).toMatchObject({ state: 'LEAVE', notes: ['Leave (PL) cancelled', 'Leave (PL) approved'] })
  })
  it('work on a holiday, with comp off asked for', () => {
    expect(read(['Holiday:Diwali Holiday', '+ Leave:COMP OFF ADJUST [ACCEPT]', 'In:10:00 AM', 'Out:06:30 PM', 'InOut:PHY'])).toMatchObject({ state: 'PRESENT', notes: ['Leave (COMP OFF ADJUST) approved'] })
  })
})
