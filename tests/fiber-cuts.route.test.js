import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import request from 'supertest'
import jwt from 'jsonwebtoken'
import { createApp } from '../src/app.js'
import { env } from '../src/config/env.js'
import { prisma } from '../src/lib/prisma.js'
import { setFiberCutStorageForTests } from '../src/modules/fiber-cuts/fiber-cuts.service.js'

// Part 4 (spec docs/superpowers/specs/2026-11-27-technicians-04-fibre-cuts-design.md).
const app = createApp()
const S = `fcut-${Date.now()}`
const IDS = { admin: `${S}-admin`, head: `${S}-head`, tech: `${S}-tech`, tech2: `${S}-tech2`, otherHead: `${S}-head2` }
const as = (id) => ['Authorization', `Bearer ${jwt.sign({ sub: id }, env.jwtSecret, { audience: 'staff', expiresIn: '1h' })}`]
let op, z1, z2, fiber1, fiberOther
const files = new Map()
const fake = {
  async save({ extension, prefix, buffer }) {
    const key = `${prefix}/${files.size}.${extension}`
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
const photo = (who, id, phase) =>
  request(app).post(`/api/v1/fibre-cuts/${id}/photo`).set(...as(who)).field('phase', phase).attach('file', JPEG, { filename: 'p.jpg', contentType: 'image/jpeg' })
const post = (who, path, body) => request(app).post(`/api/v1/fibre-cuts${path}`).set(...as(who)).send(body)

beforeAll(async () => {
  setFiberCutStorageForTests(fake)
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
  fiber1 = await prisma.fiber.create({ data: { name: `${S}-FIB-1`, coreCount: 24, zoneId: z1.id } })
  fiberOther = await prisma.fiber.create({ data: { name: `${S}-FIB-2`, coreCount: 12, zoneId: z2.id } })
})

afterAll(async () => {
  setFiberCutStorageForTests(null)
  await prisma.fiberCut.deleteMany({ where: { zoneId: { in: [z1.id, z2.id] } } })
  await prisma.fiber.deleteMany({ where: { id: { in: [fiber1.id, fiberOther.id] } } })
  await prisma.systemLog.deleteMany({ where: { userId: { in: Object.values(IDS) } } })
  await prisma.user.deleteMany({ where: { id: { in: [IDS.tech, IDS.tech2] } } })
  await prisma.user.deleteMany({ where: { id: { in: Object.values(IDS) } } })
  await prisma.zone.deleteMany({ where: { id: { in: [z1.id, z2.id] } } })
  await prisma.operator.deleteMany({ where: { id: op.id } })
  await prisma.$disconnect()
})

let cut
describe('reporting a cut', () => {
  it('only technicians and area heads; the zone must be theirs', async () => {
    expect((await post(IDS.admin, '', { zoneId: z1.id, routeName: 'x', coreCount: 4 })).status).toBe(403)
    expect((await post(IDS.tech, '', { zoneId: z2.id, routeName: 'x', coreCount: 4 })).status).toBe(404)
  })
  it('core count from the list; a route needs a name or a fibre', async () => {
    expect((await post(IDS.tech, '', { zoneId: z1.id, routeName: 'x', coreCount: 5 })).status).toBe(400)
    expect((await post(IDS.tech, '', { zoneId: z1.id, coreCount: 4 })).status).toBe(400)
  })
  it('a fibre outside the zone is refused; picking ours fills route and cores; operator comes from the zone', async () => {
    expect((await post(IDS.tech, '', { zoneId: z1.id, fiberId: fiberOther.id, coreCount: 4 })).status).toBe(404)
    const res = await post(IDS.tech, '', { zoneId: z1.id, fiberId: fiber1.id, details: 'Cores 3-6 cut near the bridge' })
    expect(res.status).toBe(201)
    cut = res.body.data
    expect(cut).toMatchObject({ status: 'DRAFT', routeName: `${S}-FIB-1`, coreCount: 24, operator: { id: op.id }, zone: { id: z1.id } })
  })
  it('a typed route works too', async () => {
    const res = await post(IDS.tech2, '', { zoneId: z1.id, routeName: 'Old link, not drawn', coreCount: 8 })
    expect(res.status).toBe(201)
    expect(res.body.data).toMatchObject({ fiber: null, routeName: 'Old link, not drawn', coreCount: 8 })
  })
  it('reporting needs the before photo; the after photo must wait for approval', async () => {
    expect((await post(IDS.tech, `/${cut.id}/report`)).status).toBe(400)
    expect((await photo(IDS.tech, cut.id, 'AFTER')).status).toBe(409)
    const p = await photo(IDS.tech, cut.id, 'BEFORE')
    expect(p.status).toBe(201)
    expect([...files.keys()].some((k) => k.startsWith(`fibre-cuts/${cut.id}/`))).toBe(true)
    // ...and the cut fibre's ID as printed on the cable (owner, 3 Dec 2026).
    const noId = await post(IDS.tech, `/${cut.id}/report`)
    expect(noId.status).toBe(400)
    expect(noId.body.error.message).toMatch(/fibre ID/i)
    const withId = await request(app).patch(`/api/v1/fibre-cuts/${cut.id}`).set(...as(IDS.tech)).send({ cutFiberLabel: '  F-ABC-0042 ', details: 'Cores 3 and 4 cut' })
    expect(withId.body.data).toMatchObject({ cutFiberLabel: 'F-ABC-0042', details: 'Cores 3 and 4 cut' })
    const rep = await post(IDS.tech, `/${cut.id}/report`)
    expect(rep.body.data).toMatchObject({ status: 'REPORTED' })
    expect(rep.body.data.beforePhotoUrl).toContain('?signed')
  })
  it('only the reporter edits; nobody else even sees it but their area head and the admin', async () => {
    expect((await request(app).get(`/api/v1/fibre-cuts/${cut.id}`).set(...as(IDS.tech2))).status).toBe(404)
    expect((await request(app).get(`/api/v1/fibre-cuts/${cut.id}`).set(...as(IDS.head))).status).toBe(200)
    expect((await request(app).get(`/api/v1/fibre-cuts/${cut.id}`).set(...as(IDS.otherHead))).status).toBe(404)
    expect((await photo(IDS.head, cut.id, 'BEFORE')).status).toBe(403)
  })
})

describe('approval, after photo, close', () => {
  it('only the admin decides; reject needs a reason; a rejection can be approved later', async () => {
    expect((await post(IDS.head, `/${cut.id}/approve`)).status).toBe(403)
    expect((await post(IDS.admin, `/${cut.id}/reject`, {})).status).toBe(400)
    expect((await post(IDS.admin, `/${cut.id}/reject`, { reason: 'Fibre ID not visible' })).body.data.status).toBe('REJECTED')
    const ok = await post(IDS.admin, `/${cut.id}/approve`)
    expect(ok.body.data).toMatchObject({ status: 'APPROVED', decidedBy: { id: IDS.admin } })
  })
  it('after approval: the after photo, then close (needs it)', async () => {
    const fix = { repairFiberLabel: 'F-NEW-0007', repairCoreCount: 12 }
    expect((await post(IDS.tech, `/${cut.id}/close`, fix)).status).toBe(400)
    expect((await photo(IDS.tech, cut.id, 'AFTER')).status).toBe(201)
    // The new fibre used for the repair (owner, 3 Dec 2026): its ID and cores are required.
    expect((await post(IDS.tech, `/${cut.id}/close`, { repairCoreCount: 12 })).status).toBe(400)
    expect((await post(IDS.tech, `/${cut.id}/close`, { repairFiberLabel: 'F-NEW-0007' })).status).toBe(400)
    expect((await post(IDS.tech, `/${cut.id}/close`, { ...fix, repairCoreCount: 10 })).status).toBe(400)
    const done = await post(IDS.tech, `/${cut.id}/close`, { ...fix, afterNote: 'Spliced 4 cores' })
    expect(done.body.data).toMatchObject({ status: 'CLOSED', afterNote: 'Spliced 4 cores', repairFiberLabel: 'F-NEW-0007', repairCoreCount: 12 })
    expect((await photo(IDS.tech, cut.id, 'AFTER')).status).toBe(409)
  })
  it('lists: technician own, area head team, admin all', async () => {
    const ids = async (who) => (await request(app).get('/api/v1/fibre-cuts').set(...as(who))).body.data.rows.map((r) => r.id)
    expect(await ids(IDS.tech)).toEqual([cut.id])
    expect((await ids(IDS.head)).length).toBe(2)
    expect(await ids(IDS.otherHead)).toEqual([])
    expect(await ids(IDS.admin)).toContain(cut.id)
  })
})
