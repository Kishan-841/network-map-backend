import { describe, it, expect } from 'vitest'
import { sameZone, toImportFields, resolveBuildings } from '../src/lib/synnefo/map-rows.js'

describe('sameZone', () => {
  it('folds case and spacing', () => {
    expect(sameZone('MORYA INTERNET', 'morya  internet')).toBe(true)
  })
  it('does not accept a prefix', () => {
    expect(sameZone('MORYA INTERNET', 'MORYA INTERNET FTTH')).toBe(false)
  })
  it('empty is false', () => {
    expect(sameZone('', '')).toBe(false)
    expect(sameZone('A', '')).toBe(false)
  })
})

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

describe('resolveBuildings', () => {
  const bld = (id, name, zone) => ({ id, buildingName: name, zone: zone ? { name: zone } : null })
  const r = (row, username, buildingName, name = 'N' + row) => ({ row, username, buildingName, name })
  it('known username keeps stored building and is flagged when the name points elsewhere', () => {
    const out = resolveBuildings({
      rows: [r(1, 'u1', 'Sky')],
      storedByUsername: new Map([['u1', { buildingId: 'old', building: { buildingName: 'Old' } }]]),
      lookup: { Sky: { matches: [bld('new', 'Sky')] } },
      zoneName: 'Z',
    })
    expect(out.ready).toEqual([{ ...r(1, 'u1', 'Sky'), buildingId: 'old' }])
    expect(out.moveFlags).toEqual([{ row: 1, name: 'N1', note: 'Synnefo says building Sky' }])
  })
  it('known username with the same building is not flagged', () => {
    const out = resolveBuildings({
      rows: [r(1, 'u1', 'Sky')],
      storedByUsername: new Map([['u1', { buildingId: 'a', building: { buildingName: 'Sky' } }]]),
      lookup: { Sky: { matches: [bld('a', 'Sky')] } },
      zoneName: 'Z',
    })
    expect(out.moveFlags).toEqual([])
  })
  it('new username with 2 matches resolves by zone', () => {
    const out = resolveBuildings({
      rows: [r(1, 'u2', 'Sky')],
      storedByUsername: new Map(),
      lookup: { Sky: { matches: [bld('a', 'Sky', 'Other'), bld('b', 'Sky', 'Z')] } },
      zoneName: 'Z',
    })
    expect(out.ready[0].buildingId).toBe('b')
    expect(out.unresolved).toEqual([])
  })
  it('groups unresolved by name with a row count', () => {
    const two = { matches: [bld('a', 'Dup', 'X'), bld('b', 'Dup', 'Y')] }
    const out = resolveBuildings({
      rows: [r(1, 'a', 'Dup'), r(2, 'b', 'Dup'), r(3, 'c', 'Ghost')],
      storedByUsername: new Map(),
      lookup: { Dup: two },
      zoneName: 'Z',
    })
    expect(out.ready).toEqual([])
    expect(out.unresolved).toEqual([
      { name: 'Dup', rows: 2, reason: 'Building name matches 2 buildings' },
      { name: 'Ghost', rows: 1, reason: 'Building not found' },
    ])
  })
})
