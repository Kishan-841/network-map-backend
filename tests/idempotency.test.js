import { describe, it, expect } from 'vitest'
import express from 'express'
import request from 'supertest'
import { idempotency } from '../src/middleware/idempotency.js'

// A photo upload that times out on the phone may still have been saved; the retry carries the
// same Idempotency-Key and must get the first answer, not a second record (audit, 1 Dec 2026).
function appWith() {
  let n = 0
  const app = express()
  app.use(idempotency())
  app.post('/things', async (req, res) => {
    await new Promise((r) => setTimeout(r, 30))
    n += 1
    res.status(201).json({ success: true, data: { id: n } })
  })
  app.post('/fail', (req, res) => {
    n += 1
    res.status(400).json({ success: false })
  })
  return { app, count: () => n }
}
const send = (app, path, key, auth = 'Bearer a') => {
  const r = request(app).post(path)
  if (auth) r.set('Authorization', auth)
  return key ? r.set('Idempotency-Key', key) : r
}

describe('idempotency middleware', () => {
  it('replays the first answer for the same key and person', async () => {
    const { app, count } = appWith()
    const a = await send(app, '/things', 'k1')
    const b = await send(app, '/things', 'k1')
    expect(b.status).toBe(201)
    expect(b.body).toEqual(a.body)
    expect(count()).toBe(1)
  })
  it('a retry that arrives while the first is still running waits for it', async () => {
    const { app, count } = appWith()
    const [a, b] = await Promise.all([send(app, '/things', 'k2'), send(app, '/things', 'k2')])
    expect(b.body).toEqual(a.body)
    expect(count()).toBe(1)
  })
  it('no key, another person, or a failed first try: runs again', async () => {
    const { app, count } = appWith()
    await send(app, '/things')
    await send(app, '/things')
    await send(app, '/things', 'k3', 'Bearer a')
    await send(app, '/things', 'k3', 'Bearer b')
    await send(app, '/fail', 'k4')
    await send(app, '/fail', 'k4')
    expect(count()).toBe(6)
  })
  it('never for a request without a sign-in (login, OTP): anonymous callers would share one bucket', async () => {
    const { app, count } = appWith()
    await send(app, '/things', 'k5', null)
    await send(app, '/things', 'k5', null)
    expect(count()).toBe(2)
  })
})
