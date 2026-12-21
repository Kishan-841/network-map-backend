import { describe, it, expect, beforeAll, afterAll, afterEach } from 'vitest'
import request from 'supertest'
import jwt from 'jsonwebtoken'
import { createApp } from '../src/app.js'
import { env } from '../src/config/env.js'
import { prisma } from '../src/lib/prisma.js'
import { setComplaintSourceForTests } from '../src/modules/complaints/complaints.controller.js'

// GET /complaints, /complaints/:id, /complaints/sync-status (spec 2026-10-26-complaints-design §5, §7).
const app = createApp()
const S = `cmplr-${Date.now()}`
const NO = (n) => `COMP9${String(Date.now()).slice(-9)}${n}`
const auth = (id, role) => ({
  Authorization: `Bearer ${jwt.sign({ sub: id, role }, env.jwtSecret, { audience: 'staff', expiresIn: '1h' })}`,
})
const IDS = { admin: `${S}-admin`, svA: `${S}-sva`, svB: `${S}-svb`, agent: `${S}-agent` }
const ADMIN = auth(IDS.admin, 'ADMIN')
const SVA = auth(IDS.svA, 'SURVEYOR')
const SVB = auth(IDS.svB, 'SURVEYOR')
const AGENT = auth(IDS.agent, 'ACQUISITION_AGENT')

const HOUR = 3600_000
const now = Date.now()
let z1, z2, b1, b2, c1, c2
const k = {}

const list = (query = {}, who = SVA) => request(app).get('/api/v1/complaints').query(query).set(who)
const nos = (res) => res.body.data.rows.map((r) => r.externalNo)

let sourceCalls = 0
const fakeSource = (over = {}) => ({
  enabled: true,
  async remarks(no) {
    sourceCalls += 1
    return { found: true, remarks: [{ kind: 'Complain Register', text: `Raised ${no}`, by: 'AGENT', at: new Date(now - HOUR) }] }
  },
  ...over,
})

beforeAll(async () => {
  z1 = await prisma.zone.create({ data: { name: `${S}-z1`, city: 'Test' } })
  z2 = await prisma.zone.create({ data: { name: `${S}-z2`, city: 'Test' } })
  const user = (id, role, zoneId) =>
    prisma.user.create({
      data: { id, name: id, email: `${id}@t.local`, passwordHash: 'x', role, ...(zoneId && { assignedZones: { connect: { id: zoneId } } }) },
    })
  await user(IDS.admin, 'ADMIN')
  await user(IDS.svA, 'SURVEYOR', z1.id)
  await user(IDS.svB, 'SURVEYOR', z2.id)
  await user(IDS.agent, 'ACQUISITION_AGENT')
  const building = (name, zoneId) =>
    prisma.building.create({ data: { buildingName: `${S} ${name}`, formattedAddress: 'x', latitude: 18.5, longitude: 73.8, zoneId, createdById: IDS.admin } })
  b1 = await building('Alpha', z1.id)
  b2 = await building('Beta', z2.id)
  c1 = await prisma.customer.create({ data: { buildingId: b1.id, name: `${S} Asha`, mobile: '9000000011', username: `${S}-asha` } })
  c2 = await prisma.customer.create({ data: { buildingId: b2.id, name: `${S} Bala`, mobile: '9000000022', username: `${S}-bala` } })

  const complaint = (n, customer, over) =>
    prisma.complaint.create({
      data: {
        externalNo: NO(n), customerId: customer.id, username: customer.username, customerName: customer.name,
        description: `Issue ${n}`, type: 'Internet Not Working', raisedAt: new Date(now - 2 * HOUR), modifiedAt: new Date(now - 2 * HOUR),
        status: 'PENDING', statusText: 'Pending', ...over,
      },
    })
  k.pending = await complaint(1, c1, {})
  k.closedToday = await complaint(2, c1, { status: 'CLOSED', statusText: 'Closed', type: 'Router Collection', raisedAt: new Date(now - HOUR), modifiedAt: new Date(now - 60_000) })
  k.waitingOther = await complaint(3, c2, { status: 'WAITING_CUSTOMER', statusText: 'Waiting For Customer Response' })
  k.resolvedOld = await complaint(4, c1, { status: 'RESOLVED', statusText: 'Resolved', raisedAt: new Date(now - 4 * 24 * HOUR), modifiedAt: new Date(now - 3 * 24 * HOUR) })
  await prisma.complaintEvent.create({ data: { complaintId: k.pending.id, kind: 'RAISED', toStatus: 'PENDING', at: k.pending.raisedAt } })
})

afterEach(() => setComplaintSourceForTests(null))

afterAll(async () => {
  await prisma.complaint.deleteMany({ where: { username: { startsWith: S } } })
  await prisma.customer.deleteMany({ where: { buildingId: { in: [b1.id, b2.id] } } })
  await prisma.building.deleteMany({ where: { id: { in: [b1.id, b2.id] } } })
  await prisma.user.deleteMany({ where: { id: { in: Object.values(IDS) } } })
  await prisma.zone.deleteMany({ where: { id: { in: [z1.id, z2.id] } } })
})

describe('GET /complaints', () => {
  it('needs a session', async () => {
    expect((await request(app).get('/api/v1/complaints')).status).toBe(401)
  })

  it('a surveyor sees only open complaints of their zones by default', async () => {
    const res = await list()
    expect(res.status).toBe(200)
    expect(nos(res)).toEqual([k.pending.externalNo])
    const row = res.body.data.rows[0]
    expect(row).toMatchObject({
      status: 'PENDING',
      type: 'Internet Not Working',
      customer: { id: c1.id, name: `${S} Asha`, username: `${S}-asha` },
      building: { id: b1.id, buildingName: `${S} Alpha`, zone: { id: z1.id, name: `${S}-z1` } },
    })
  })

  it('status=all lists every complaint in scope, newest raised first, with counts', async () => {
    const res = await list({ status: 'all' })
    expect(nos(res)).toEqual([k.closedToday.externalNo, k.pending.externalNo, k.resolvedOld.externalNo])
    expect(res.body.data.counts).toMatchObject({ open: 1, pending: 1, waiting: 0, closedToday: 1, resolvedToday: 0, doneToday: 1, all: 3 })
    expect(res.body.data.facets.types.sort()).toEqual(['Internet Not Working', 'Router Collection'])
    expect(res.body.data.facets.zones).toEqual([{ id: z1.id, name: `${S}-z1` }])
  })

  it('done_today lists only complaints resolved or closed today — matching its count', async () => {
    const res = await list({ status: 'done_today' })
    expect(nos(res)).toEqual([k.closedToday.externalNo]) // not the resolved one from 3 days ago
    expect(res.body.data.total).toBe(res.body.data.counts.doneToday)
  })

  it('resolved_today / closed_today list only today\'s, matching their counts', async () => {
    const closed = await list({ status: 'closed_today' })
    expect(nos(closed)).toEqual([k.closedToday.externalNo])
    expect(closed.body.data.total).toBe(closed.body.data.counts.closedToday)
    const resolved = await list({ status: 'resolved_today' })
    expect(nos(resolved)).toEqual([]) // the resolved one is from 3 days ago
  })

  it('the date filter narrows by the IST day raised, and the counts follow it', async () => {
    const day = (ms) => new Date(ms + 330 * 60_000).toISOString().slice(0, 10)
    const old = await list({ status: 'all', raisedFrom: day(now - 4 * 24 * HOUR), raisedTo: day(now - 4 * 24 * HOUR) })
    expect(nos(old)).toEqual([k.resolvedOld.externalNo])
    expect(old.body.data.counts.all).toBe(1)
    expect((await list({ status: 'all', raisedFrom: 'yesterday' })).status).toBe(400)
  })

  it('filters by status, type, customer and search text — never widening the scope', async () => {
    expect(nos(await list({ status: 'CLOSED' }))).toEqual([k.closedToday.externalNo])
    expect(nos(await list({ status: 'all', type: 'Router Collection' }))).toEqual([k.closedToday.externalNo])
    expect(nos(await list({ status: 'all', customerId: c2.id }))).toEqual([]) // c2 is in zone 2
    expect(nos(await list({ status: 'all', q: k.resolvedOld.externalNo }))).toEqual([k.resolvedOld.externalNo])
    expect(nos(await list({ status: 'all', q: 'asha' })).length).toBe(3)
    expect(nos(await list({ status: 'all', zoneId: z2.id }))).toEqual([]) // asking for another zone gives nothing
  })

  it('ADMIN sees every zone', async () => {
    const res = await list({ status: 'open', q: S }, ADMIN)
    expect(nos(res).sort()).toEqual([k.pending.externalNo, k.waitingOther.externalNo].sort())
  })

  it('a role with no building scope gets an empty list, not an error', async () => {
    const res = await list({ status: 'all' }, AGENT)
    expect(res.status).toBe(200)
    expect(res.body.data.rows).toEqual([])
    expect(res.body.data.total).toBe(0)
  })

  it('status=done lists resolved and closed, whenever finished, newest modified first', async () => {
    const res = await list({ status: 'done' })
    expect(nos(res)).toEqual([k.closedToday.externalNo, k.resolvedOld.externalNo])
    expect(res.body.data.total).toBe(2)
  })

  it('counts.ages splits the list by hours open; age narrows rows and total only', async () => {
    const all = await list({ status: 'all' })
    // pending: open, raised 2 h ago → 2to4; closed 59 min after raising → lt2; resolved a day after raising → gt24
    expect(all.body.data.counts.ages).toEqual({ lt2: 1, '2to4': 1, '4to8': 0, '8to12': 0, '12to24': 0, gt24: 1 })
    const young = await list({ status: 'all', age: 'lt2' })
    expect(nos(young)).toEqual([k.closedToday.externalNo])
    expect(young.body.data.total).toBe(1)
    expect(young.body.data.counts.ages).toEqual(all.body.data.counts.ages)
    expect(young.body.data.counts.all).toBe(3)
    const open = await list({ age: 'gt24' })
    expect(nos(open)).toEqual([])
    expect(open.body.data.counts.ages).toEqual({ lt2: 0, '2to4': 1, '4to8': 0, '8to12': 0, '12to24': 0, gt24: 0 })
    expect((await list({ age: '' })).status).toBe(200)
    expect((await list({ age: 'old' })).status).toBe(400)
  })

  it('rejects an unknown status', async () => {
    expect((await list({ status: 'DELETED' })).status).toBe(400)
  })
})

describe('GET /complaints/:id', () => {
  it('returns the complaint with its customer, building, events and remarks (fetched from the source)', async () => {
    setComplaintSourceForTests(fakeSource())
    sourceCalls = 0
    const res = await request(app).get(`/api/v1/complaints/${k.pending.id}`).set(SVA)
    expect(res.status).toBe(200)
    const d = res.body.data
    expect(d).toMatchObject({ externalNo: k.pending.externalNo, status: 'PENDING', remarksStale: false })
    expect(d.customer).toMatchObject({ id: c1.id, name: `${S} Asha`, mobile: '9000000011' })
    expect(d.building).toMatchObject({ id: b1.id, latitude: 18.5, longitude: 73.8 })
    expect(d.events.map((e) => e.kind)).toEqual(['RAISED'])
    expect(d.remarks).toEqual([expect.objectContaining({ kind: 'Complain Register', text: `Raised ${k.pending.externalNo}` })])
    expect(sourceCalls).toBe(1)

    // Fresh for 5 minutes: the next read doesn't ask Synnefo again.
    await request(app).get(`/api/v1/complaints/${k.pending.id}`).set(SVA)
    expect(sourceCalls).toBe(1)
  })

  it('serves the stored remarks, marked stale, when the source fails', async () => {
    await prisma.complaint.update({ where: { id: k.resolvedOld.id }, data: { remarksFetchedAt: null } })
    setComplaintSourceForTests(fakeSource({ remarks: async () => { throw new Error('Synnefo down') } }))
    const res = await request(app).get(`/api/v1/complaints/${k.resolvedOld.id}`).set(SVA)
    expect(res.status).toBe(200)
    expect(res.body.data.remarksStale).toBe(true)
  })

  it('is 404 outside the scope and for an unknown id', async () => {
    expect((await request(app).get(`/api/v1/complaints/${k.waitingOther.id}`).set(SVA)).status).toBe(404)
    expect((await request(app).get(`/api/v1/complaints/${k.pending.id}`).set(AGENT)).status).toBe(404)
    expect((await request(app).get('/api/v1/complaints/nope').set(ADMIN)).status).toBe(404)
  })
})

describe('GET /complaints/sync-status', () => {
  it('is ADMIN only', async () => {
    expect((await request(app).get('/api/v1/complaints/sync-status').set(SVB)).status).toBe(403)
    const res = await request(app).get('/api/v1/complaints/sync-status').set(ADMIN)
    expect(res.status).toBe(200)
    expect(res.body.data).toHaveProperty('state')
  })
})
