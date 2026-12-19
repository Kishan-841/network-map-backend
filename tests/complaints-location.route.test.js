import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import request from 'supertest'
import jwt from 'jsonwebtoken'
import { createApp } from '../src/app.js'
import { env } from '../src/config/env.js'
import { prisma } from '../src/lib/prisma.js'
import { istDay } from '../src/lib/visit-plan.js'
import { setComplaintSourceForTests } from '../src/modules/complaints/complaints.controller.js'
import { complaintsRepository } from '../src/modules/complaints/complaints.repository.js'

// Spec 2026-12-19-complaints-today-and-location: today_or_open, /hourly, /:id/nearby-buildings, POST /:id/building.
const app = createApp()
const S = `cmploc-${Date.now()}`
const NO = (n) => `COMP8${String(Date.now()).slice(-9)}${n}`
const auth = (id, role) => ({
  Authorization: `Bearer ${jwt.sign({ sub: id, role }, env.jwtSecret, { audience: 'staff', expiresIn: '1h' })}`,
})
const IDS = { admin: `${S}-admin`, tech: `${S}-tech`, techOut: `${S}-techout`, ro: `${S}-ro` }
const ADMIN = auth(IDS.admin, 'ADMIN')
const TECH = auth(IDS.tech, 'TECHNICIAN')
const TECH_OUT = auth(IDS.techOut, 'TECHNICIAN')
const RO = auth(IDS.ro, 'READ_ONLY')

const HOUR = 3600_000
const DAY = 24 * HOUR
const now = Date.now()
const midnight = new Date(`${istDay(new Date(now))}T00:00:00+05:30`).getTime()
// "Today" rows: two hours ago, or just after midnight when the day is younger than that.
const todayAt = Math.max(midnight + 60_000, now - 2 * HOUR)
const istHour = (ms) => new Date(ms + 330 * 60_000).getUTCHours()

// A square in the Arabian Sea, so no real zone's boundary can contain the test points.
const BOX = [
  { latitude: 5.0, longitude: 60.0 },
  { latitude: 5.0, longitude: 60.1 },
  { latitude: 5.1, longitude: 60.1 },
  { latitude: 5.1, longitude: 60.0 },
]

let zA, zB, zOut, city, bLinked, bNear, bFar, bOther, cA, cB, cLinked, cNone
const k = {}

beforeAll(async () => {
  city = await prisma.city.create({ data: { name: `${S}-city` } })
  zA = await prisma.zone.create({ data: { name: `${S}-za`, city: `${S}-CITY`, boundary: BOX } })
  zB = await prisma.zone.create({ data: { name: `${S}-zb`, city: 'Nowhere' } })
  zOut = await prisma.zone.create({ data: { name: `${S}-zout`, city: 'Nowhere' } })
  const user = (id, role, zoneIds = []) =>
    prisma.user.create({
      data: { id, name: id, email: `${id}@t.local`, passwordHash: 'x', role, assignedZones: { connect: zoneIds.map((zid) => ({ id: zid })) } },
    })
  await user(IDS.admin, 'ADMIN')
  await user(IDS.tech, 'TECHNICIAN', [zA.id, zB.id])
  await user(IDS.techOut, 'TECHNICIAN', [zOut.id])
  await user(IDS.ro, 'READ_ONLY')

  const building = (name, zoneId, latitude, longitude) =>
    prisma.building.create({ data: { buildingName: `${S} ${name}`, formattedAddress: 'x', latitude, longitude, zoneId, createdById: IDS.admin } })
  bLinked = await building('Linked', zA.id, 5.05, 60.05)
  bNear = await building('Near', zA.id, 5.0503, 60.05) // ~33 m
  bOther = await building('Other zone', zOut.id, 5.0505, 60.05) // ~56 m, not the technician's
  bFar = await building('Far', zA.id, 5.052, 60.05) // ~222 m

  const customer = (name, over) =>
    prisma.customer.create({ data: { name: `${S} ${name}`, mobile: '9000000033', username: `${S}-${name}`, ...over } })
  const wing = await prisma.buildingWing.create({ data: { buildingId: bLinked.id, name: 'A', latitude: 5.05, longitude: 60.05 } })
  cA = await customer('asha', { networkZone: `${S}-ZA`, address: 'Flat 4, Lane 2' })
  cB = await customer('bala', { networkZone: `${S}-zb` })
  cNone = await customer('none', {})
  cLinked = await customer('linked', { buildingId: bLinked.id, wingId: wing.id })

  const complaint = (n, c, over = {}) =>
    prisma.complaint.create({
      data: {
        externalNo: NO(n), customerId: c.id, username: c.username, customerName: c.name, description: `Issue ${n}`,
        raisedAt: new Date(todayAt), modifiedAt: new Date(todayAt), status: 'PENDING', statusText: 'Pending', ...over,
      },
    })
  k.todayPending = await complaint(1, cA, { address: 'Complaint address 7' })
  k.todayResolved = await complaint(2, cA, { status: 'RESOLVED', statusText: 'Resolved' })
  k.oldPending = await complaint(3, cA, { raisedAt: new Date(now - 5 * DAY), modifiedAt: new Date(now - 5 * DAY) })
  k.oldWaiting = await complaint(4, cB, {
    status: 'WAITING_CUSTOMER', statusText: 'Waiting', raisedAt: new Date(now - 6 * DAY), modifiedAt: new Date(now - 6 * DAY),
  })
  k.oldResolved = await complaint(5, cA, { status: 'RESOLVED', statusText: 'Resolved', raisedAt: new Date(now - 5 * DAY), modifiedAt: new Date(now - 4 * DAY) })
  k.linked = await complaint(6, cLinked)
  k.none = await complaint(7, cNone, { raisedAt: new Date(now - 3 * DAY), modifiedAt: new Date(now - 3 * DAY), buildingText: 'Sai Heights' })
  setComplaintSourceForTests({ enabled: false })
})

afterAll(async () => {
  setComplaintSourceForTests(null)
  const zoneIds = [zA.id, zB.id, zOut.id]
  await prisma.complaint.deleteMany({ where: { username: { startsWith: S } } })
  await prisma.customer.deleteMany({ where: { username: { startsWith: S } } })
  await prisma.buildingWing.deleteMany({ where: { building: { zoneId: { in: zoneIds } } } })
  await prisma.building.deleteMany({ where: { OR: [{ zoneId: { in: zoneIds } }, { createdById: { in: Object.values(IDS) } }] } })
  await prisma.systemLog.deleteMany({ where: { userId: { in: Object.values(IDS) } } })
  await prisma.user.deleteMany({ where: { id: { in: Object.values(IDS) } } })
  await prisma.zone.deleteMany({ where: { id: { in: zoneIds } } })
  await prisma.city.deleteMany({ where: { id: city.id } })
})

const nos = (res) => res.body.data.rows.map((r) => r.externalNo)

describe('GET /complaints?status=today_or_open', () => {
  it("lists today's complaints and older open ones — not older finished ones", async () => {
    const res = await request(app).get('/api/v1/complaints').query({ status: 'today_or_open', pageSize: 100 }).set(TECH)
    expect(res.status).toBe(200)
    const got = nos(res)
    expect(got).toEqual(expect.arrayContaining([k.todayPending.externalNo, k.todayResolved.externalNo, k.oldPending.externalNo, k.oldWaiting.externalNo]))
    expect(got).toContain(k.linked.externalNo) // a customer with a building in my zone
    expect(got).not.toContain(k.oldResolved.externalNo)
    expect(got).not.toContain(k.none.externalNo) // no zone: not a technician's
  })

  it('still rides the scope — another zone sees none of them, whatever it asks for', async () => {
    const res = await request(app).get('/api/v1/complaints').query({ status: 'today_or_open', zoneId: zA.id }).set(TECH_OUT)
    expect(res.status).toBe(200)
    expect(nos(res)).toEqual([])
  })
})

describe('GET /complaints/hourly', () => {
  it('24 IST hours of complaints raised today in scope', async () => {
    const res = await request(app).get('/api/v1/complaints/hourly').set(TECH)
    expect(res.status).toBe(200)
    const { day, hours } = res.body.data
    expect(day).toBe(istDay(new Date(now)))
    expect(hours).toHaveLength(24)
    expect(hours.map((h) => h.hour)).toEqual([...Array(24).keys()])
    // today: todayPending, todayResolved, linked (bLinked is in zA) — the old ones don't count.
    expect(hours.reduce((n, h) => n + h.count, 0)).toBe(3)
    expect(hours[istHour(todayAt)].count).toBe(3)
  })

  it('another zone counts nothing', async () => {
    const res = await request(app).get('/api/v1/complaints/hourly').set(TECH_OUT)
    expect(res.status).toBe(200)
    expect(res.body.data.hours.every((h) => h.count === 0)).toBe(true)
  })

  it('needs a session', async () => {
    expect((await request(app).get('/api/v1/complaints/hourly')).status).toBe(401)
  })
})

describe('GET /complaints/:id', () => {
  it("carries the customer's building with its latitude / longitude (for Directions)", async () => {
    const res = await request(app).get(`/api/v1/complaints/${k.linked.id}`).set(TECH)
    expect(res.status).toBe(200)
    expect(res.body.data.building).toMatchObject({ id: bLinked.id, latitude: 5.05, longitude: 60.05 })
    const less = await request(app).get(`/api/v1/complaints/${k.todayPending.id}`).set(TECH)
    expect(less.body.data.building).toBeNull()
  })
})

describe('GET /complaints/:id/nearby-buildings', () => {
  const nearby = (id, q, who = TECH) => request(app).get(`/api/v1/complaints/${id}/nearby-buildings`).query(q).set(who)

  it('our buildings within 100 m, nearest first, with distance — names even outside my zones', async () => {
    const res = await nearby(k.todayPending.id, { latitude: 5.05, longitude: 60.05 })
    expect(res.status).toBe(200)
    const rows = res.body.data.buildings
    expect(rows.map((b) => b.id)).toEqual([bLinked.id, bNear.id, null]) // bOther masked; not bFar (~222 m)
    expect(rows[0]).toEqual({ id: bLinked.id, buildingName: `${S} Linked`, distanceMeters: 0, linkable: true })
    expect(rows[1].distanceMeters).toBeGreaterThan(25)
    expect(rows[1].distanceMeters).toBeLessThan(40)
    expect(rows[2]).toEqual({ id: null, buildingName: `${S} Other zone`, distanceMeters: expect.any(Number), linkable: false })
  })

  it('outside my zones and the customer\'s: 200 with only the buildings I can link (no foreign rows)', async () => {
    // zB has no boundary and the spot is outside zA's — a technician still gets an answer, never a 422.
    const mine = await prisma.building.create({ data: { buildingName: `${S} Out Mine`, formattedAddress: 'x', latitude: 6.5, longitude: 61.5, zoneId: zB.id, createdById: IDS.admin } })
    const foreign = await prisma.building.create({ data: { buildingName: `${S} Out Foreign`, formattedAddress: 'x', latitude: 6.5003, longitude: 61.5, zoneId: zOut.id, createdById: IDS.admin } })
    try {
      const res = await nearby(k.todayPending.id, { latitude: 6.5, longitude: 61.5 })
      expect(res.status).toBe(200)
      expect(res.body.data.buildings).toEqual([{ id: mine.id, buildingName: `${S} Out Mine`, distanceMeters: 0, linkable: true }])
      const asAdmin = await nearby(k.todayPending.id, { latitude: 6.5, longitude: 61.5 }, ADMIN)
      expect(asAdmin.body.data.buildings.map((b) => b.id)).toEqual([mine.id, foreign.id])
    } finally {
      await prisma.building.deleteMany({ where: { id: { in: [mine.id, foreign.id] } } })
    }
  })

  it('at most 5', async () => {
    const extra = await Promise.all(
      [1, 2, 3, 4].map((i) =>
        prisma.building.create({
          data: { buildingName: `${S} Extra ${i}`, formattedAddress: 'x', latitude: 5.0501 + i * 0.0001, longitude: 60.0501, zoneId: zA.id, createdById: IDS.admin },
        }),
      ),
    )
    try {
      const res = await nearby(k.todayPending.id, { latitude: 5.05, longitude: 60.05 })
      expect(res.body.data.buildings).toHaveLength(5)
    } finally {
      await prisma.building.deleteMany({ where: { id: { in: extra.map((b) => b.id) } } })
    }
  })

  it('validates the point', async () => {
    expect((await nearby(k.todayPending.id, { latitude: 91, longitude: 60 })).status).toBe(400)
    expect((await nearby(k.todayPending.id, { longitude: 60 })).status).toBe(400)
    expect((await nearby(k.todayPending.id, { latitude: 'x', longitude: 60 })).status).toBe(400)
  })

  it('404 for a complaint outside my scope', async () => {
    expect((await nearby(k.todayPending.id, { latitude: 5.05, longitude: 60.05 }, TECH_OUT)).status).toBe(404)
    expect((await nearby('nope', { latitude: 5.05, longitude: 60.05 })).status).toBe(404)
  })
})

describe('POST /complaints/:id/building', () => {
  const post = (id, body, who = TECH) => request(app).post(`/api/v1/complaints/${id}/building`).set(who).send(body)

  it('validates the body', async () => {
    expect((await post(k.todayPending.id, { buildingName: ' a ', latitude: 5.06, longitude: 60.06 })).status).toBe(400)
    expect((await post(k.todayPending.id, { buildingName: 'x'.repeat(121), latitude: 5.06, longitude: 60.06 })).status).toBe(400)
    expect((await post(k.todayPending.id, { buildingName: 'Sai', latitude: 91, longitude: 60.06 })).status).toBe(400)
    expect((await post(k.todayPending.id, { buildingName: 'Sai', latitude: 5.06, longitude: 181 })).status).toBe(400)
    expect((await post(k.todayPending.id, { buildingName: 'Sai', latitude: 5.06, longitude: 60.06, accuracy: -1 })).status).toBe(400)
    expect((await post(k.todayPending.id, { buildingName: 'Sai', latitude: 5.06 })).status).toBe(400)
  })

  it('404 for a complaint outside my scope (and nothing is created)', async () => {
    const res = await post(k.todayPending.id, { buildingName: 'Sneaky', latitude: 5.06, longitude: 60.06 }, TECH_OUT)
    expect(res.status).toBe(404)
    expect(await prisma.building.count({ where: { buildingName: 'Sneaky', createdById: IDS.techOut } })).toBe(0)
    expect((await post('nope', { buildingName: 'Sai', latitude: 5.06, longitude: 60.06 })).status).toBe(404)
  })

  it('READ_ONLY is refused', async () => {
    expect((await post(k.none.id, { buildingName: 'Sai', latitude: 5.06, longitude: 60.06 }, RO)).status).toBe(403)
  })

  it('409 when the customer already has a building', async () => {
    const res = await post(k.linked.id, { buildingName: 'Again', latitude: 5.05, longitude: 60.05 })
    expect(res.status).toBe(409)
  })

  it('422 when the spot is in no zone and the customer has none', async () => {
    const res = await post(k.none.id, { buildingName: 'Lost Tower', latitude: 6.5, longitude: 61.5 }, ADMIN)
    expect(res.status).toBe(422)
    expect(res.body.error.message).toMatch(/outside our zones/i)
    expect(await prisma.customer.findUnique({ where: { id: cNone.id }, select: { buildingId: true } })).toEqual({ buildingId: null })
  })

  it("creates the building in the zone whose boundary holds the spot, links the customer, logs it", async () => {
    const res = await post(k.todayPending.id, { buildingName: '  Sai Residency  ', latitude: 5.06, longitude: 60.06, accuracy: 12.5 })
    expect(res.status).toBe(201)
    const { building, customerId } = res.body.data
    expect(customerId).toBe(cA.id)
    expect(building).toEqual({ id: expect.any(String), buildingName: 'Sai Residency', latitude: 5.06, longitude: 60.06 })
    const row = await prisma.building.findUnique({ where: { id: building.id } })
    expect(row).toMatchObject({
      zoneId: zA.id, cityId: city.id, source: 'COVERAGE', createdById: IDS.tech, formattedAddress: 'Complaint address 7',
      feasibleStatus: 'SURVEY_PENDING', surveyStatus: 'PENDING', isLive: false,
    })
    expect(await prisma.customer.findUnique({ where: { id: cA.id }, select: { buildingId: true, wingId: true } })).toEqual({ buildingId: building.id, wingId: null })
    // The complaint page now has Directions.
    const page = await request(app).get(`/api/v1/complaints/${k.todayPending.id}`).set(TECH)
    expect(page.body.data.building).toMatchObject({ id: building.id, latitude: 5.06, longitude: 60.06 })
    // Audit entry (written on finish — give it a moment).
    await new Promise((r) => setTimeout(r, 200))
    const log = await prisma.systemLog.findFirst({ where: { userId: IDS.tech, buildingId: building.id } })
    expect(log).toMatchObject({ module: 'Complaint', action: 'CreateBuilding', status: 'SUCCESS', recordId: k.todayPending.id })
    expect(log.newValue).toMatchObject({ customerId: cA.id, accuracy: 12.5 })
    expect(log.description).toContain('Sai Residency')
    // A second try on the same customer is now a 409.
    expect((await post(k.oldPending.id, { buildingName: 'Twice', latitude: 5.06, longitude: 60.06 })).status).toBe(409)
  })

  it("a technician's spot inside a zone that is neither theirs nor the customer's lands in the customer's zone", async () => {
    const zX = await prisma.zone.create({ data: { name: `${S}-zx`, city: 'Nowhere', boundary: [
      { latitude: 6.0, longitude: 61.0 }, { latitude: 6.0, longitude: 61.1 }, { latitude: 6.1, longitude: 61.1 }, { latitude: 6.1, longitude: 61.0 },
    ] } })
    try {
      const res = await post(k.oldWaiting.id, { buildingName: 'Bala House', latitude: 6.05, longitude: 61.05 })
      expect(res.status).toBe(201)
      const row = await prisma.building.findUnique({ where: { id: res.body.data.building.id } })
      expect(row.zoneId).toBe(zB.id)
      expect(await prisma.building.count({ where: { zoneId: zX.id } })).toBe(0)
    } finally {
      await prisma.building.deleteMany({ where: { zoneId: zX.id } })
      await prisma.zone.delete({ where: { id: zX.id } })
    }
  })

  it("falls back to the customer's own zone when no boundary holds the spot", async () => {
    await prisma.customer.update({ where: { id: cB.id }, data: { buildingId: null } })
    const res = await post(k.oldWaiting.id, { buildingName: 'Bala House', latitude: 6.5, longitude: 61.5 })
    expect(res.status).toBe(201)
    const row = await prisma.building.findUnique({ where: { id: res.body.data.building.id } })
    expect(row).toMatchObject({ zoneId: zB.id, cityId: null, formattedAddress: 'Added from complaint ' + k.oldWaiting.externalNo })
  })

  it('an admin may do it for a building-less customer with no zone, when the spot is in a zone', async () => {
    const res = await post(k.none.id, { buildingName: 'Sai Heights', latitude: 5.07, longitude: 60.07 }, ADMIN)
    expect(res.status).toBe(201)
    const row = await prisma.building.findUnique({ where: { id: res.body.data.building.id } })
    expect(row).toMatchObject({ zoneId: zA.id, formattedAddress: 'Sai Heights' }) // the complaint's building text
  })
})

describe('complaintsRepository.createBuildingForCustomer', () => {
  it('rolls back (null, no building) when the customer got a building in the meantime', async () => {
    const out = await complaintsRepository.createBuildingForCustomer(cLinked.id, {
      buildingName: `${S} Race`, formattedAddress: 'x', latitude: 5.05, longitude: 60.05, zoneId: zA.id, createdById: IDS.admin,
    })
    expect(out).toBeNull()
    expect(await prisma.building.count({ where: { buildingName: `${S} Race` } })).toBe(0)
    expect((await prisma.customer.findUnique({ where: { id: cLinked.id } })).buildingId).toBe(bLinked.id)
  })
})
