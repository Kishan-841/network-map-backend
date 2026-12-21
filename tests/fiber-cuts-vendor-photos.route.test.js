import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { readFileSync } from 'node:fs'
import request from 'supertest'
import jwt from 'jsonwebtoken'
import { createApp } from '../src/app.js'
import { env } from '../src/config/env.js'
import { prisma } from '../src/lib/prisma.js'
import { setFiberCutStorageForTests } from '../src/modules/fiber-cuts/fiber-cuts.service.js'

// Who fixed the cut + up to 5 photos per phase (spec docs/superpowers/specs/2026-12-21-fibre-cut-vendor-photos-design.md).
const app = createApp()
const S = `fcutv-${Date.now()}`
const IDS = { admin: `${S}-admin`, head: `${S}-head`, tech: `${S}-tech`, tech2: `${S}-tech2` }
const as = (id) => ['Authorization', `Bearer ${jwt.sign({ sub: id }, env.jwtSecret, { audience: 'staff', expiresIn: '1h' })}`]
let op, z1
let n = 0
const files = new Map()
const fake = {
  async save({ extension, prefix, buffer }) {
    const key = `${prefix}/${n++}.${extension}`
    files.set(key, buffer)
    return { key, url: `https://store.test/${key}` }
  },
  keyFromUrl: (u) => {
    if (!u?.startsWith('https://store.test/')) return null
    return u.slice('https://store.test/'.length).split('?')[0]
  },
  readUrl: async (u) => `${u}?signed`,
  async delete({ key }) {
    files.delete(key)
  },
}
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0])
const photo = (who, id, phase) =>
  request(app).post(`/api/v1/fibre-cuts/${id}/photo`).set(...as(who)).field('phase', phase).attach('file', JPEG, { filename: 'p.jpg', contentType: 'image/jpeg' })
const unphoto = (who, id, phase, url) => request(app).delete(`/api/v1/fibre-cuts/${id}/photo`).set(...as(who)).send({ phase, url })
const post = (who, path, body) => request(app).post(`/api/v1/fibre-cuts${path}`).set(...as(who)).send(body)
const raw = (id) => prisma.fiberCut.findUnique({ where: { id } })
const FIX = { repairFiberLabel: 'F-NEW-1', repairCoreCount: 12 }

/** A fresh cut by tech, moved to APPROVED with one before and one after photo. */
async function approvedCut() {
  const c = (await post(IDS.tech, '', { zoneId: z1.id, routeName: 'Link', coreCount: 4, cutFiberLabel: 'F-1' })).body.data
  expect((await photo(IDS.tech, c.id, 'BEFORE')).status).toBe(201)
  expect((await post(IDS.tech, `/${c.id}/report`)).status).toBe(200)
  expect((await post(IDS.admin, `/${c.id}/approve`)).status).toBe(200)
  expect((await photo(IDS.tech, c.id, 'AFTER')).status).toBe(201)
  return c
}

beforeAll(async () => {
  setFiberCutStorageForTests(fake)
  op = await prisma.operator.create({ data: { name: `${S} Op` } })
  z1 = await prisma.zone.create({ data: { name: `${S}-z1`, city: 'Test', operatorId: op.id } })
  const user = (id, role, zoneId, extra = {}) =>
    prisma.user.create({ data: { id, name: id, email: `${id}@t.local`, passwordHash: 'x', role, ...(zoneId && { assignedZones: { connect: { id: zoneId } } }), ...extra } })
  await user(IDS.admin, 'ADMIN')
  await user(IDS.head, 'AREA_HEAD', z1.id)
  await user(IDS.tech, 'TECHNICIAN', z1.id, { managerId: IDS.head })
  await user(IDS.tech2, 'TECHNICIAN', z1.id, { managerId: IDS.head })
})

afterAll(async () => {
  setFiberCutStorageForTests(null)
  await prisma.fiberCut.deleteMany({ where: { zoneId: z1.id } })
  await prisma.systemLog.deleteMany({ where: { userId: { in: Object.values(IDS) } } })
  await prisma.user.deleteMany({ where: { id: { in: [IDS.tech, IDS.tech2] } } })
  await prisma.user.deleteMany({ where: { id: { in: Object.values(IDS) } } })
  await prisma.zone.deleteMany({ where: { id: z1.id } })
  await prisma.operator.deleteMany({ where: { id: op.id } })
  await prisma.$disconnect()
})

describe('several photos per phase', () => {
  let cut
  it('report needs at least one before photo', async () => {
    cut = (await post(IDS.tech, '', { zoneId: z1.id, routeName: 'Link', coreCount: 4, cutFiberLabel: 'F-1' })).body.data
    expect(cut).toMatchObject({ beforePhotoUrls: [], afterPhotoUrls: [], fixedBy: null, vendorName: null, vendorPhone: null })
    const res = await post(IDS.tech, `/${cut.id}/report`)
    expect(res.status).toBe(400)
    expect(res.body.error.message).toMatch(/before photo/i)
  })
  it('photos append, up to 5; the 6th is refused; the single column is the first; responses are signed', async () => {
    let last
    for (let i = 0; i < 5; i++) {
      last = await photo(IDS.tech, cut.id, 'BEFORE')
      expect(last.status).toBe(201)
    }
    expect(last.body.data.beforePhotoUrls).toHaveLength(5)
    expect(last.body.data.beforePhotoUrls.every((u) => u.endsWith('?signed'))).toBe(true)
    const sixth = await photo(IDS.tech, cut.id, 'BEFORE')
    expect(sixth.status).toBe(400)
    expect(sixth.body.error.message).toMatch(/Up to 5 photos/)
    const row = await raw(cut.id)
    expect(row.beforePhotoUrls).toHaveLength(5)
    expect(row.beforePhotoUrl).toBe(row.beforePhotoUrls[0])
    expect(last.body.data.beforePhotoUrl).toBe(`${row.beforePhotoUrls[0]}?signed`)
  })
  it('delete: someone else is refused; a bad phase or unknown photo is refused', async () => {
    const row = await raw(cut.id)
    expect((await unphoto(IDS.tech2, cut.id, 'BEFORE', row.beforePhotoUrls[1])).status).toBe(404)
    expect((await unphoto(IDS.head, cut.id, 'BEFORE', row.beforePhotoUrls[1])).status).toBe(403)
    expect((await unphoto(IDS.tech, cut.id, 'SIDE', row.beforePhotoUrls[1])).status).toBe(400)
    expect((await unphoto(IDS.tech, cut.id, 'BEFORE', 'https://store.test/fibre-cuts/nope/9.jpg')).status).toBe(404)
  })
  it('delete by the signed URL removes it (and its file); deleting the first re-points the single column', async () => {
    let row = await raw(cut.id)
    const [first, second] = row.beforePhotoUrls
    const res = await unphoto(IDS.tech, cut.id, 'BEFORE', `${first}?signed`)
    expect(res.status).toBe(200)
    expect(res.body.data.beforePhotoUrls).toHaveLength(4)
    expect(files.has(fake.keyFromUrl(first))).toBe(false)
    row = await raw(cut.id)
    expect(row.beforePhotoUrls).not.toContain(first)
    expect(row.beforePhotoUrl).toBe(second)
    // ...and the stored URL works too
    expect((await unphoto(IDS.tech, cut.id, 'BEFORE', row.beforePhotoUrls[3])).status).toBe(200)
    expect((await raw(cut.id)).beforePhotoUrls).toHaveLength(3)
  })
  it('deleting every photo empties the single column and blocks the report', async () => {
    for (const u of (await raw(cut.id)).beforePhotoUrls) expect((await unphoto(IDS.tech, cut.id, 'BEFORE', u)).status).toBe(200)
    const row = await raw(cut.id)
    expect(row.beforePhotoUrls).toEqual([])
    expect(row.beforePhotoUrl).toBeNull()
    expect((await post(IDS.tech, `/${cut.id}/report`)).status).toBe(400)
  })
  it('delete in the wrong state is refused (before photo once reported; after photo before approval)', async () => {
    expect((await photo(IDS.tech, cut.id, 'BEFORE')).status).toBe(201)
    expect((await post(IDS.tech, `/${cut.id}/report`)).status).toBe(200)
    const row = await raw(cut.id)
    expect((await unphoto(IDS.tech, cut.id, 'BEFORE', row.beforePhotoUrls[0])).status).toBe(409)
    expect((await unphoto(IDS.tech, cut.id, 'AFTER', row.beforePhotoUrls[0])).status).toBe(409)
  })
  it('after photos: up to 5, deletable while approved; close needs at least one', async () => {
    expect((await post(IDS.admin, `/${cut.id}/approve`)).status).toBe(200)
    for (let i = 0; i < 5; i++) expect((await photo(IDS.tech, cut.id, 'AFTER')).status).toBe(201)
    expect((await photo(IDS.tech, cut.id, 'AFTER')).status).toBe(400)
    for (const u of (await raw(cut.id)).afterPhotoUrls) expect((await unphoto(IDS.tech, cut.id, 'AFTER', u)).status).toBe(200)
    expect((await raw(cut.id)).afterPhotoUrl).toBeNull()
    const res = await post(IDS.tech, `/${cut.id}/close`, { ...FIX, fixedBy: 'OWN_TEAM' })
    expect(res.status).toBe(400)
    expect(res.body.error.message).toMatch(/after photo/i)
  })
})

describe('who fixed it', () => {
  it('VENDOR needs a name and a phone', async () => {
    const c = await approvedCut()
    const none = await post(IDS.tech, `/${c.id}/close`, { ...FIX, fixedBy: 'VENDOR' })
    expect(none.status).toBe(400)
    expect(none.body.error.details).toMatchObject({ vendorName: [expect.stringMatching(/name/)], vendorPhone: [expect.stringMatching(/phone/)] })
    expect((await post(IDS.tech, `/${c.id}/close`, { ...FIX, fixedBy: 'VENDOR', vendorName: 'Ravi Splicing' })).status).toBe(400)
    expect((await post(IDS.tech, `/${c.id}/close`, { ...FIX, fixedBy: 'VENDOR', vendorPhone: '9822012345' })).status).toBe(400)
    expect((await post(IDS.tech, `/${c.id}/close`, { ...FIX, fixedBy: 'VENDOR', vendorName: 'R', vendorPhone: '9822012345' })).status).toBe(400)
    expect((await post(IDS.tech, `/${c.id}/close`, { ...FIX, fixedBy: 'SOMEONE' })).status).toBe(400)
    expect((await raw(c.id)).status).toBe('APPROVED')
  })
  it('the phone is normalised to 10 digits; a short or non-mobile number is refused', async () => {
    const c = await approvedCut()
    const bad = await post(IDS.tech, `/${c.id}/close`, { ...FIX, fixedBy: 'VENDOR', vendorName: 'Ravi', vendorPhone: '12345' })
    expect(bad.status).toBe(400)
    expect(bad.body.error.details.vendorPhone[0]).toMatch(/10-digit mobile/)
    expect((await post(IDS.tech, `/${c.id}/close`, { ...FIX, fixedBy: 'VENDOR', vendorName: 'Ravi', vendorPhone: '5822012345' })).status).toBe(400)
    const ok = await post(IDS.tech, `/${c.id}/close`, { ...FIX, fixedBy: 'VENDOR', vendorName: '  Ravi Splicing ', vendorPhone: '+91 98220-12345' })
    expect(ok.status).toBe(200)
    expect(ok.body.data).toMatchObject({ status: 'CLOSED', fixedBy: 'VENDOR', vendorName: 'Ravi Splicing', vendorPhone: '9822012345' })
    expect(ok.body.data.afterPhotoUrls).toHaveLength(1)
    expect(ok.body.data.afterPhotoUrls[0]).toContain('?signed')
  })
  it('other accepted phone forms: 91…, 0…', async () => {
    const a = await approvedCut()
    expect((await post(IDS.tech, `/${a.id}/close`, { ...FIX, fixedBy: 'VENDOR', vendorName: 'Ravi', vendorPhone: '919822012345' })).body.data.vendorPhone).toBe('9822012345')
    const b = await approvedCut()
    expect((await post(IDS.tech, `/${b.id}/close`, { ...FIX, fixedBy: 'VENDOR', vendorName: 'Ravi', vendorPhone: '09822012345' })).body.data.vendorPhone).toBe('9822012345')
  })
  it('OWN_TEAM stores no vendor fields, even if sent', async () => {
    const c = await approvedCut()
    const res = await post(IDS.tech, `/${c.id}/close`, { ...FIX, fixedBy: 'OWN_TEAM', vendorName: 'Ravi', vendorPhone: '9822012345' })
    expect(res.status).toBe(200)
    expect(res.body.data).toMatchObject({ fixedBy: 'OWN_TEAM', vendorName: null, vendorPhone: null })
  })
  it('no fixedBy (old app builds) still closes, stored null', async () => {
    const c = await approvedCut()
    const res = await post(IDS.tech, `/${c.id}/close`, FIX)
    expect(res.status).toBe(200)
    expect(res.body.data).toMatchObject({ status: 'CLOSED', fixedBy: null, vendorName: null, vendorPhone: null })
  })
})

describe('migration backfill', () => {
  it('a row with only the single URLs gets them in the lists (run inside a rolled-back transaction)', async () => {
    const sql = readFileSync(new URL('../prisma/migrations/20261221010000_fiber_cut_vendor_photos/migration.sql', import.meta.url), 'utf8')
    const updates = sql.split(';').map((s) => s.replace(/^\s*--.*$/gm, '').trim()).filter((s) => /^UPDATE "FiberCut"/.test(s))
    expect(updates).toHaveLength(2)
    const old = await prisma.fiberCut.create({
      data: { createdById: IDS.tech, zoneId: z1.id, routeName: 'Old', coreCount: 4, beforePhotoUrl: 'https://store.test/old-b.jpg', afterPhotoUrl: 'https://store.test/old-a.jpg' },
    })
    expect(old.beforePhotoUrls).toEqual([])
    const ROLLBACK = new Error('rollback')
    let seen
    await prisma
      .$transaction(async (tx) => {
        for (const u of updates) await tx.$executeRawUnsafe(u)
        seen = await tx.fiberCut.findUnique({ where: { id: old.id } })
        throw ROLLBACK
      })
      .catch((e) => {
        if (e !== ROLLBACK) throw e
      })
    expect(seen.beforePhotoUrls).toEqual(['https://store.test/old-b.jpg'])
    expect(seen.afterPhotoUrls).toEqual(['https://store.test/old-a.jpg'])
  })
})
