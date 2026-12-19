import { describe, it, expect } from 'vitest'
import { createSynnefoClient } from '../src/lib/synnefo/client.js'

// fetchStatusPage (renewal calls, 19 Dec 2026): only a numeric status code and an expiry prefix reach the URL.
describe('Synnefo client: fetchStatusPage', () => {
  const client = () => {
    const calls = []
    const c = createSynnefoClient({ baseUrl: 'https://syn.test', username: 'u', password: 'p', fetchImpl: async (url) => { calls.push(url); throw new Error('no network') } })
    return { c, calls }
  }
  it('refuses a non-numeric status, a bad expiry filter or page before any request', async () => {
    const { c, calls } = client()
    await expect(c.fetchStatusPage({ page: 1, status: 'Active' })).rejects.toBeInstanceOf(TypeError)
    await expect(c.fetchStatusPage({ page: 1, status: '0', planExpiry: "2026'--" })).rejects.toBeInstanceOf(TypeError)
    await expect(c.fetchStatusPage({ page: 0, status: '0' })).rejects.toBeInstanceOf(TypeError)
    expect(calls).toEqual([])
  })
  it('is exposed on the client', () => {
    expect(typeof client().c.fetchStatusPage).toBe('function')
  })
})
