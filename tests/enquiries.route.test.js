import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import request from 'supertest'
import jwt from 'jsonwebtoken'
import { createApp } from '../src/app.js'
import { env } from '../src/config/env.js'
import { prisma } from '../src/lib/prisma.js'

// GET /enquiries, /enquiries/count (spec 2026-12-02-synnefo-enquiries-design).
const app = createApp()
const S = `enqr-${Date.now()}`
const IDS = { admin: `${S}-admin`, tech: `${S}-tech`, head: `${S}-head`, se: `${S}-se` }
const as = (id) => ['Authorization', `Bearer ${jwt.sign({ sub: id }, env.jwtSecret, { audience: 'staff', expiresIn: '1h' })}`]
const get = (who, q = {}) => request(app).get('/api/v1/enquiries').query(q).set(...as(who))
const P = `ENQ-R${String(Date.now()).slice(-6)}`
const NO = (n) => `${P}${n}`
// tests/enquiry-sync.test.js runs in parallel; a sync pass removes rows seen before it — not these.
const FAR = new Date('2099-01-01T00:00:00Z')
let zA, zB
const enq = {}

beforeAll(async () => {
  zA = await prisma.zone.create({ data: { name: `${S} Nanded City`, city: 'Test' } })
  zB = await prisma.zone.create({ data: { name: `${S} Waluj`, city: 'Test' } })
  const user = (id, role, zoneId) =>
    prisma.user.create({ data: { id, name: id, email: `${id}@t.local`, passwordHash: 'x', role, ...(zoneId && { assignedZones: { connect: { id: zoneId } } }) } })
  await user(IDS.admin, 'ADMIN')
  await user(IDS.tech, 'TECHNICIAN', zA.id)
  await user(IDS.head, 'AREA_HEAD', zB.id)
  await user(IDS.se, 'SALES_EXECUTIVE', zA.id)
  const make = (n, zoneName, over = {}) =>
    prisma.synnefoEnquiry.create({
      data: { externalNo: NO(n), stageCode: 0, stageText: 'New Inquiry', customerName: `Cust ${n}`, mobile: `90000000${n}`, zoneName, seenAt: FAR, ...over },
    })
  // Synnefo spells zones its own way: upper case, extra space.
  enq.a1 = await make(1, `${S.toUpperCase()} NANDED CITY `, { lastUpdateAt: new Date('2026-12-02T05:00:00Z'), subCategory: 'Not Interested' })
  enq.a2 = await make(2, `${S} nanded  city`, { lastUpdateAt: new Date('2026-12-02T07:00:00Z'), stageCode: 14, stageText: 'Feasibility - Sales Follow Up' })
  enq.b1 = await make(3, `${S} WALUJ`, { lastUpdateAt: new Date('2026-12-02T06:00:00Z') })
  enq.x1 = await make(4, `${S} NOT OURS`, { lastUpdateAt: new Date('2026-12-02T04:00:00Z') })
  // Left Synnefo's open list (4 Dec 2026: kept 90 days, so an activation can find it) — never in the open list.
  enq.c1 = await make(5, `${S} NANDED CITY`, { lastUpdateAt: new Date('2026-12-02T08:00:00Z'), closedAt: new Date('2026-12-03T00:00:00Z') })
})
afterAll(async () => {
  await prisma.synnefoEnquiry.deleteMany({ where: { id: { in: Object.values(enq).map((e) => e.id) } } })
  await prisma.user.deleteMany({ where: { id: { in: Object.values(IDS) } } })
  await prisma.zone.deleteMany({ where: { id: { in: [zA.id, zB.id] } } })
  await prisma.$disconnect()
})
const nos = (r) => r.body.data.rows.map((x) => x.externalNo)
const mine = (r) => nos(r).filter((n) => Object.values(enq).some((e) => e.externalNo === n))

describe('zone matching is never loose (security review, 2 Dec 2026)', () => {
  it('a zone whose name folds to nothing ("--") matches nothing', async () => {
    const z = await prisma.zone.create({ data: { name: `--${S}`.replace(/[a-z0-9]/gi, '-'), city: 'Test' } })
    const u = `${S}-tech-dash`
    await prisma.user.create({ data: { id: u, name: u, email: `${u}@t.local`, passwordHash: 'x', role: 'TECHNICIAN', assignedZones: { connect: { id: z.id } } } })
    const e = await prisma.synnefoEnquiry.create({ data: { externalNo: `${P}9`, stageCode: 0, stageText: 'New Inquiry', zoneName: '--', seenAt: FAR } })
    try {
      expect(nos(await get(u))).toEqual([])
    } finally {
      await prisma.synnefoEnquiry.delete({ where: { id: e.id } })
      await prisma.user.delete({ where: { id: u } })
      await prisma.zone.delete({ where: { id: z.id } })
    }
  })
})

describe('GET /enquiries', () => {
  it('a technician sees only their zones, matched by folded name, newest update first', async () => {
    const r = await get(IDS.tech)
    expect(r.status).toBe(200)
    expect(nos(r)).toEqual([enq.a2.externalNo, enq.a1.externalNo])
  })
  it('an area head: their zones', async () => {
    expect(nos(await get(IDS.head))).toEqual([enq.b1.externalNo])
  })
  it('admin sees every enquiry; one whose zone is not in the app is marked', async () => {
    const r = await get(IDS.admin, { pageSize: 50, q: P }) // only this test's rows (the real mirror may hold ~1,400)
    expect(mine(r).sort()).toEqual([enq.a1, enq.a2, enq.b1, enq.x1].map((e) => e.externalNo).sort())
    const x = r.body.data.rows.find((row) => row.externalNo === enq.x1.externalNo)
    expect(x.zoneKnown).toBe(false)
    expect(r.body.data.rows.find((row) => row.externalNo === enq.a1.externalNo).zoneKnown).toBe(true)
  })
  it('other roles: 403', async () => {
    expect((await get(IDS.se)).status).toBe(403)
  })
  it('filters by stage, searches name / phone / ENQ number', async () => {
    expect(nos(await get(IDS.tech, { stage: 14 }))).toEqual([enq.a2.externalNo])
    expect(nos(await get(IDS.tech, { q: 'cust 1' }))).toEqual([enq.a1.externalNo])
    expect(nos(await get(IDS.tech, { q: '900000002' }))).toEqual([enq.a2.externalNo])
    expect(nos(await get(IDS.tech, { q: enq.a1.externalNo.toLowerCase() }))).toEqual([enq.a1.externalNo])
  })
  it('stage counts for the filter and the card fields only', async () => {
    const r = await get(IDS.tech)
    expect(r.body.data.stages).toEqual(expect.arrayContaining([{ code: 0, text: 'New Inquiry', count: 1 }, { code: 14, text: 'Feasibility - Sales Follow Up', count: 1 }]))
    expect(Object.keys(r.body.data.rows[0]).sort()).toEqual(
      ['externalNo', 'stageCode', 'stageText', 'subCategory', 'customerName', 'mobile', 'pinCode', 'address', 'building', 'connectionsNeeded', 'zoneName', 'leadSource', 'followUpAt', 'lastUpdateAt', 'createdOnAt', 'zoneKnown'].sort(),
    )
    expect(r.body.data).toHaveProperty('sync')
  })
  it('count: open enquiries in my zones', async () => {
    const r = await request(app).get('/api/v1/enquiries/count').set(...as(IDS.tech))
    expect(r.body.data).toEqual({ open: 2 })
  })
})

describe('closed enquiries (4 Dec 2026)', () => {
  it('are not in the list, the stage counts or the count', async () => {
    const r = await get(IDS.tech)
    expect(nos(r)).not.toContain(enq.c1.externalNo)
    expect(r.body.data.total).toBe(2)
    expect(r.body.data.stages.reduce((n, s) => n + s.count, 0)).toBe(2)
  })
  it('still open on their own page (an activation links to it), with when it closed', async () => {
    const r = await request(app).get(`/api/v1/enquiries/${enq.c1.externalNo}`).set(...as(IDS.tech))
    expect(r.status).toBe(200)
    expect(r.body.data.closedAt).toBe('2026-12-03T00:00:00.000Z')
  })
})

describe('GET /enquiries/:externalNo (2 Dec 2026: tap a card → its page)', () => {
  const one = (who, no) => request(app).get(`/api/v1/enquiries/${encodeURIComponent(no)}`).set(...as(who))
  it('one enquiry in my zones, with the sales names the list leaves out', async () => {
    await prisma.synnefoEnquiry.update({ where: { id: enq.a1.id }, data: { salesExecutive: 'TUSHAR', salesTl: 'DEEPAK' } })
    const r = await one(IDS.tech, enq.a1.externalNo)
    expect(r.status).toBe(200)
    expect(r.body.data).toMatchObject({ externalNo: enq.a1.externalNo, customerName: 'Cust 1', salesExecutive: 'TUSHAR', salesTl: 'DEEPAK', zoneKnown: true })
  })
  it('out of my zones or unknown: 404; other roles: 403', async () => {
    expect((await one(IDS.tech, enq.b1.externalNo)).status).toBe(404)
    expect((await one(IDS.tech, 'ENQ-NOPE')).status).toBe(404)
    expect((await one(IDS.se, enq.a1.externalNo)).status).toBe(403)
    expect((await one(IDS.admin, enq.x1.externalNo)).body.data.zoneKnown).toBe(false)
  })
})
