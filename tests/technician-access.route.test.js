import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import request from 'supertest'
import jwt from 'jsonwebtoken'
import { createApp } from '../src/app.js'
import { env } from '../src/config/env.js'
import { prisma } from '../src/lib/prisma.js'
import { mayManageFiber } from '../src/middleware/auth.js'

// What technicians and area heads may read and write (spec 2026-11-27-technicians-01-roles).
const app = createApp()
const S = `tacc-${Date.now()}`
const IDS = { head: `${S}-head`, tech: `${S}-tech`, admin: `${S}-admin` }
const auth = (id) => ['Authorization', `Bearer ${jwt.sign({ sub: id }, env.jwtSecret, { audience: 'staff', expiresIn: '1h' })}`]
const HEAD = auth(IDS.head)
const TECH = auth(IDS.tech)
let z1, z2, b1, b2, c1, c2

beforeAll(async () => {
  z1 = await prisma.zone.create({ data: { name: `${S}-z1`, city: 'Test' } })
  z2 = await prisma.zone.create({ data: { name: `${S}-z2`, city: 'Test' } })
  await prisma.user.create({ data: { id: IDS.admin, name: 'a', email: `${IDS.admin}@t.local`, passwordHash: 'x', role: 'ADMIN' } })
  await prisma.user.create({
    data: { id: IDS.head, name: 'h', email: `${IDS.head}@t.local`, passwordHash: 'x', role: 'AREA_HEAD', assignedZones: { connect: { id: z1.id } } },
  })
  await prisma.user.create({
    data: { id: IDS.tech, name: 't', email: `${IDS.tech}@t.local`, passwordHash: 'x', role: 'TECHNICIAN', managerId: IDS.head, assignedZones: { connect: { id: z1.id } } },
  })
  const building = (name, zoneId) =>
    prisma.building.create({ data: { buildingName: `${S} ${name}`, formattedAddress: 'x', latitude: 18.5, longitude: 73.8, zoneId, createdById: IDS.admin } })
  b1 = await building('Inside', z1.id)
  b2 = await building('Outside', z2.id)
  c1 = await prisma.customer.create({ data: { buildingId: b1.id, name: `${S} In`, mobile: '9000000031', username: `${S}-in` } })
  c2 = await prisma.customer.create({ data: { buildingId: b2.id, name: `${S} Out`, mobile: '9000000032', username: `${S}-out` } })
  const complaint = (n, customer) =>
    prisma.complaint.create({
      data: {
        externalNo: `COMP8${String(Date.now()).slice(-9)}${n}`, customerId: customer.id, username: customer.username, customerName: customer.name,
        description: `Issue ${n}`, type: 'Internet Not Working', raisedAt: new Date(), modifiedAt: new Date(), status: 'PENDING', statusText: 'Pending',
      },
    })
  await complaint(1, c1)
  await complaint(2, c2)
})

afterAll(async () => {
  await prisma.complaint.deleteMany({ where: { username: { startsWith: S } } })
  await prisma.customer.deleteMany({ where: { buildingId: { in: [b1.id, b2.id] } } })
  await prisma.building.deleteMany({ where: { id: { in: [b1.id, b2.id] } } })
  await prisma.systemLog.deleteMany({ where: { userId: { in: Object.values(IDS) } } })
  await prisma.user.deleteMany({ where: { id: IDS.tech } })
  await prisma.user.deleteMany({ where: { id: { in: [IDS.head, IDS.admin] } } })
  await prisma.zone.deleteMany({ where: { id: { in: [z1.id, z2.id] } } })
  await prisma.$disconnect()
})

const body = (res) => JSON.stringify(res.body)

describe.each([
  ['technician', TECH],
  ['area head', HEAD],
])('a %s reads their zones only', (_, who) => {
  it('complaints', async () => {
    const res = await request(app).get('/api/v1/complaints').query({ status: 'all' }).set(...who)
    expect(res.status).toBe(200)
    expect(body(res)).toContain(`${S}-in`)
    expect(body(res)).not.toContain(`${S}-out`)
  })
  it('customers', async () => {
    const res = await request(app).get('/api/v1/customers/list').query({ search: S }).set(...who)
    expect(res.status).toBe(200)
    expect(body(res)).toContain(`${S} In`)
    expect(body(res)).not.toContain(`${S} Out`)
    expect((await request(app).get(`/api/v1/customers/${c2.id}`).set(...who)).status).toBe(404)
  })
  it('buildings', async () => {
    expect((await request(app).get(`/api/v1/buildings/${b1.id}`).set(...who)).status).toBe(200)
    expect((await request(app).get(`/api/v1/buildings/${b2.id}`).set(...who)).status).toBe(404)
  })
  it('the fibre network lists and tile session', async () => {
    for (const path of ['/fibers?search=x', '/closures', '/splitters', '/pops', '/fiber-tiles/session']) {
      expect((await request(app).get(`/api/v1${path}`).set(...who)).status, path).toBe(200)
    }
  })
})

describe('the operator list (fibre form, part 5)', () => {
  it('an area head may read it; a technician may not', async () => {
    expect((await request(app).get('/api/v1/operators').set(...HEAD)).status).toBe(200)
    expect((await request(app).get('/api/v1/operators').set(...TECH)).status).toBe(403)
  })
})

describe('writing the fibre network', () => {
  it('an area head may, without the per-user tick; a technician may not', () => {
    expect(mayManageFiber({ role: 'AREA_HEAD', canManageFiber: false })).toBe(true)
    expect(mayManageFiber({ role: 'TECHNICIAN', canManageFiber: true })).toBe(false)
  })
  it('POST /closures: area head gets past the permission check, technician is refused', async () => {
    expect((await request(app).post('/api/v1/closures').set(...HEAD).send({})).status).not.toBe(403)
    expect((await request(app).post('/api/v1/closures').set(...TECH).send({})).status).toBe(403)
  })
})
