import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import request from 'supertest'
import jwt from 'jsonwebtoken'
import { createApp } from '../src/app.js'
import { env } from '../src/config/env.js'
import { prisma } from '../src/lib/prisma.js'

// The customer page's complaints: a light read, not the whole complaints list pipeline (scope over
// every building, counts, facets) — audit, 1 Dec 2026.
const app = createApp()
// Letters only: other files search customers for digit fragments ('12') and must not find ours.
const S = `custcmp-${String(Date.now()).replace(/\d/g, (d) => 'abcdefghij'[d])}`
const P = `COMP7${String(Date.now()).slice(-9)}`
const NO = (n) => `${P}${n}`
const as = (id) => ({ Authorization: `Bearer ${jwt.sign({ sub: id }, env.jwtSecret, { audience: 'staff', expiresIn: '1h' })}` })
const IDS = { mine: `${S}-sva`, other: `${S}-svb` }
let zA, zB, b1, cust

beforeAll(async () => {
  zA = await prisma.zone.create({ data: { name: `${S}-a`, city: 'Test' } })
  zB = await prisma.zone.create({ data: { name: `${S}-b`, city: 'Test' } })
  const user = (id, zoneId) => prisma.user.create({ data: { id, name: id, email: `${id}@t.local`, passwordHash: 'x', role: 'SURVEYOR', assignedZones: { connect: { id: zoneId } } } })
  await user(IDS.mine, zA.id)
  await user(IDS.other, zB.id)
  b1 = await prisma.building.create({ data: { buildingName: `${S} Alpha`, formattedAddress: 'x', latitude: 18.5, longitude: 73.8, zoneId: zA.id, createdById: IDS.mine } })
  cust = await prisma.customer.create({ data: { buildingId: b1.id, name: `${S} Asha`, mobile: '9000000041', username: `${S}-asha` } })
  for (const [n, hoursAgo, status] of [[1, 5, 'PENDING'], [2, 1, 'CLOSED'], [3, 30, 'RESOLVED']]) {
    await prisma.complaint.create({
      data: {
        externalNo: NO(n), customerId: cust.id, username: cust.username, customerName: cust.name, description: `Issue ${n}`,
        raisedAt: new Date(Date.now() - hoursAgo * 3600_000), modifiedAt: new Date(), status, statusText: status,
      },
    })
  }
})
afterAll(async () => {
  await prisma.complaint.deleteMany({ where: { username: { startsWith: S } } })
  await prisma.customer.deleteMany({ where: { id: cust.id } })
  await prisma.building.deleteMany({ where: { id: b1.id } })
  await prisma.user.deleteMany({ where: { id: { in: Object.values(IDS) } } })
  await prisma.zone.deleteMany({ where: { id: { in: [zA.id, zB.id] } } })
})

const get = (who, q = {}) => request(app).get(`/api/v1/customers/${cust.id}/complaints`).query(q).set(as(who))

describe('GET /customers/:id/complaints', () => {
  it('newest raised first, every status, in the list-row shape, with the total', async () => {
    const r = await get(IDS.mine, { take: 2 })
    expect(r.status).toBe(200)
    expect(r.body.data.total).toBe(3)
    expect(r.body.data.rows.map((x) => x.externalNo)).toEqual([NO(2), NO(1)])
    expect(r.body.data.rows[0]).toMatchObject({ status: 'CLOSED', customer: { id: cust.id }, building: { id: b1.id } })
  })
  it('out of scope reads as not found, like the customer page', async () => {
    expect((await get(IDS.other)).status).toBe(404)
  })
})
