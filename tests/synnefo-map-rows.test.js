import { describe, it, expect } from 'vitest'
import { toImportFields } from '../src/lib/synnefo/map-rows.js'

describe('toImportFields', () => {
  const grid = {
    'Sr.no': '26',
    Username: 'u1',
    Name: 'Asha',
    'Mobile No': '919800000000',
    Email: '',
    'Installation Address': 'Flat 1',
    Site: 'S',
    'Operator Name': 'Op',
    'Activation Date': '05-05-2025',
    'Expiry Date': '-',
    'Plan Name': 'P100',
    'Zone Name': 'Z',
    'Building Name': 'Sky Tower',
    Status: 'Active',
    'Customer Ageing (Days)': '12',
    Password: 'secret',
  }
  it('maps the grid', () => {
    const f = toImportFields(grid, 0)
    expect(f.row).toBe(26)
    expect(f.username).toBe('u1')
    expect(f.mobile).toBe('919800000000')
    expect(f.email).toBe(null)
    expect(f.networkZone).toBe('Z')
    expect(f.planActivatedAt.toISOString()).toBe('2025-05-04T18:30:00.000Z')
    expect(f.planExpiresAt).toBe(null)
    expect(f.ageingDays).toBe(12)
    expect(f.buildingName).toBe('Sky Tower')
    expect(JSON.stringify(f)).not.toContain('secret')
  })
  it('falls back to index + 1 and null ageing', () => {
    const f = toImportFields({ ...grid, 'Sr.no': 'x', 'Customer Ageing (Days)': '-' }, 4)
    expect(f.row).toBe(5)
    expect(f.ageingDays).toBe(null)
  })
  it('blank name and mobile are empty strings', () => {
    const f = toImportFields({ ...grid, Name: '', 'Mobile No': '' }, 0)
    expect(f.name).toBe('')
    expect(f.mobile).toBe('')
  })
})

