import { describe, it, expect } from 'vitest'
import { createPreviewStore } from '../src/modules/customer-sync/preview-store.js'

const entry = (n) => ({ zoneName: `Z${n}`, rows: [{ n }], breakdown: {}, report: {}, at: 0 })

describe('createPreviewStore', () => {
  it('take is one-shot', () => {
    const store = createPreviewStore()
    store.put('a', entry(1))
    expect(store.has('a')).toBe(true)
    expect(store.take('a')).toEqual(entry(1))
    expect(store.take('a')).toBeNull()
    expect(store.has('a')).toBe(false)
  })

  it('expires after ttl', () => {
    let t = 1000
    const store = createPreviewStore({ ttlMs: 100, now: () => t })
    store.put('a', entry(1))
    store.put('b', entry(2))
    t += 100
    expect(store.has('a')).toBe(true)
    t += 1
    expect(store.has('a')).toBe(false)
    expect(store.take('b')).toBeNull()
  })

  it('sweep drops expired entries', () => {
    let t = 0
    const store = createPreviewStore({ ttlMs: 10, now: () => t })
    store.put('a', entry(1))
    t = 5
    store.put('b', entry(2))
    t = 12
    store.sweep()
    expect(store.has('a')).toBe(false)
    expect(store.has('b')).toBe(true)
  })

  it('has and take sweep expired entries too, so they stop counting toward max', () => {
    let t = 0
    const store = createPreviewStore({ ttlMs: 10, max: 2, now: () => t })
    store.put('a', entry(1))
    t = 5
    store.put('b', entry(2))
    t = 12
    expect(store.has('b')).toBe(true)
    t = 13
    store.put('c', entry(3))
    expect(store.has('b')).toBe(true)
    expect(store.take('c')).toEqual(entry(3))
  })

  it('evicts the oldest beyond max', () => {
    const store = createPreviewStore({ max: 2 })
    store.put('a', entry(1))
    store.put('b', entry(2))
    store.put('c', entry(3))
    expect(store.has('a')).toBe(false)
    expect(store.has('b')).toBe(true)
    expect(store.has('c')).toBe(true)
  })
})
