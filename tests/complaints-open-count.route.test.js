import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import request from 'supertest'
import jwt from 'jsonwebtoken'
import { createApp } from '../src/app.js'
import { env } from '../src/config/env.js'
import { prisma } from '../src/lib/prisma.js'

// The tab badge asks GET /complaints/open-count every minute — one count, not the whole list
// pipeline with facets and seven queries (audit, 1 Dec 2026).
const app = createApp()
const S = `cmpcnt-${Date.now()}`
const NO = (n) => `COMP8${String(Date.now()).slice(-9)}${n}`
const auth = (id, role) => ({ Authorization: `Bearer ${jwt.sign({ sub: id, role }, env.jwtSecret, { audience: 'staff', expiresIn: '1h' })}` })
const IDS = { admin: `${S}-admin`, svA: `${S}-sva`, agent: `${S}-agent` }
let z1, z2, b1, b2

beforeAll(async () => {
  z1 = await prisma.zone.create({ data: { name: `${S}-z1`, city: 'Test' } })
  z2 = await prisma.zone.create({ data: { name: `${S}-z2`, city: 'Test' } })
  const user = (id, role, zoneId) =>
    prisma.user.create({ data: { id, name: id, email: `${id}@t.local`, passwordHash: 'x', role, ...(zoneId && { assignedZones: { connect: { id: zoneId } } }) } })
  await user(IDS.admin, 'ADMIN')
  await user(IDS.svA, 'SURVEYOR', z1.id)
  await user(IDS.agent, 'ACQUISITION_AGENT')
  const building = (name, zoneId) =>
    prisma.building.create({ data: { buildingName: `${S} ${name}`, formattedAddress: 'x', latitude: 18.5, longitude: 73.8, zoneId, createdById: IDS.admin } })
  b1 = await building('Alpha', z1.id)
  b2 = await building('Beta', z2.id)
  const c1 = await prisma.customer.create({ data: { buildingId: b1.id, name: `${S} A`, mobile: '9000000031', username: `${S}-a` } })
  const c2 = await prisma.customer.create({ data: { buildingId: b2.id, name: `${S} B`, mobile: '9000000032', username: `${S}-b` } })
  const complaint = (n, customer, status) =>
    prisma.complaint.create({
      data: { externalNo: NO(n), customerId: customer.id, username: customer.username, customerName: customer.name, description: 'x', raisedAt: new Date(), modifiedAt: new Date(), status, statusText: status },
    })
  await complaint(1, c1, 'PENDING')
  await complaint(2, c1, 'WAITING_CUSTOMER')
  await complaint(3, c1, 'CLOSED')
  await complaint(4, c2, 'PENDING')
})
afterAll(async () => {
  await prisma.complaint.deleteMany({ where: { username: { startsWith: S } } })
  await prisma.customer.deleteMany({ where: { buildingId: { in: [b1.id, b2.id] } } })
  await prisma.building.deleteMany({ where: { id: { in: [b1.id, b2.id] } } })
  await prisma.user.deleteMany({ where: { id: { in: Object.values(IDS) } } })
  await prisma.zone.deleteMany({ where: { id: { in: [z1.id, z2.id] } } })
})

const count = (who) => request(app).get('/api/v1/complaints/open-count').set(who)

describe('GET /complaints/open-count', () => {
  it('counts the open complaints (pending + waiting) in the caller’s scope only', async () => {
    const r = await count(auth(IDS.svA, 'SURVEYOR'))
    expect(r.status).toBe(200)
    expect(r.body.data).toEqual({ open: 2 })
  })
  it('a role with no scope gets 0, not an error', async () => {
    expect((await count(auth(IDS.agent, 'ACQUISITION_AGENT'))).body.data).toEqual({ open: 0 })
  })
  it('needs a session', async () => {
    expect((await request(app).get('/api/v1/complaints/open-count')).status).toBe(401)
  })
})
