import { describe, it, expect } from 'vitest'
import { nameKey, suggestNames } from '../src/lib/synnefo-name.js'

// Sales person names in Synnefo are typed by hand (spec 2026-12-09-sales-activation-dashboard §3, §6.3).
describe('nameKey', () => {
  it('lower-cases, trims and collapses spaces', () => {
    expect(nameKey('  MADHAV  jalba More ')).toBe('madhav jalba more')
  })
  it('is null for blank or missing text', () => {
    expect(nameKey('')).toBeNull()
    expect(nameKey('   ')).toBeNull()
    expect(nameKey(null)).toBeNull()
    expect(nameKey(undefined)).toBeNull()
  })
})

describe('suggestNames', () => {
  const seen = [
    { name: 'MADHAV JALBA MORE', count: 20 },
    { name: 'RAJ MORE', count: 8 },
    { name: 'Tushar chepure', count: 11 },
  ]
  it('ranks the name sharing first and last name above one sharing only a surname', () => {
    const out = suggestNames({ name: 'Madhav More', email: 'madhav.more@gazonindia.com' }, seen)
    expect(out[0].name).toBe('MADHAV JALBA MORE')
    expect(out.map((s) => s.name)).toContain('RAJ MORE')
    expect(out.map((s) => s.name)).not.toContain('Tushar chepure')
  })
  it('uses the email when the user name is short', () => {
    const out = suggestNames({ name: 'Tushar', email: 'tushar.chepure@gazonindia.com' }, seen)
    expect(out[0].name).toBe('Tushar chepure')
  })
  it('returns nothing when no token is shared', () => {
    expect(suggestNames({ name: 'Priya Shah', email: 'priya@gazonindia.com' }, seen)).toEqual([])
  })
  it('returns at most 5', () => {
    const many = Array.from({ length: 9 }, (_, i) => ({ name: `RAVI X${i}`, count: i }))
    expect(suggestNames({ name: 'Ravi', email: 'r@x.com' }, many)).toHaveLength(5)
  })
})
