import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import request from 'supertest'
import jwt from 'jsonwebtoken'
import { createApp } from '../src/app.js'
import { env } from '../src/config/env.js'
import { prisma } from '../src/lib/prisma.js'

// GET /fibers?view=list — the app's Network list: the row fields and closure / splitter counts,
// no route points (it downloaded every point of every fibre to show names) — audit, 1 Dec 2026.
const app = createApp()
const STAMP = Date.now()
const ADMIN = `flv-admin-${STAMP}`
const auth = ['Authorization', `Bearer ${jwt.sign({ sub: ADMIN }, env.jwtSecret, { audience: 'staff', expiresIn: '1h' })}`]
let zone, fiberId

beforeAll(async () => {
  zone = await prisma.zone.findFirst()
  await prisma.user.create({ data: { id: ADMIN, name: 'FLV admin', email: `${ADMIN}@vitest.local`, passwordHash: 'x', role: 'ADMIN' } })
  const types = ['WAYPOINT', 'CLOSURE', 'WAYPOINT', 'CLOSURE', 'SPLITTER', 'WAYPOINT']
  const f = await prisma.fiber.create({
    data: {
      name: `FLV-${STAMP}`,
      zoneId: zone.id,
      coreCount: 12,
      createdById: ADMIN,
      points: { create: types.map((type, sequence) => ({ sequence, type, latitude: 18.5 + sequence / 1000, longitude: 73.8 })) },
    },
  })
  fiberId = f.id
})
afterAll(async () => {
  await prisma.fiberPoint.deleteMany({ where: { fiberId } })
  await prisma.fiber.deleteMany({ where: { id: fiberId } })
  await prisma.systemLog.deleteMany({ where: { userId: ADMIN } })
  await prisma.user.deleteMany({ where: { id: ADMIN } })
})

describe('GET /fibers?view=list', () => {
  it('row fields and counts, no points', async () => {
    const r = await request(app).get('/api/v1/fibers').query({ view: 'list' }).set(...auth)
    expect(r.status).toBe(200)
    const row = r.body.data.find((f) => f.id === fiberId)
    expect(row).toEqual({
      id: fiberId, name: `FLV-${STAMP}`, coreCount: 12, status: row.status, createdById: ADMIN,
      zone: { id: zone.id, name: zone.name }, closureCount: 2, splitterCount: 1,
    })
    expect(row).not.toHaveProperty('points')
  })
  it('without view=list the full shape is unchanged (the web map)', async () => {
    const r = await request(app).get('/api/v1/fibers').set(...auth)
    expect(r.body.data.find((f) => f.id === fiberId)).toHaveProperty('points')
  })
})
