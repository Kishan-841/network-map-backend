import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import request from 'supertest'
import jwt from 'jsonwebtoken'
import { createApp } from '../src/app.js'
import { env } from '../src/config/env.js'
import { prisma } from '../src/lib/prisma.js'

// The staff app renews its sign-in while it still works, so a technician is never signed out
// mid-week (and their unsent route points are never lost) — audit, 1 Dec 2026.
const app = createApp()
const ID = `renew-${Date.now()}`
const token = (opts = {}) => jwt.sign({ sub: ID, role: 'TECHNICIAN' }, env.jwtSecret, { audience: 'staff', expiresIn: '1h', ...opts })

beforeAll(async () => {
  await prisma.user.create({ data: { id: ID, name: ID, email: `${ID}@t.local`, passwordHash: 'x', role: 'TECHNICIAN' } })
})
afterAll(async () => {
  await prisma.systemLog.deleteMany({ where: { userId: ID } })
  await prisma.user.deleteMany({ where: { id: ID } })
  await prisma.$disconnect()
})

describe('POST /auth/renew', () => {
  it('gives a fresh staff token for the same person', async () => {
    const r = await request(app).post('/api/v1/auth/renew').set('Authorization', `Bearer ${token()}`)
    expect(r.status).toBe(200)
    const p = jwt.verify(r.body.data.token, env.jwtSecret, { audience: 'staff' })
    expect(p.sub).toBe(ID)
    expect(p.exp * 1000).toBeGreaterThan(Date.now() + 2 * 86400_000)
  })
  it('refuses an expired token and a deactivated person', async () => {
    const old = token({ expiresIn: -10 })
    expect((await request(app).post('/api/v1/auth/renew').set('Authorization', `Bearer ${old}`)).status).toBe(401)
    await prisma.user.update({ where: { id: ID }, data: { isActive: false } })
    expect((await request(app).post('/api/v1/auth/renew').set('Authorization', `Bearer ${token()}`)).status).toBe(401)
    await prisma.user.update({ where: { id: ID }, data: { isActive: true } })
  })
})
