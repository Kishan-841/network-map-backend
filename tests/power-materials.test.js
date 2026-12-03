import { describe, it, expect } from 'vitest'
import { POWER_MATERIALS, parseMaterials, sumMaterials } from '../src/lib/power-materials.js'

// Part 6 (spec docs/superpowers/specs/2026-11-28-technicians-06-power-jobs-design.md).
describe('power materials', () => {
  it("catalogue: the web's closure kinds, cassettes, splitters (type x ratio) and In/Out fibre cables, unique keys", () => {
    const keys = POWER_MATERIALS.map((m) => m.key)
    expect(new Set(keys).size).toBe(keys.length)
    const of = (g) => POWER_MATERIALS.filter((m) => m.group === g)
    expect(of('Closure').map((m) => m.short)).toEqual(['Jumbo', '2 way tiffin', '4 way compass', 'FDC', 'Patch panel'])
    expect(of('Cassette').map((m) => m.short)).toEqual(['1×2', '1×4', '1×8', '1×16'])
    expect(of('Splitter')).toHaveLength(3 * 5)
    expect(of('Fibre in')).toHaveLength(3 * 7)
    expect(of('Fibre out')).toHaveLength(3 * 7)
    expect(POWER_MATERIALS.find((m) => m.key === 'SPLITTER_S2_1X8')).toMatchObject({ label: 'Splitter S2 1:8', parts: { type: 'S2', ratio: '1:8' } })
    expect(POWER_MATERIALS.find((m) => m.key === 'CABLE_IN_MAIN_SF_24')).toEqual({ key: 'CABLE_IN_MAIN_SF_24', label: 'Fibre in · Main SF · 24F', short: 'Main SF · 24F', group: 'Fibre in', parts: { fiberType: 'MAIN_SF', cores: 24 } })
  })
  it('parses a JSON string or an array; empty is fine', () => {
    expect(parseMaterials('[{"key":"SPLITTER_S1_1X8","qty":2}]')).toEqual([{ key: 'SPLITTER_S1_1X8', qty: 2 }])
    expect(parseMaterials([])).toEqual([])
    expect(parseMaterials(undefined)).toEqual([])
    expect(parseMaterials('')).toEqual([])
  })
  it('refuses unknown keys, bad quantities, duplicates and junk', () => {
    for (const bad of ['[{"key":"NOPE","qty":1}]', '[{"key":"SPLITTER_S1_1X8","qty":0}]', '[{"key":"SPLITTER_S1_1X8","qty":101}]', '[{"key":"SPLITTER_S1_1X8","qty":1.5}]', '[{"key":"SPLITTER_S1_1X8","qty":1},{"key":"SPLITTER_S1_1X8","qty":2}]', '{oops', '{"key":"SPLITTER_S1_1X8"}']) {
      expect(() => parseMaterials(bad), bad).toThrow()
    }
  })
  it('sums several lists by key', () => {
    expect(sumMaterials([[{ key: 'A', qty: 1 }], [{ key: 'A', qty: 2 }, { key: 'B', qty: 1 }], null])).toEqual({ A: 3, B: 1 })
  })
})
