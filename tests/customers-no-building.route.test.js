import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest'
import request from 'supertest'
import jwt from 'jsonwebtoken'
import { createApp } from '../src/app.js'
import { env } from '../src/config/env.js'
import { prisma } from '../src/lib/prisma.js'
import { customerRepository } from '../src/modules/customers/customer.repository.js'

// Building-less customers (spec 2026-12-03-synnefo-all-customers): seen through their Synnefo zone name
// (folded: case / spaces / punctuation) by zone-scoped roles; everyone else as before. Complaints follow the customer.
const app = createApp()
const S = `cnb${Date.now()}`
const auth = (id, role) => ({
  Authorization: `Bearer ${jwt.sign({ sub: id, role }, env.jwtSecret, { audience: 'staff', expiresIn: '1h' })}`,
})
const IDS = { admin: `${S}-admin`, sv: `${S}-sv`, tech: `${S}-tech`, agent: `${S}-agent` }
const ADMIN = auth(IDS.admin, 'ADMIN')
const SV = auth(IDS.sv, 'SURVEYOR')
const TECH = auth(IDS.tech, 'TECHNICIAN')
const AGENT = auth(IDS.agent, 'ACQUISITION_AGENT')

let zA, zB, inA
const c = {}
const cp = {}

const list = (who, query = {}) => request(app).get('/api/v1/customers/list').query({ q: S, ...query }).set(who)
const names = (res) => res.body.data.rows.map((r) => r.name).sort()

beforeAll(async () => {
  // Zone names like Synnefo's, unique per run.
  zA = await prisma.zone.create({ data: { name: `${S} MORYA INTERNET`, city: 'Test' } })
  zB = await prisma.zone.create({ data: { name: `${S} PUNAWALE`, city: 'Test' } })
  const user = (id, role, zoneId) =>
    prisma.user.create({
      data: { id, name: id, email: `${id}@t.local`, passwordHash: 'x', role, ...(zoneId && { assignedZones: { connect: { id: zoneId } } }) },
    })
  await user(IDS.admin, 'ADMIN')
  await user(IDS.sv, 'SURVEYOR', zA.id)
  await user(IDS.tech, 'TECHNICIAN', zB.id)
  await user(IDS.agent, 'ACQUISITION_AGENT')
  inA = await prisma.building.create({
    data: { buildingName: `${S} Tower`, formattedAddress: 'x', latitude: 18.5, longitude: 73.8, zoneId: zA.id, createdById: IDS.admin },
  })
  const cust = (key, data) =>
    prisma.customer.create({ data: { username: `${S}-${key}`, name: `${S} ${key}`, mobile: '9000000000', ...data } }).then((r) => (c[key] = r))
  await cust('inBuilding', { buildingId: inA.id, networkZone: zA.name })
  // Same zone as the surveyor's, spelled differently.
  await cust('lessA', { networkZone: `  ${S} morya-internet `, synnefoBuilding: 'Silver Oak' })
  await cust('lessB', { networkZone: zB.name })
  await cust('lessUnknown', { networkZone: `${S} NOT OURS` })
  await cust('lessNone', { networkZone: null })
  const t = new Date()
  for (const key of ['lessA', 'lessB']) {
    cp[key] = await prisma.complaint.create({
      data: {
        externalNo: `${S}-${key}`, customerId: c[key].id, username: c[key].username, description: 'no net', raisedAt: t,
        modifiedAt: t, status: 'PENDING', statusText: 'Pending', remarksFetchedAt: t,
      },
    })
  }
})

afterAll(async () => {
  await prisma.complaint.deleteMany({ where: { externalNo: { startsWith: S } } })
  await prisma.customer.deleteMany({ where: { username: { startsWith: S } } })
  await prisma.building.deleteMany({ where: { id: inA.id } })
  await prisma.user.deleteMany({ where: { id: { startsWith: S } } })
  await prisma.zone.deleteMany({ where: { id: { in: [zA.id, zB.id] } } })
})

describe('customers without a building — who sees them', () => {
  it('ADMIN sees every one, with building null in the row', async () => {
    const res = await list(ADMIN)
    expect(res.status).toBe(200)
    expect(names(res)).toEqual([`${S} inBuilding`, `${S} lessA`, `${S} lessB`, `${S} lessNone`, `${S} lessUnknown`])
    const row = res.body.data.rows.find((r) => r.name === `${S} lessA`)
    expect(row).toMatchObject({ building: null, zone: null, synnefoBuilding: 'Silver Oak' })
  })

  it('a surveyor sees the building-less customers of their zone (name folded), not other zones', async () => {
    expect(names(await list(SV))).toEqual([`${S} inBuilding`, `${S} lessA`])
  })

  it('a technician sees only their zone', async () => {
    expect(names(await list(TECH))).toEqual([`${S} lessB`])
  })

  it('a role with no zones sees none', async () => {
    expect(names(await list(AGENT))).toEqual([])
  })

  it('noBuilding=true keeps only building-less rows and the count says how many', async () => {
    const res = await list(SV, { noBuilding: 'true' })
    expect(names(res)).toEqual([`${S} lessA`])
    expect((await list(SV)).body.data.counts.noBuilding).toBe(1)
  })

  it('zoneId narrows the building-less half to that zone too', async () => {
    expect(names(await list(ADMIN, { zoneId: zB.id }))).toEqual([`${S} lessB`])
  })

  it('a building-less customer page: in scope → building null; out of scope → 404', async () => {
    const mine = await request(app).get(`/api/v1/customers/${c.lessA.id}`).set(SV)
    expect(mine.status).toBe(200)
    expect(mine.body.data).toMatchObject({ building: null, wings: [] })
    expect((await request(app).get(`/api/v1/customers/${c.lessB.id}`).set(SV)).status).toBe(404)
  })
})

describe('complaints follow the customer', () => {
  it('list shows only complaints of visible customers', async () => {
    const res = await request(app).get('/api/v1/complaints').query({ q: S, status: 'all' }).set(SV)
    expect(res.status).toBe(200)
    expect(res.body.data.rows.map((r) => r.externalNo)).toEqual([`${S}-lessA`])
    expect(res.body.data.rows[0].building).toBeNull()
  })

  it('detail: visible → 200 with building null; not visible → 404', async () => {
    const ok = await request(app).get(`/api/v1/complaints/${cp.lessA.id}`).set(SV)
    expect(ok.status).toBe(200)
    expect(ok.body.data.building).toBeNull()
    expect((await request(app).get(`/api/v1/complaints/${cp.lessB.id}`).set(SV)).status).toBe(404)
  })

  it('open count includes the building-less complaints in scope', async () => {
    const tech = await request(app).get('/api/v1/complaints/open-count').set(TECH)
    expect(tech.body.data.open).toBeGreaterThanOrEqual(1)
    const agent = await request(app).get('/api/v1/complaints/open-count').set(AGENT)
    expect(agent.body.data.open).toBe(0)
  })
})

describe('PATCH /customers/:id/building — put a customer under a building', () => {
  const put = (id, buildingId, who) => request(app).patch(`/api/v1/customers/${id}/building`).set(who).send({ buildingId })

  it('roles outside the six are refused', async () => {
    expect((await put(c.lessA.id, inA.id, AGENT)).status).toBe(403)
  })

  it('a body without a building id is a 400', async () => {
    expect((await request(app).patch(`/api/v1/customers/${c.lessA.id}/building`).set(SV).send({})).status).toBe(400)
  })

  it('a customer the actor cannot see → 404; a building they cannot see → 404', async () => {
    expect((await put(c.lessB.id, inA.id, SV)).status).toBe(404)
    const inB = await prisma.building.create({
      data: { buildingName: `${S} B Tower`, formattedAddress: 'x', latitude: 18.5, longitude: 73.8, zoneId: zB.id, createdById: IDS.admin },
    })
    expect((await put(c.lessA.id, inB.id, SV)).status).toBe(404)
    await prisma.building.delete({ where: { id: inB.id } })
  })

  it('sets the building (wing cleared) and the customer then reads under it', async () => {
    const res = await put(c.lessA.id, inA.id, SV)
    expect(res.status).toBe(200)
    expect(res.body.data).toMatchObject({ id: c.lessA.id, buildingId: inA.id, wingId: null })
    const row = (await list(SV, { buildingId: inA.id })).body.data.rows.find((r) => r.id === c.lessA.id)
    expect(row.building).toMatchObject({ id: inA.id })
  })

  // Final review #6: the scoped-buildings list is kept 30 s in the server (0 in tests). A building that had no customer
  // isn't in it, so the customer just put there would vanish from every list until it expired.
  it('forgets the kept scoped-buildings list, so the customer shows at once', async () => {
    const spy = vi.spyOn(customerRepository.listBuildingsWithCustomers, 'invalidate')
    try {
      expect((await put(c.lessA.id, inA.id, SV)).status).toBe(200)
      expect(spy).toHaveBeenCalled()
    } finally {
      spy.mockRestore()
    }
  })
})
