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

const only = (q = {}) => get(IDS.admin, { pageSize: 50, q: P, ...q }) // only this test's rows (the real mirror holds ~1,400)

describe('who may read enquiries (owner, 7 Dec 2026: admin only — removed for area heads and technicians)', () => {
  it('technicians, area heads and other roles: 403 on the list, the count and one enquiry', async () => {
    for (const who of [IDS.tech, IDS.head, IDS.se]) {
      expect((await get(who)).status).toBe(403)
      expect((await request(app).get('/api/v1/enquiries/count').set(...as(who))).status).toBe(403)
      expect((await request(app).get(`/api/v1/enquiries/${enq.a1.externalNo}`).set(...as(who))).status).toBe(403)
    }
  })
})

describe('zone matching is never loose (security review, 2 Dec 2026)', () => {
  it('a zone whose name folds to nothing ("--") does not make an enquiry\'s zone known', async () => {
    const z = await prisma.zone.create({ data: { name: `--${S}`.replace(/[a-z0-9]/gi, '-'), city: 'Test' } })
    const e = await prisma.synnefoEnquiry.create({ data: { externalNo: `${P}9`, stageCode: 0, stageText: 'New Inquiry', zoneName: '--', seenAt: FAR } })
    try {
      const r = await only()
      expect(r.body.data.rows.find((row) => row.externalNo === e.externalNo).zoneKnown).toBe(false)
    } finally {
      await prisma.synnefoEnquiry.delete({ where: { id: e.id } })
      await prisma.zone.delete({ where: { id: z.id } })
    }
  })
})

describe('GET /enquiries (admin)', () => {
  it('every open enquiry, newest update first; one whose zone is not in the app is marked', async () => {
    const r = await only()
    expect(r.status).toBe(200)
    expect(mine(r)).toEqual([enq.a2, enq.b1, enq.a1, enq.x1].map((e) => e.externalNo))
    expect(r.body.data.rows.find((row) => row.externalNo === enq.x1.externalNo).zoneKnown).toBe(false)
    expect(r.body.data.rows.find((row) => row.externalNo === enq.a1.externalNo).zoneKnown).toBe(true)
  })
  it('filters by stage, searches name / phone / ENQ number', async () => {
    expect(mine(await only({ stage: 14 }))).toEqual([enq.a2.externalNo])
    expect(mine(await get(IDS.admin, { q: '900000002' }))).toEqual([enq.a2.externalNo])
    expect(mine(await get(IDS.admin, { q: enq.a1.externalNo.toLowerCase() }))).toEqual([enq.a1.externalNo])
  })
  it('stage counts for the filter and the card fields only', async () => {
    const r = await only()
    expect(r.body.data.stages).toEqual(expect.arrayContaining([{ code: 0, text: 'New Inquiry', count: 3 }, { code: 14, text: 'Feasibility - Sales Follow Up', count: 1 }]))
    expect(Object.keys(r.body.data.rows[0]).sort()).toEqual(
      ['externalNo', 'stageCode', 'stageText', 'subCategory', 'customerName', 'mobile', 'pinCode', 'address', 'building', 'connectionsNeeded', 'zoneName', 'leadSource', 'followUpAt', 'lastUpdateAt', 'createdOnAt', 'zoneKnown'].sort(),
    )
    expect(r.body.data).toHaveProperty('sync')
  })
  it('count: every open enquiry', async () => {
    const r = await request(app).get('/api/v1/enquiries/count').set(...as(IDS.admin))
    expect(r.status).toBe(200)
    expect(r.body.data.open).toBeGreaterThanOrEqual(4)
  })
})

describe('closed enquiries (4 Dec 2026)', () => {
  it('are not in the list or the stage counts', async () => {
    const r = await only()
    expect(nos(r)).not.toContain(enq.c1.externalNo)
    expect(r.body.data.total).toBe(4)
  })
  it('still open on their own page, with when it closed', async () => {
    const r = await request(app).get(`/api/v1/enquiries/${enq.c1.externalNo}`).set(...as(IDS.admin))
    expect(r.status).toBe(200)
    expect(r.body.data.closedAt).toBe('2026-12-03T00:00:00.000Z')
  })
})

describe('GET /enquiries/:externalNo (2 Dec 2026: tap a card → its page)', () => {
  const one = (who, no) => request(app).get(`/api/v1/enquiries/${encodeURIComponent(no)}`).set(...as(who))
  it('one enquiry, with the sales names the list leaves out', async () => {
    await prisma.synnefoEnquiry.update({ where: { id: enq.a1.id }, data: { salesExecutive: 'TUSHAR', salesTl: 'DEEPAK' } })
    const r = await one(IDS.admin, enq.a1.externalNo)
    expect(r.status).toBe(200)
    expect(r.body.data).toMatchObject({ externalNo: enq.a1.externalNo, customerName: 'Cust 1', salesExecutive: 'TUSHAR', salesTl: 'DEEPAK', zoneKnown: true })
  })
  it('unknown: 404', async () => {
    expect((await one(IDS.admin, 'ENQ-NOPE')).status).toBe(404)
    expect((await one(IDS.admin, enq.x1.externalNo)).body.data.zoneKnown).toBe(false)
  })
})
