import { describe, it, expect } from 'vitest'
import { POWER_MATERIALS, parseMaterials, sumMaterials } from '../src/lib/power-materials.js'

// Part 6 (spec docs/superpowers/specs/2026-11-28-technicians-06-power-jobs-design.md).
describe('power materials', () => {
  it('catalogue: closures, cassettes and splitters with unique keys', () => {
    const keys = POWER_MATERIALS.map((m) => m.key)
    expect(new Set(keys).size).toBe(keys.length)
    expect(keys).toEqual(expect.arrayContaining(['CLOSURE_TIFFIN', 'CLOSURE_JUMBO_4WAY', 'CASSETTE_1X8', 'SPLITTER_1X16']))
    expect(new Set(POWER_MATERIALS.map((m) => m.group))).toEqual(new Set(['Closure', 'Cassette', 'Splitter']))
  })
  it('parses a JSON string or an array; empty is fine', () => {
    expect(parseMaterials('[{"key":"SPLITTER_1X8","qty":2}]')).toEqual([{ key: 'SPLITTER_1X8', qty: 2 }])
    expect(parseMaterials([])).toEqual([])
    expect(parseMaterials(undefined)).toEqual([])
    expect(parseMaterials('')).toEqual([])
  })
  it('refuses unknown keys, bad quantities, duplicates and junk', () => {
    for (const bad of ['[{"key":"NOPE","qty":1}]', '[{"key":"SPLITTER_1X8","qty":0}]', '[{"key":"SPLITTER_1X8","qty":101}]', '[{"key":"SPLITTER_1X8","qty":1.5}]', '[{"key":"SPLITTER_1X8","qty":1},{"key":"SPLITTER_1X8","qty":2}]', '{oops', '{"key":"SPLITTER_1X8"}']) {
      expect(() => parseMaterials(bad), bad).toThrow()
    }
  })
  it('sums several lists by key', () => {
    expect(sumMaterials([[{ key: 'A', qty: 1 }], [{ key: 'A', qty: 2 }, { key: 'B', qty: 1 }], null])).toEqual({ A: 3, B: 1 })
  })
})
