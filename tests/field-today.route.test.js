import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import request from 'supertest'
import jwt from 'jsonwebtoken'
import { createApp } from '../src/app.js'
import { env } from '../src/config/env.js'
import { prisma } from '../src/lib/prisma.js'

// Web Today page for admins and area heads (owner, 30 Nov 2026).
const app = createApp()
const S = `ftoday-${Date.now()}`
const IDS = { admin: `${S}-admin`, head: `${S}-head`, tech: `${S}-tech`, other: `${S}-other`, otherHead: `${S}-head2`, se: `${S}-se` }
const as = (id) => ['Authorization', `Bearer ${jwt.sign({ sub: id }, env.jwtSecret, { audience: 'staff', expiresIn: '1h' })}`]
const get = (who, p = '') => request(app).get(`/api/v1/field-today${p}`).set(...as(who))
const ago = (h) => new Date(Date.now() - h * 3600_000)
let z1, b1, pop, pjFresh, pjStale, cutStale, cutReported

beforeAll(async () => {
  z1 = await prisma.zone.create({ data: { name: `${S}-z1`, city: 'Test' } })
  const user = (id, role, extra = {}) => prisma.user.create({ data: { id, name: id, email: `${id}@t.local`, passwordHash: 'x', role, assignedZones: { connect: { id: z1.id } }, ...extra } })
  await user(IDS.admin, 'ADMIN')
  await user(IDS.head, 'AREA_HEAD')
  await user(IDS.otherHead, 'AREA_HEAD')
  await user(IDS.tech, 'TECHNICIAN', { managerId: IDS.head })
  await user(IDS.other, 'TECHNICIAN', { managerId: IDS.otherHead })
  await user(IDS.se, 'SALES_EXECUTIVE')
  b1 = await prisma.building.create({ data: { buildingName: `${S}-B1`, formattedAddress: 'x', latitude: 18.5, longitude: 73.8, zoneId: z1.id, createdById: IDS.admin } })
  const job = (by, beforeAt, status = 'OPEN') =>
    prisma.powerJob.create({ data: { createdById: by, buildingId: b1.id, buildingName: b1.buildingName, zoneId: z1.id, beforePhotoUrl: 'x', beforeCustomers: 5, beforeAt, status, ...(status === 'DONE' && { afterAt: new Date(), afterCustomers: 6, afterPhotoUrl: 'y' }) } })
  pjFresh = await job(IDS.tech, new Date())
  pjStale = await job(IDS.tech, ago(60))
  await job(IDS.other, ago(60))
  await job(IDS.tech, new Date(), 'DONE')
  const cut = (by, status, extra = {}) => prisma.fiberCut.create({ data: { createdById: by, zoneId: z1.id, routeName: `${S}-R`, coreCount: 4, status, ...extra } })
  cutReported = await cut(IDS.tech, 'REPORTED', { reportedAt: new Date(), beforePhotoUrl: 'x' })
  cutStale = await cut(IDS.tech, 'APPROVED', { reportedAt: ago(40), decidedAt: ago(30), beforePhotoUrl: 'x' })
  await cut(IDS.tech, 'APPROVED', { reportedAt: ago(5), decidedAt: ago(2), beforePhotoUrl: 'x' })
  pop = await prisma.pop.create({ data: { name: `${S}-POP`, latitude: 18.5, longitude: 73.8, zones: { connect: { id: z1.id } } } })
  const month = new Date(Date.now() + 5.5 * 3600_000).toISOString().slice(0, 7)
  await prisma.popMaintenance.create({ data: { popId: pop.id, month, createdById: IDS.tech, status: 'SUBMITTED', submittedAt: new Date() } })
})

afterAll(async () => {
  await prisma.popMaintenance.deleteMany({ where: { popId: pop.id } })
  await prisma.pop.deleteMany({ where: { id: pop.id } })
  await prisma.fiberCut.deleteMany({ where: { zoneId: z1.id } })
  await prisma.powerJob.deleteMany({ where: { zoneId: z1.id } })
  await prisma.building.deleteMany({ where: { id: b1.id } })
  await prisma.user.deleteMany({ where: { id: { in: [IDS.tech, IDS.other] } } })
  await prisma.user.deleteMany({ where: { id: { in: Object.values(IDS) } } })
  await prisma.zone.deleteMany({ where: { id: z1.id } })
  await prisma.$disconnect()
})

describe('GET /field-today', () => {
  it('admin and area heads only', async () => {
    expect((await get(IDS.tech)).status).toBe(403)
    expect((await get(IDS.se)).status).toBe(403)
  })
  it('admin: approvals waiting, today work, things gone stale, a badge count', async () => {
    const d = (await get(IDS.admin)).body.data
    expect(d.pending.fibreCuts).toBeGreaterThanOrEqual(1)
    expect(d.pending.popReports).toBeGreaterThanOrEqual(1)
    const ids = (l) => l.map((x) => x.id)
    expect(ids(d.today.powerJobsStarted)).toContain(pjFresh.id)
    expect(ids(d.today.cutsReported)).toContain(cutReported.id)
    expect(ids(d.attention.staleJobs)).toContain(pjStale.id)
    expect(ids(d.attention.staleJobs)).not.toContain(pjFresh.id)
    expect(ids(d.attention.staleCuts)).toEqual(expect.arrayContaining([cutStale.id]))
    expect(d.attention.staleCuts.length).toBeGreaterThanOrEqual(1)
    expect(Array.isArray(d.attention.silent)).toBe(true)
    expect(d.badge).toBe(d.pending.fibreCuts + d.pending.popReports + d.attention.staleJobs.length + d.attention.staleCuts.length + d.attention.silent.length)
  })
  it('area head: only their team; no approvals (admin decides); badge = stale items', async () => {
    const d = (await get(IDS.head)).body.data
    expect(d.pending).toBeNull()
    expect(d.attention.staleJobs.map((x) => x.id)).toEqual([pjStale.id])
    expect(d.attention.staleCuts.map((x) => x.id)).toEqual([cutStale.id])
    expect(d.today.powerJobsFinished).toHaveLength(1)
    expect(d.badge).toBe(2)
    const other = (await get(IDS.otherHead)).body.data
    expect(other.attention.staleJobs).toHaveLength(1)
    expect(other.today.cutsReported).toHaveLength(0)
  })
  it('the badge alone is a cheap call with the same number', async () => {
    const full = (await get(IDS.head)).body.data.badge
    expect((await get(IDS.head, '/badge')).body.data).toEqual({ count: full })
  })
})
