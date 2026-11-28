import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import request from 'supertest'
import jwt from 'jsonwebtoken'
import { createApp } from '../src/app.js'
import { env } from '../src/config/env.js'
import { prisma } from '../src/lib/prisma.js'
import { setPowerJobStorageForTests } from '../src/modules/power-jobs/power-jobs.service.js'

// Part 6 (spec docs/superpowers/specs/2026-11-28-technicians-06-power-jobs-design.md).
const app = createApp()
const S = `pjob-${Date.now()}`
const IDS = { admin: `${S}-admin`, head: `${S}-head`, tech: `${S}-tech`, tech2: `${S}-tech2`, otherHead: `${S}-head2`, sales: `${S}-se` }
const as = (id) => ['Authorization', `Bearer ${jwt.sign({ sub: id }, env.jwtSecret, { audience: 'staff', expiresIn: '1h' })}`]
let op, z1, z2, b1, b2, bOther
const files = new Map()
const fake = {
  async save({ extension, prefix, buffer }) {
    const key = `${prefix}/${files.size}-${Math.random().toString(36).slice(2)}.${extension}`
    files.set(key, buffer)
    return { key, url: `https://store.test/${key}` }
  },
  keyFromUrl: (u) => (u?.startsWith('https://store.test/') ? u.slice('https://store.test/'.length) : null),
  readUrl: async (u) => `${u}?signed`,
  async delete({ key }) {
    files.delete(key)
  },
}
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0])
const api = (p) => `/api/v1/power-jobs${p}`
const create = (who, fields, withPhoto = true) => {
  let r = request(app).post(api('')).set(...as(who))
  for (const [k, v] of Object.entries(fields)) r = r.field(k, typeof v === 'string' ? v : JSON.stringify(v))
  return withPhoto ? r.attach('file', JPEG, { filename: 'p.jpg', contentType: 'image/jpeg' }) : r
}
const after = (who, id, fields) => {
  let r = request(app).post(api(`/${id}/after`)).set(...as(who))
  for (const [k, v] of Object.entries(fields)) r = r.field(k, typeof v === 'string' ? v : JSON.stringify(v))
  return r.attach('file', JPEG, { filename: 'a.jpg', contentType: 'image/jpeg' })
}
const get = (who, p) => request(app).get(api(p)).set(...as(who))
const month = new Date(Date.now() + 5.5 * 3600_000).toISOString().slice(0, 7)

beforeAll(async () => {
  setPowerJobStorageForTests(fake)
  op = await prisma.operator.create({ data: { name: `${S} Op` } })
  z1 = await prisma.zone.create({ data: { name: `${S}-z1`, city: 'Test', operatorId: op.id } })
  z2 = await prisma.zone.create({ data: { name: `${S}-z2`, city: 'Test' } })
  const user = (id, role, zoneId, extra = {}) =>
    prisma.user.create({ data: { id, name: id, email: `${id}@t.local`, passwordHash: 'x', role, ...(zoneId && { assignedZones: { connect: { id: zoneId } } }), ...extra } })
  await user(IDS.admin, 'ADMIN')
  await user(IDS.head, 'AREA_HEAD', z1.id)
  await user(IDS.otherHead, 'AREA_HEAD', z2.id)
  await user(IDS.tech, 'TECHNICIAN', z1.id, { managerId: IDS.head })
  await user(IDS.tech2, 'TECHNICIAN', z1.id, { managerId: IDS.head })
  await user(IDS.sales, 'SALES_EXECUTIVE', z1.id)
  const building = (name, zoneId) =>
    prisma.building.create({ data: { buildingName: name, formattedAddress: 'x', latitude: 18.5, longitude: 73.8, zoneId, createdById: IDS.admin } })
  b1 = await building(`${S}-B1`, z1.id)
  b2 = await building(`${S}-B2`, z1.id)
  bOther = await building(`${S}-B3`, z2.id)
  await prisma.customer.createMany({ data: [1, 2, 3].map((i) => ({ buildingId: b1.id, name: `c${i}`, mobile: `90000000${i}` })) })
})

afterAll(async () => {
  setPowerJobStorageForTests(null)
  await prisma.powerJob.deleteMany({ where: { zoneId: { in: [z1.id, z2.id] } } })
  await prisma.customer.deleteMany({ where: { buildingId: b1.id } })
  await prisma.building.deleteMany({ where: { id: { in: [b1.id, b2.id, bOther.id] } } })
  await prisma.systemLog.deleteMany({ where: { userId: { in: Object.values(IDS) } } })
  await prisma.user.deleteMany({ where: { id: { in: [IDS.tech, IDS.tech2] } } })
  await prisma.user.deleteMany({ where: { id: { in: Object.values(IDS) } } })
  await prisma.zone.deleteMany({ where: { id: { in: [z1.id, z2.id] } } })
  await prisma.operator.deleteMany({ where: { id: op.id } })
  await prisma.$disconnect()
})

let job
describe('saving the before part', () => {
  it('the catalogue and the customer hint', async () => {
    expect((await get(IDS.tech, '/materials')).body.data.map((m) => m.key)).toContain('SPLITTER_S1_1X8')
    expect((await get(IDS.tech, `/hint?buildingId=${b1.id}`)).body.data).toEqual({ customers: 3 })
    expect((await get(IDS.tech, `/hint?buildingId=${bOther.id}`)).status).toBe(404)
  })
  it('only technicians and area heads; the building must be in their zones', async () => {
    expect((await create(IDS.admin, { buildingId: b1.id, customers: '3' })).status).toBe(403)
    expect((await create(IDS.sales, { buildingId: b1.id, customers: '3' })).status).toBe(403)
    expect((await create(IDS.tech, { buildingId: bOther.id, customers: '3' })).status).toBe(404)
  })
  it('the photo and the customer count are required; materials are checked', async () => {
    expect((await create(IDS.tech, { buildingId: b1.id, customers: '3' }, false)).status).toBe(400)
    expect((await create(IDS.tech, { buildingId: b1.id })).status).toBe(400)
    expect((await create(IDS.tech, { buildingId: b1.id, customers: '-1' })).status).toBe(400)
    expect((await create(IDS.tech, { buildingId: b1.id, customers: '3', materials: [{ key: 'NOPE', qty: 1 }] })).status).toBe(400)
  })
  it('saves an OPEN job with zone, operator and building name filled in', async () => {
    const res = await create(IDS.tech, { buildingId: b1.id, customers: '3', materials: [{ key: 'CLOSURE_TIFFIN', qty: 1 }] })
    expect(res.status).toBe(201)
    job = res.body.data
    expect(job).toMatchObject({ status: 'OPEN', buildingName: `${S}-B1`, beforeCustomers: 3, beforeMaterials: [{ key: 'CLOSURE_TIFFIN', qty: 1 }], zone: { id: z1.id }, operator: { id: op.id } })
    expect(job.beforePhotoUrl).toContain('?signed')
    expect([...files.keys()].some((k) => k.startsWith(`power-jobs/${job.id}/`))).toBe(true)
  })
})

describe('the after part', () => {
  it('only the filer adds it; photo and count required', async () => {
    expect((await after(IDS.tech2, job.id, { customers: '5' })).status).toBe(404)
    expect((await after(IDS.head, job.id, { customers: '5' })).status).toBe(403)
    expect((await after(IDS.tech, job.id, {})).status).toBe(400)
  })
  it('makes it DONE; a second after is refused', async () => {
    const res = await after(IDS.tech, job.id, { customers: '5', materials: [{ key: 'SPLITTER_S1_1X8', qty: 2 }, { key: 'CASSETTE_1X8', qty: 1 }, { key: 'CABLE_OUT_DROP_CABLE_2', qty: 3 }] })
    expect(res.status).toBe(201)
    expect(res.body.data).toMatchObject({ status: 'DONE', afterCustomers: 5, afterMaterials: [{ key: 'SPLITTER_S1_1X8', qty: 2 }, { key: 'CASSETTE_1X8', qty: 1 }, { key: 'CABLE_OUT_DROP_CABLE_2', qty: 3 }] })
    expect(res.body.data.afterPhotoUrl).toContain('?signed')
    expect((await after(IDS.tech, job.id, { customers: '6' })).status).toBe(409)
  })
})

describe('same-day corrections', () => {
  it('the filer edits a part on the day it was saved', async () => {
    const res = await request(app).patch(api(`/${job.id}`)).set(...as(IDS.tech)).send({ phase: 'AFTER', customers: 6 })
    expect(res.status).toBe(200)
    expect(res.body.data.afterCustomers).toBe(6)
    expect((await request(app).patch(api(`/${job.id}`)).set(...as(IDS.head)).send({ phase: 'AFTER', customers: 7 })).status).toBe(403)
  })
  it('a retake replaces the photo and its file', async () => {
    const old = (await prisma.powerJob.findUnique({ where: { id: job.id } })).beforePhotoUrl
    const res = await request(app).post(api(`/${job.id}/photo`)).set(...as(IDS.tech)).field('phase', 'BEFORE').attach('file', JPEG, { filename: 'r.jpg', contentType: 'image/jpeg' })
    expect(res.status).toBe(201)
    expect(files.has(fake.keyFromUrl(old))).toBe(false)
  })
  it('the next day it is fixed', async () => {
    const yesterday = new Date(Date.now() - 36 * 3600_000)
    await prisma.powerJob.update({ where: { id: job.id }, data: { beforeAt: yesterday, afterAt: yesterday } })
    expect((await request(app).patch(api(`/${job.id}`)).set(...as(IDS.tech)).send({ phase: 'BEFORE', customers: 4 })).status).toBe(409)
    expect((await request(app).patch(api(`/${job.id}`)).set(...as(IDS.tech)).send({ phase: 'AFTER', customers: 4 })).status).toBe(409)
    await prisma.powerJob.update({ where: { id: job.id }, data: { beforeAt: new Date(), afterAt: new Date() } })
  })
})

let open2
describe('who sees what, and the report', () => {
  it('lists: technician own, area head team, other area head nothing, admin all', async () => {
    open2 = (await create(IDS.tech2, { buildingId: b2.id, customers: '10' })).body.data
    const ids = async (who) => (await get(who, `?month=${month}`)).body.data.rows.map((r) => r.id).sort()
    expect(await ids(IDS.tech)).toEqual([job.id])
    expect(await ids(IDS.head)).toEqual([job.id, open2.id].sort())
    expect(await ids(IDS.otherHead)).toEqual([])
    expect(await ids(IDS.admin)).toEqual(expect.arrayContaining([job.id, open2.id]))
    expect((await get(IDS.sales, '')).status).toBe(403)
    expect((await get(IDS.tech2, `/${job.id}`)).status).toBe(404)
    expect((await get(IDS.head, `?month=${month}&status=OPEN`)).body.data.rows.map((r) => r.id)).toEqual([open2.id])
  })
  it('the monthly report sums jobs, customers (done jobs) and materials added', async () => {
    const res = await get(IDS.head, `/report?month=${month}`)
    expect(res.status).toBe(200)
    const r = res.body.data
    expect(r.totals).toMatchObject({ jobs: 2, open: 1, done: 1, customersBefore: 3, customersAfter: 6, materials: { SPLITTER_S1_1X8: 2, CASSETTE_1X8: 1, CABLE_OUT_DROP_CABLE_2: 3 } })
    expect(r.byPerson.find((p) => p.id === IDS.tech)).toMatchObject({ name: IDS.tech, jobs: 1, done: 1 })
    expect(r.byPerson.find((p) => p.id === IDS.tech2)).toMatchObject({ jobs: 1, open: 1 })
    expect(r.byZone).toEqual([expect.objectContaining({ id: z1.id, jobs: 2 })])
    expect(r.byOperator).toEqual([expect.objectContaining({ id: op.id, jobs: 2 })])
    // Per building (owner, 28 Nov): what was done in each building this month.
    const b1Row = r.byBuilding.find((x) => x.id === b1.id)
    expect(b1Row).toMatchObject({ name: `${S}-B1`, zone: { id: z1.id }, operator: { id: op.id }, jobs: 1, done: 1, open: 0, customersBefore: 3, customersAfter: 6, materials: { SPLITTER_S1_1X8: 2, CASSETTE_1X8: 1, CABLE_OUT_DROP_CABLE_2: 3 } })
    expect(b1Row.people).toEqual([IDS.tech])
    expect(b1Row.jobList).toEqual([expect.objectContaining({ id: job.id, status: 'DONE', by: IDS.tech })])
    expect(r.byBuilding.find((x) => x.id === b2.id)).toMatchObject({ jobs: 1, open: 1, customersBefore: 10, customersAfter: null })
    expect((await get(IDS.otherHead, `/report?month=${month}`)).body.data.totals.jobs).toBe(0)
    expect((await get(IDS.head, '/report?month=2026-13')).status).toBe(400)
  })
  it('only the admin deletes, and the photos go too', async () => {
    expect((await request(app).delete(api(`/${job.id}`)).set(...as(IDS.tech))).status).toBe(403)
    const keys = [...files.keys()].filter((k) => k.startsWith(`power-jobs/${job.id}/`))
    expect(keys.length).toBe(2)
    expect((await request(app).delete(api(`/${job.id}`)).set(...as(IDS.admin))).status).toBe(200)
    expect(keys.some((k) => files.has(k))).toBe(false)
    expect((await get(IDS.admin, `/${job.id}`)).status).toBe(404)
  })
})
