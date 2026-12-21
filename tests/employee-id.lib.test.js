import { describe, it, expect } from 'vitest'
import { normalizeName, cleanEmployeeId, planEmployeeIds } from '../src/lib/employee-id.js'

// Employee IDs (spec docs/superpowers/specs/2026-12-21-employee-ids-design.md).
describe('normalizeName', () => {
  it('trims, lower-cases and collapses inner whitespace', () => {
    expect(normalizeName('  Yogesh   JOSHI ')).toBe('yogesh joshi')
    expect(normalizeName('a\t b')).toBe('a b')
    expect(normalizeName(null)).toBe('')
    expect(normalizeName(undefined)).toBe('')
  })
})

describe('cleanEmployeeId', () => {
  it('trims; blank → null; numbers become text', () => {
    expect(cleanEmployeeId(' E1 ')).toBe('E1')
    expect(cleanEmployeeId('   ')).toBeNull()
    expect(cleanEmployeeId(null)).toBeNull()
    expect(cleanEmployeeId(1042)).toBe('1042')
  })
})

const U = (id, name, employeeId = null, extra = {}) => ({ id, name, email: `${id}@t`, role: 'SURVEYOR', isActive: true, employeeId, ...extra })

describe('planEmployeeIds', () => {
  it('gives the ID to every login with the same name', () => {
    const users = [U('a', 'Yogesh Joshi'), U('b', 'yogesh  joshi', null, { role: 'AREA_HEAD', isActive: false })]
    const [row] = planEmployeeIds([{ name: ' YOGESH JOSHI ', employeeId: 'E1' }], users).rows
    expect(row.outcome).toBe('set')
    expect(row.row).toBe(1)
    expect(row.employeeId).toBe('E1')
    expect(row.users.map((u) => u.id).sort()).toEqual(['a', 'b'])
    expect(row.users[1]).toEqual({ id: 'b', email: 'b@t', role: 'AREA_HEAD', isActive: false, previous: null })
  })
  it('shows the previous ID being replaced', () => {
    const [row] = planEmployeeIds([{ name: 'A', employeeId: 'E2' }], [U('a', 'A', 'E1')]).rows
    expect(row.outcome).toBe('set')
    expect(row.users[0].previous).toBe('E1')
  })
  it('unchanged when every matched login already has it', () => {
    const [row] = planEmployeeIds([{ name: 'A', employeeId: 'E1' }], [U('a', 'A', 'E1'), U('b', 'a', 'E1')]).rows
    expect(row.outcome).toBe('unchanged')
  })
  it('set when only some matched logins have it', () => {
    const [row] = planEmployeeIds([{ name: 'A', employeeId: 'E1' }], [U('a', 'A', 'E1'), U('b', 'a')]).rows
    expect(row.outcome).toBe('set')
  })
  it('not_found for a name nobody has', () => {
    const [row] = planEmployeeIds([{ name: 'Nobody', employeeId: 'E1' }], [U('a', 'A')]).rows
    expect(row.outcome).toBe('not_found')
  })
  it('taken when a login with a different name holds the ID', () => {
    const [row] = planEmployeeIds([{ name: 'A', employeeId: 'E1' }], [U('a', 'A'), U('b', 'Bee', 'E1')]).rows
    expect(row.outcome).toBe('taken')
    expect(row.holder).toBe('Bee')
  })
  it('taken when another sheet row gives the same ID to a different name (both rows)', () => {
    const out = planEmployeeIds([{ name: 'A', employeeId: 'E1' }, { name: 'B', employeeId: 'E1' }], [U('a', 'A'), U('b', 'B')]).rows
    expect(out.map((r) => r.outcome)).toEqual(['taken', 'taken'])
    expect(out[0].holder).toBe('B')
    expect(out[1].holder).toBe('A')
  })
  it('when a login already holds the ID, only the sheet row naming someone else is taken', () => {
    const out = planEmployeeIds([{ name: 'B', employeeId: 'E1' }, { name: 'A', employeeId: 'E1' }], [U('a', 'A', 'E1'), U('b', 'B')]).rows
    expect(out.map((r) => r.outcome)).toEqual(['taken', 'unchanged'])
    expect(out[0].holder).toBe('A')
  })
  it('conflict when the same name appears again with a different ID (every such row)', () => {
    const out = planEmployeeIds(
      [{ name: 'A', employeeId: 'E1' }, { name: 'B', employeeId: 'E9' }, { name: ' a ', employeeId: 'E2' }],
      [U('a', 'A'), U('b', 'B')],
    ).rows
    expect(out.map((r) => r.outcome)).toEqual(['conflict', 'set', 'conflict'])
  })
  it('invalid: blank name, blank ID, ID over 40 characters — checked first', () => {
    const out = planEmployeeIds(
      [{ name: ' ', employeeId: 'E1' }, { name: 'A', employeeId: '' }, { name: 'A', employeeId: 'x'.repeat(41) }, { name: 'A', employeeId: 'x'.repeat(40) }],
      [U('a', 'A')],
    ).rows
    expect(out.map((r) => r.outcome)).toEqual(['invalid', 'invalid', 'invalid', 'set'])
    expect(out[0].reason).toBeTruthy()
  })
  it('the same name and ID twice is not a conflict', () => {
    const out = planEmployeeIds([{ name: 'A', employeeId: 'E1' }, { name: 'A', employeeId: 'E1' }], [U('a', 'A')]).rows
    expect(out.map((r) => r.outcome)).toEqual(['set', 'set'])
  })
  it('summary counts every outcome', () => {
    const { summary } = planEmployeeIds([{ name: 'A', employeeId: 'E1' }, { name: 'Z', employeeId: 'E5' }, { name: '', employeeId: '' }], [U('a', 'A')])
    expect(summary).toEqual({ set: 1, unchanged: 0, not_found: 1, taken: 0, conflict: 0, invalid: 1 })
  })
})
