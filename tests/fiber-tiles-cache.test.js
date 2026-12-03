import { describe, it, expect } from 'vitest'
import { TileCache } from '../src/modules/fiber-tiles/tile-cache.js'

// Rendered-tile cache: bounded by count AND bytes (security review 26 Nov: a client-chosen
// URL value must not be able to fill memory).
const buf = (n) => Buffer.alloc(n)

describe('TileCache', () => {
  it('evicts the least recently used past the byte cap', () => {
    const c = new TileCache({ maxEntries: 100, maxBytes: 250 })
    c.set('a', buf(100))
    c.set('b', buf(100))
    c.get('a') // a is now the most recent
    c.set('c', buf(100)) // 300 > 250 → drop b
    expect(c.get('b')).toBe(undefined)
    expect(c.get('a')).toBeDefined()
    expect(c.get('c')).toBeDefined()
    expect(c.bytes).toBe(200)
  })
  it('evicts past the entry cap', () => {
    const c = new TileCache({ maxEntries: 2, maxBytes: 1e9 })
    c.set('a', buf(1))
    c.set('b', buf(1))
    c.set('c', buf(1))
    expect(c.size).toBe(2)
    expect(c.get('a')).toBe(undefined)
  })
  it('replacing a key keeps the byte count right', () => {
    const c = new TileCache({ maxEntries: 10, maxBytes: 1000 })
    c.set('a', buf(100))
    c.set('a', buf(40))
    expect(c.bytes).toBe(40)
  })
})
