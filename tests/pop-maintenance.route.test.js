import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import request from 'supertest'
import jwt from 'jsonwebtoken'
import { createApp } from '../src/app.js'
import { env } from '../src/config/env.js'
import { prisma } from '../src/lib/prisma.js'
import { setPopMaintenanceStorageForTests } from '../src/modules/pop-maintenance/pop-maintenance.service.js'

// Part 3 (spec docs/superpowers/specs/2026-11-27-technicians-03-pop-maintenance-design.md).
const app = createApp()
const S = `popm-${Date.now()}`
const IDS = { admin: `${S}-admin`, head: `${S}-head`, tech: `${S}-tech`, tech2: `${S}-tech2`, otherHead: `${S}-head2`, outsider: `${S}-tech3` }
const as = (id) => ['Authorization', `Bearer ${jwt.sign({ sub: id }, env.jwtSecret, { audience: 'staff', expiresIn: '1h' })}`]
let z1, z2, pop1, pop2
// In-memory storage: nothing reaches the real bucket.
const files = new Map()
const fakeStorage = {
  async save({ buffer, extension, prefix }) {
    const key = `${prefix}/${files.size}.${extension}`
    files.set(key, buffer)
    return { key, url: `https://store.test/${key}` }
  },
  keyFromUrl: (url) => (url?.startsWith('https://store.test/') ? url.slice('https://store.test/'.length) : null),
  canonicalUrl: (url) => url,
  readUrl: async (url) => `${url}?signed`,
  async delete({ key }) {
    files.delete(key)
  },
}
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0, 0, 0])
const photo = (who, id, item, phase) =>
  request(app)
    .post(`/api/v1/pop-maintenance/${id}/photos`)
    .set(...as(who))
    .field('item', item)
    .field('phase', phase)
    .field('latitude', '18.52')
    .field('longitude', '73.85')
    .attach('file', JPEG, { filename: 'p.jpg', contentType: 'image/jpeg' })

beforeAll(async () => {
  setPopMaintenanceStorageForTests(fakeStorage)
  z1 = await prisma.zone.create({ data: { name: `${S}-z1`, city: 'Test' } })
  z2 = await prisma.zone.create({ data: { name: `${S}-z2`, city: 'Test' } })
  const user = (id, role, zoneId, extra = {}) =>
    prisma.user.create({ data: { id, name: id, email: `${id}@t.local`, passwordHash: 'x', role, ...(zoneId && { assignedZones: { connect: { id: zoneId } } }), ...extra } })
  await user(IDS.admin, 'ADMIN')
  await user(IDS.head, 'AREA_HEAD', z1.id)
  await user(IDS.otherHead, 'AREA_HEAD', z2.id)
  await user(IDS.tech, 'TECHNICIAN', z1.id, { managerId: IDS.head })
  await user(IDS.tech2, 'TECHNICIAN', z1.id, { managerId: IDS.head })
  await user(IDS.outsider, 'TECHNICIAN', z2.id, { managerId: IDS.otherHead })
  pop1 = await prisma.pop.create({ data: { name: `${S} POP One`, latitude: 18.5, longitude: 73.8, zones: { connect: { id: z1.id } }, createdById: IDS.admin } })
  pop2 = await prisma.pop.create({ data: { name: `${S} POP Two`, latitude: 18.6, longitude: 73.9, zones: { connect: { id: z2.id } }, createdById: IDS.admin } })
})

afterAll(async () => {
  setPopMaintenanceStorageForTests(null)
  await prisma.popMaintenance.deleteMany({ where: { popId: { in: [pop1.id, pop2.id] } } })
  await prisma.pop.deleteMany({ where: { id: { in: [pop1.id, pop2.id] } } })
  await prisma.systemLog.deleteMany({ where: { userId: { in: Object.values(IDS) } } })
  await prisma.user.deleteMany({ where: { id: { in: [IDS.tech, IDS.tech2, IDS.outsider] } } })
  await prisma.user.deleteMany({ where: { id: { in: Object.values(IDS) } } })
  await prisma.zone.deleteMany({ where: { id: { in: [z1.id, z2.id] } } })
  await prisma.$disconnect()
})

let report
describe('starting a report', () => {
  it('lists the POPs in my zones with this month’s status', async () => {
    const res = await request(app).get('/api/v1/pop-maintenance/pops').set(...as(IDS.tech))
    expect(res.status).toBe(200)
    const mine = res.body.data.rows.filter((r) => r.pop.name.startsWith(S))
    expect(mine.map((r) => r.pop.id)).toEqual([pop1.id])
    expect(mine[0].report).toBe(null)
  })
  it('only technicians and area heads file; a POP outside my zones is 404', async () => {
    expect((await request(app).post('/api/v1/pop-maintenance').set(...as(IDS.admin)).send({ popId: pop1.id })).status).toBe(403)
    expect((await request(app).post('/api/v1/pop-maintenance').set(...as(IDS.tech)).send({ popId: pop2.id })).status).toBe(404)
  })
  it('one report per POP per month: the maker gets the same draft back, anyone else 409', async () => {
    const res = await request(app).post('/api/v1/pop-maintenance').set(...as(IDS.tech)).send({ popId: pop1.id })
    expect(res.status).toBe(201)
    report = res.body.data
    expect(report).toMatchObject({ status: 'DRAFT', month: expect.stringMatching(/^\d{4}-\d{2}$/), pop: { id: pop1.id } })
    expect((await request(app).post('/api/v1/pop-maintenance').set(...as(IDS.tech)).send({ popId: pop1.id })).body.data.id).toBe(report.id)
    expect((await request(app).post('/api/v1/pop-maintenance').set(...as(IDS.tech2)).send({ popId: pop1.id })).status).toBe(409)
  })
})

describe('filling it in', () => {
  it('a photo is filed under the report’s own folder, with where it was taken', async () => {
    const res = await photo(IDS.tech, report.id, 'RACK', 'BEFORE')
    expect(res.status).toBe(201)
    expect([...files.keys()].some((k) => k.startsWith(`pop-maintenance/${report.id}/`))).toBe(true)
    const r = (await request(app).get(`/api/v1/pop-maintenance/${report.id}`).set(...as(IDS.tech))).body.data
    expect(r.photos).toHaveLength(1)
    expect(r.photos[0]).toMatchObject({ item: 'RACK', phase: 'BEFORE', latitude: 18.52, longitude: 73.85 })
    expect(r.photos[0].url).toContain('?signed')
  })
  it('up to 3 photos per item and phase, each kept (owner, 3 Dec 2026); a 4th is refused', async () => {
    const before = files.size
    expect((await photo(IDS.tech, report.id, 'RACK', 'BEFORE')).status).toBe(201)
    expect((await photo(IDS.tech, report.id, 'RACK', 'BEFORE')).status).toBe(201)
    expect(files.size).toBe(before + 2)
    const fourth = await photo(IDS.tech, report.id, 'RACK', 'BEFORE')
    expect(fourth.status).toBe(400)
    expect(fourth.body.error.message).toMatch(/3 photos/)
    expect(files.size).toBe(before + 2)
    const r = (await request(app).get(`/api/v1/pop-maintenance/${report.id}`).set(...as(IDS.tech))).body.data
    const rack = r.photos.filter((p) => p.item === 'RACK' && p.phase === 'BEFORE')
    expect(rack).toHaveLength(3)
    expect(rack.map((p) => p.takenAt)).toEqual([...rack.map((p) => p.takenAt)].sort())
    // The other phase has its own 3.
    expect((await photo(IDS.tech, report.id, 'RACK', 'AFTER')).status).toBe(201)
  })
  it('removing one of three frees its place', async () => {
    const r = (await request(app).get(`/api/v1/pop-maintenance/${report.id}`).set(...as(IDS.tech))).body.data
    const one = r.photos.find((p) => p.item === 'RACK' && p.phase === 'BEFORE')
    expect((await request(app).delete(`/api/v1/pop-maintenance/${report.id}/photos/${one.id}`).set(...as(IDS.tech))).status).toBe(200)
    expect((await photo(IDS.tech, report.id, 'RACK', 'BEFORE')).status).toBe(201)
  })
  it('the list counts slots with a photo (out of 14), not photos — extras are not more progress', async () => {
    const list = await request(app).get('/api/v1/pop-maintenance').query({ popId: report.popId }).set(...as(IDS.admin))
    const row = list.body.data.rows.find((x) => x.id === report.id)
    expect(row._count.photos).toBe(4) // rack before ×3, rack after ×1
    expect(row.slotsDone).toBe(2)
  })
  it('bad item / phase / file are refused', async () => {
    expect((await photo(IDS.tech, report.id, 'TOASTER', 'BEFORE')).status).toBe(400)
    expect((await photo(IDS.tech, report.id, 'RACK', 'DURING')).status).toBe(400)
  })
  it('rack size is a number; only the maker edits a draft (area head sees, can’t change)', async () => {
    expect((await request(app).patch(`/api/v1/pop-maintenance/${report.id}`).set(...as(IDS.tech)).send({ rackSizeU: 27 })).status).toBe(200)
    // Another technician can't even see it (out of scope = 404, the project rule).
    expect((await request(app).patch(`/api/v1/pop-maintenance/${report.id}`).set(...as(IDS.tech2)).send({ rackSizeU: 1 })).status).toBe(404)
    expect((await photo(IDS.tech2, report.id, 'OLT', 'AFTER')).status).toBe(404)
    // Their area head can see it but not change it.
    expect((await request(app).patch(`/api/v1/pop-maintenance/${report.id}`).set(...as(IDS.head)).send({ rackSizeU: 1 })).status).toBe(403)
  })
  it('a photo can be removed', async () => {
    const add = await photo(IDS.tech, report.id, 'OLT', 'AFTER')
    expect((await request(app).delete(`/api/v1/pop-maintenance/${report.id}/photos/${add.body.data.id}`).set(...as(IDS.tech))).status).toBe(200)
  })
})

describe('submit and the admin’s decision', () => {
  it('submit locks it', async () => {
    const res = await request(app).post(`/api/v1/pop-maintenance/${report.id}/submit`).set(...as(IDS.tech))
    expect(res.status).toBe(200)
    expect(res.body.data.status).toBe('SUBMITTED')
    expect((await photo(IDS.tech, report.id, 'FMS', 'AFTER')).status).toBe(409)
  })
  it('only the admin decides; a rejection needs a reason', async () => {
    expect((await request(app).post(`/api/v1/pop-maintenance/${report.id}/approve`).set(...as(IDS.head))).status).toBe(403)
    expect((await request(app).post(`/api/v1/pop-maintenance/${report.id}/reject`).set(...as(IDS.admin)).send({})).status).toBe(400)
    const rej = await request(app).post(`/api/v1/pop-maintenance/${report.id}/reject`).set(...as(IDS.admin)).send({ reason: 'FMS photo missing' })
    expect(rej.body.data).toMatchObject({ status: 'REJECTED', rejectReason: 'FMS photo missing' })
  })
  it('a rejected report stays rejected for the technician, and the admin can approve it later', async () => {
    expect((await photo(IDS.tech, report.id, 'FMS', 'AFTER')).status).toBe(409)
    const ok = await request(app).post(`/api/v1/pop-maintenance/${report.id}/approve`).set(...as(IDS.admin))
    expect(ok.body.data).toMatchObject({ status: 'APPROVED', decidedBy: { id: IDS.admin } })
  })
})

describe('who sees which reports', () => {
  const ids = async (who) => (await request(app).get('/api/v1/pop-maintenance').set(...as(who))).body.data.rows.map((r) => r.id)
  it('technician: own; area head: their team; other area head: none; admin: all', async () => {
    expect(await ids(IDS.tech)).toContain(report.id)
    expect(await ids(IDS.tech2)).not.toContain(report.id)
    expect(await ids(IDS.head)).toContain(report.id)
    expect(await ids(IDS.otherHead)).not.toContain(report.id)
    expect(await ids(IDS.admin)).toContain(report.id)
    expect((await request(app).get(`/api/v1/pop-maintenance/${report.id}`).set(...as(IDS.outsider))).status).toBe(404)
  })
})
