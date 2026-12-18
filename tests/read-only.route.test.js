import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import request from 'supertest'
import jwt from 'jsonwebtoken'
import { createApp } from '../src/app.js'
import { env } from '../src/config/env.js'
import { prisma } from '../src/lib/prisma.js'

// An ADMIN can create a READ_ONLY (view-only) login (spec 2026-12-18-read-only-role).
const app = createApp()
const S = `ro${Date.now()}`
const ADMIN = `${S}-admin`
const as = (id) => ['Authorization', `Bearer ${jwt.sign({ sub: id }, env.jwtSecret, { audience: 'staff', expiresIn: '1h' })}`]
let createdId
const VIEWER = `${S}-ro`

beforeAll(async () => {
  await prisma.user.create({ data: { id: VIEWER, name: VIEWER, email: `${VIEWER}@t.local`, passwordHash: 'x', role: 'READ_ONLY' } })
  await prisma.user.create({ data: { id: ADMIN, name: ADMIN, email: `${ADMIN}@t.local`, passwordHash: 'x', role: 'ADMIN' } })
  // Own buildings, so the total below can't race other test files adding buildings in parallel.
  for (const n of [1, 2]) {
    await prisma.building.create({
      data: { id: `${S}-b${n}`, buildingName: `${S}-B${n}`, formattedAddress: `${n} RO rd`, latitude: 18.5, longitude: 73.8, createdById: ADMIN, source: 'COVERAGE' },
    })
  }
})
afterAll(async () => {
  await prisma.building.deleteMany({ where: { id: { in: [`${S}-b1`, `${S}-b2`] } } })
  await prisma.user.deleteMany({ where: { id: { in: [ADMIN, VIEWER, createdId].filter(Boolean) } } })
  await prisma.$disconnect()
})

describe('READ_ONLY role', () => {
  it('an admin can create a READ_ONLY user with no zones and no manager', async () => {
    const res = await request(app).post('/api/v1/users').set(...as(ADMIN))
      .send({ name: `${S} viewer`, email: `${S}-viewer@t.local`, password: 'Passw0rd!x', role: 'READ_ONLY' })
    expect(res.status).toBe(201)
    createdId = res.body.data.id
    const row = await prisma.user.findUnique({ where: { id: createdId }, include: { assignedZones: true } })
    expect(row.role).toBe('READ_ONLY')
    expect(row.assignedZones).toHaveLength(0)
    expect(row.managerId).toBeNull()
  })
})

describe('READ_ONLY gate', () => {
  const ro = () => as(VIEWER)
  it('/auth/me keeps role READ_ONLY', async () => {
    const res = await request(app).get('/api/v1/auth/me').set(...ro())
    expect(res.status).toBe(200)
    expect(res.body.data.role).toBe('READ_ONLY')
  })
  it('buildings total equals the admin\'s for the same query', async () => {
    const a = await request(app).get(`/api/v1/buildings?limit=1&search=${S}`).set(...as(ADMIN))
    const r = await request(app).get(`/api/v1/buildings?limit=1&search=${S}`).set(...ro())
    expect(r.status).toBe(200)
    const total = (b) => b.body.data?.pagination?.total ?? b.body.meta?.pagination?.total
    expect(total(a)).toBe(2)
    expect(total(r)).toBe(2)
  })
  it('network alerts list ok, flaps blocked', async () => {
    expect((await request(app).get('/api/v1/network-alerts').set(...ro())).status).toBe(200)
    expect((await request(app).get('/api/v1/network-alerts/flaps').set(...ro())).status).toBe(403)
  })
  it('a write answers 403 view-only', async () => {
    const res = await request(app).post('/api/v1/fibre-cuts').set(...ro()).send({})
    expect(res.status).toBe(403)
    expect(res.body.error.message).toBe('This login is view-only')
  })
  it('exports and reports are blocked', async () => {
    expect((await request(app).get('/api/v1/buildings/export').set(...ro())).status).toBe(403)
    expect((await request(app).get('/api/v1/power-jobs/report?month=2026-12').set(...ro())).status).toBe(403)
  })
  it('case and encoded variants of a blocked path stay blocked', async () => {
    const up = await request(app).get('/api/v1/buildings/EXPORT').set(...ro())
    expect(up.status).toBe(403)
    expect(up.body.error.message).toBe('This login is view-only')
    const enc = await request(app).get('/api/v1/buildings/%65xport').set(...ro())
    expect(String(enc.headers['content-type'])).not.toMatch(/spreadsheet|excel|octet/i)
  })
  it('other areas are blocked', async () => {
    for (const p of ['users', 'customers', 'attendance/team'])
      expect((await request(app).get(`/api/v1/${p}`).set(...ro())).status).toBe(403)
  })
  it('a path in the query string does not matter', async () => {
    expect((await request(app).get('/api/v1/buildings?x=/users').set(...ro())).status).toBe(200)
  })
})
