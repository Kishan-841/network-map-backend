import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import request from 'supertest'
import jwt from 'jsonwebtoken'
import { createApp } from '../src/app.js'
import { env } from '../src/config/env.js'
import { prisma } from '../src/lib/prisma.js'

// Daily activities (spec 2026-12-11-sales-daily-activities §Backend 1–2): visit ANY approved building, searched by name.
const app = createApp()
const S = `vab${Date.now()}`
const SE = `${S}-se`
const OK = `${S}-ok`
const HIDDEN = `${S}-hidden`
const auth = (id) => ({ Authorization: `Bearer ${jwt.sign({ sub: id }, env.jwtSecret, { audience: 'staff', expiresIn: '1h' })}` })
const checkIn = (buildingId) =>
  request(app).post('/api/v1/sales/visits').set(auth(SE)).send({ buildingId, checkInLat: 18.5, checkInLng: 73.8, selfieUrl: 'https://r2/x.jpg' })

beforeAll(async () => {
  await prisma.user.create({ data: { id: SE, name: SE, email: `${SE}@vab.local`, passwordHash: 'x', role: 'SALES_EXECUTIVE' } })
  const b = { latitude: 18.5, longitude: 73.8, createdById: 'test-admin' }
  await prisma.building.create({ data: { id: OK, buildingName: `${S.toUpperCase()} HEIGHTS`, formattedAddress: `${S} road`, source: 'COVERAGE', ...b } })
  await prisma.building.create({ data: { id: HIDDEN, buildingName: `${S.toUpperCase()} SOCIETY`, formattedAddress: `${S} lane`, source: 'PERMISSION', ...b } })
})
afterAll(async () => {
  await prisma.customerInquiry.deleteMany({ where: { buildingId: { in: [OK, HIDDEN] } } })
  await prisma.building.deleteMany({ where: { id: { in: [OK, HIDDEN] } } })
  await prisma.user.deleteMany({ where: { id: SE } })
})

describe('visit any building', () => {
  it('searches approved buildings by name, no holder data', async () => {
    const res = await request(app).get('/api/v1/sales/visit-search').query({ q: S }).set(auth(SE))
    expect(res.status).toBe(200)
    expect(res.body.data.map((x) => x.id)).toEqual([OK])
    expect(Object.keys(res.body.data[0]).sort()).toEqual(['buildingName', 'formattedAddress', 'id', 'zoneName'])
  })
  it('a one-letter search is refused', async () => {
    expect((await request(app).get('/api/v1/sales/visit-search').query({ q: 'a' }).set(auth(SE))).status).toBe(400)
  })
  it('checks in at an approved building nobody assigned to them', async () => {
    expect((await checkIn(OK)).status).toBe(201)
  })
  it('still one open visit at a time', async () => {
    expect((await checkIn(OK)).status).toBe(409)
  })
  it('an unapproved society stays out of reach', async () => {
    await prisma.buildingVisit.deleteMany({ where: { userId: SE } })
    expect((await checkIn(HIDDEN)).status).toBe(404)
  })
})

// Review (11 Dec 2026): a lead raised during the visit must work at a building nobody assigned to them.
describe('a lead during a visit anywhere', () => {
  const lead = (extra) =>
    request(app).post('/api/v1/sales/inquiries').set(auth(SE)).send({ buildingId: OK, customerName: 'Vab Asha', phone: '9800000001', ...extra })
  it('works when linked to their own open visit at that building', async () => {
    await prisma.buildingVisit.deleteMany({ where: { userId: SE } })
    const v = await checkIn(OK)
    expect(v.status).toBe(201)
    const res = await lead({ visitId: v.body.data.id })
    expect(res.status).toBe(201)
    expect(res.body.data.visitId).toBe(v.body.data.id)
  })
  it('without a visit, an unassigned building is still out of reach', async () => {
    expect((await lead({})).status).toBe(404)
  })
})
