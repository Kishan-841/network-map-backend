import { describe, it, expect } from 'vitest'
import { cachedFor } from '../src/lib/ttl-cache.js'

// The scoped-buildings list is read on every complaints/customers request (and the badge, every
// minute per user); it is shared for a few seconds instead (audit, 1 Dec 2026).
describe('cachedFor', () => {
  it('answers from memory within the time, asks again after it; one call in flight is shared', async () => {
    let t = 0
    let calls = 0
    const get = cachedFor(async () => ++calls, 30_000, () => t)
    expect(await Promise.all([get(), get()])).toEqual([1, 1])
    t = 29_000
    expect(await get()).toBe(1)
    t = 31_000
    expect(await get()).toBe(2)
    expect(calls).toBe(2)
  })
  it('0 ms = no cache; a failure is not kept', async () => {
    let calls = 0
    const off = cachedFor(async () => ++calls, 0)
    await off()
    await off()
    expect(calls).toBe(2)
    let n = 0
    const flaky = cachedFor(async () => {
      n += 1
      if (n === 1) throw new Error('db down')
      return 'ok'
    }, 30_000)
    await expect(flaky()).rejects.toThrow('db down')
    expect(await flaky()).toBe('ok')
  })
  it('with a stamp: any change to the stamp (a building edited, added, deleted) reloads at once', async () => {
    let stamp = 'v1'
    let calls = 0
    const get = cachedFor(async () => ++calls, 30_000, () => 0, async () => stamp)
    expect(await get()).toBe(1)
    expect(await get()).toBe(1)
    stamp = 'v2' // security review, 1 Dec 2026: a zone change must not leave old scope for 30 s
    expect(await get()).toBe(2)
  })

  // Final review #6: a customer put under a building that had none must show at once, not after 30 s.
  it('invalidate() drops the kept answer so the next call asks again', async () => {
    let calls = 0
    const get = cachedFor(async () => ++calls, 30_000, () => 0)
    expect(await get()).toBe(1)
    expect(await get()).toBe(1)
    get.invalidate()
    expect(await get()).toBe(2)
  })
})
