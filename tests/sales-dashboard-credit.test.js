import { describe, it, expect } from 'vitest'
import { creditFor, dayCounts, monthBounds, salesCredit, salesKeyOf } from '../src/modules/sales-dashboard/credit.js'

// Who gets credit for an activation (spec 2026-12-09-sales-activation-dashboard §5, §6.1).
const act = (id, iso, salesPersonKey) => ({ id, activatedAt: new Date(iso), salesPersonKey })
const claim = (userId, nameKey, from, to = null) => ({ userId, nameKey, validFrom: new Date(from), validTo: to ? new Date(to) : null })

describe('creditFor', () => {
  it('credit splits at the hand-over instant', () => {
    const claims = [
      claim('ravi', 'ravi patil', '1970-01-01T00:00:00Z', '2026-12-05T04:30:00Z'),
      claim('priya', 'ravi patil', '2026-12-05T04:30:00Z'),
    ]
    const { byUser, unassigned } = creditFor([act('a', '2026-12-04T06:00:00Z', 'ravi patil'), act('b', '2026-12-06T06:00:00Z', 'ravi patil')], claims)
    expect(byUser.get('ravi').map((a) => a.id)).toEqual(['a'])
    expect(byUser.get('priya').map((a) => a.id)).toEqual(['b'])
    expect(unassigned).toEqual([])
  })
  it('the hand-over instant itself belongs to the new holder', () => {
    const claims = [claim('ravi', 'k', '1970-01-01T00:00:00Z', '2026-12-05T04:30:00Z'), claim('priya', 'k', '2026-12-05T04:30:00Z')]
    expect(creditFor([act('x', '2026-12-05T04:30:00Z', 'k')], claims).byUser.get('priya')).toHaveLength(1)
  })
  it('blank or unclaimed sales person → unassigned', () => {
    const { byUser, unassigned } = creditFor([act('a', '2026-12-04T06:00:00Z', null), act('b', '2026-12-04T06:00:00Z', 'nobody')], [claim('ravi', 'ravi patil', '1970-01-01T00:00:00Z')])
    expect(byUser.size).toBe(0)
    expect(unassigned.map((a) => a.id)).toEqual(['a', 'b'])
  })
  it('odd spacing and case in Synnefo still credit the holder (keys are normalized)', () => {
    const { byUser } = creditFor([act('a', '2026-12-04T06:00:00Z', 'madhav jalba more')], [claim('m', 'madhav jalba more', '1970-01-01T00:00:00Z')])
    expect(byUser.get('m')).toHaveLength(1)
  })
})

describe('dayCounts', () => {
  it('the current month counts only the days so far', () => {
    const days = dayCounts([act('a', '2026-12-03T06:00:00Z', 'k'), act('b', '2026-12-03T07:00:00Z', 'k')], '2026-12', '2026-12-09')
    expect(days).toHaveLength(9)
    expect(days[2]).toEqual({ day: '2026-12-03', count: 2 })
    expect(days[0]).toEqual({ day: '2026-12-01', count: 0 })
  })
  it('a past month counts all its days', () => {
    expect(dayCounts([], '2026-11', '2026-12-09')).toHaveLength(30)
  })
  it('the 1st of the month has one day', () => {
    expect(dayCounts([], '2026-12', '2026-12-01')).toHaveLength(1)
  })
  it('uses the IST day (23:30 IST on the 3rd is the 3rd)', () => {
    const days = dayCounts([act('a', '2026-12-03T18:00:00Z', 'k')], '2026-12', '2026-12-09')
    expect(days[2].count).toBe(1)
  })
})

describe('monthBounds', () => {
  it('is the IST month', () => {
    const b = monthBounds('2026-12')
    expect(b.gte.toISOString()).toBe('2026-11-30T18:30:00.000Z')
    expect(b.lt.toISOString()).toBe('2026-12-31T18:30:00.000Z')
  })
})

// Team leaders type themselves into "Added by" and leave "Sales person" blank (owner, 18 Dec 2026).
describe('salesKeyOf', () => {
  it('Sales person when filled; else the Added by name', () => {
    expect(salesKeyOf({ salesPersonKey: 'vansh pradeep pagore', addedBy: 'DEEPAK SALVE' })).toBe('vansh pradeep pagore')
    expect(salesKeyOf({ salesPersonKey: null, addedBy: '  DEEPAK   SALVE ' })).toBe('deepak salve')
    expect(salesKeyOf({ salesPersonKey: null, addedBy: null })).toBeNull()
  })
  it('is what sales credit uses by default', () => {
    const { byUser } = creditFor([{ id: 'a', activatedAt: new Date('2026-12-04T06:00:00Z'), salesPersonKey: null, addedBy: 'Deepak Salve' }], [
      claim('deepak', 'deepak salve', '1970-01-01T00:00:00Z'),
    ])
    expect(byUser.get('deepak')).toHaveLength(1)
  })
})

// A team leader's activations are the rows whose "User Added By" is their Name in Synnefo, whoever the Sales person is
// (owner, 18 Dec 2026).
describe('salesCredit', () => {
  const role = (r, c) => ({ ...c, user: { role: r } })
  const at = new Date('2026-12-04T06:00:00Z')
  const row = (id, salesPersonKey, addedBy) => ({ id, activatedAt: at, salesPersonKey, addedBy })
  const since = '1970-01-01T00:00:00Z'
  const sales = [role('SALES_EXECUTIVE', claim('vansh', 'vansh pagore', since)), role('TEAM_LEADER', claim('deepak', 'deepak salve', since))]
  it("User Added By = a team leader's name → the team leader's, even with an executive as Sales person", () => {
    const { byUser } = salesCredit([row('a', 'vansh pagore', 'DEEPAK SALVE'), row('b', 'vansh pagore', 'Office Desk')], sales, [])
    expect(byUser.get('deepak').map((a) => a.id)).toEqual(['a'])
    expect(byUser.get('vansh').map((a) => a.id)).toEqual(['b'])
  })
  it("a technician holding that Added-by name keeps the row", () => {
    const tech = [role('TECHNICIAN', claim('t', 'deepak salve', since))]
    expect(salesCredit([row('a', 'vansh pagore', 'DEEPAK SALVE')], sales, tech).byUser.get('vansh')).toHaveLength(1)
  })
  it("before the team leader's name was given, Sales person decides", () => {
    const later = [sales[0], role('TEAM_LEADER', claim('deepak', 'deepak salve', '2026-12-10T00:00:00Z'))]
    expect(salesCredit([row('a', 'vansh pagore', 'DEEPAK SALVE')], later, []).byUser.get('vansh')).toHaveLength(1)
  })
})
