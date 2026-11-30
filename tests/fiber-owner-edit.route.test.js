import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import request from 'supertest'
import jwt from 'jsonwebtoken'
import { createApp } from '../src/app.js'
import { env } from '../src/config/env.js'
import { prisma } from '../src/lib/prisma.js'

// Owner, 30 Nov 2026: a fibre is edited (or deleted) only by whoever created it, or an admin.
const app = createApp()
const S = `fown-${Date.now()}`
const IDS = { admin: `${S}-admin`, head: `${S}-head`, head2: `${S}-head2`, mgr: `${S}-mgr` }
const as = (id) => ['Authorization', `Bearer ${jwt.sign({ sub: id }, env.jwtSecret, { audience: 'staff', expiresIn: '1h' })}`]
const patch = (who, id, body) => request(app).patch(`/api/v1/fibers/${id}`).set(...as(who)).send(body)
let z1, mine, theirs, legacy

beforeAll(async () => {
  z1 = await prisma.zone.create({ data: { name: `${S}-z1`, city: 'Test' } })
  const user = (id, role, extra = {}) => prisma.user.create({ data: { id, name: id, email: `${id}@t.local`, passwordHash: 'x', role, assignedZones: { connect: { id: z1.id } }, ...extra } })
  await user(IDS.admin, 'ADMIN')
  await user(IDS.head, 'AREA_HEAD')
  await user(IDS.head2, 'AREA_HEAD')
  await user(IDS.mgr, 'MANAGER', { canManageFiber: true })
  mine = await prisma.fiber.create({ data: { name: `${S}-mine`, coreCount: 6, zoneId: z1.id, createdById: IDS.head } })
  theirs = await prisma.fiber.create({ data: { name: `${S}-theirs`, coreCount: 6, zoneId: z1.id, createdById: IDS.head2 } })
  legacy = await prisma.fiber.create({ data: { name: `${S}-legacy`, coreCount: 6, zoneId: z1.id } })
})

afterAll(async () => {
  await prisma.fiber.deleteMany({ where: { zoneId: z1.id } })
  await prisma.systemLog.deleteMany({ where: { userId: { in: Object.values(IDS) } } })
  await prisma.user.deleteMany({ where: { id: { in: Object.values(IDS) } } })
  await prisma.zone.deleteMany({ where: { id: z1.id } })
  await prisma.$disconnect()
})

describe('who may edit a fibre', () => {
  it('its creator may', async () => {
    expect((await patch(IDS.head, mine.id, { notes: 'mine' })).status).toBe(200)
  })
  it('someone else in the same zone may not — even with fibre access', async () => {
    const res = await patch(IDS.head, theirs.id, { notes: 'not mine' })
    expect(res.status).toBe(403)
    expect(res.body.error.message).toMatch(/created/i)
    expect((await patch(IDS.mgr, theirs.id, { notes: 'not mine' })).status).toBe(403)
  })
  it('a fibre with no recorded creator: admin only', async () => {
    expect((await patch(IDS.head, legacy.id, { notes: 'x' })).status).toBe(403)
    expect((await patch(IDS.admin, legacy.id, { notes: 'x' })).status).toBe(200)
  })
  it('the admin may edit any', async () => {
    expect((await patch(IDS.admin, theirs.id, { notes: 'admin' })).status).toBe(200)
  })
  it('delete follows the same rule', async () => {
    expect((await request(app).delete(`/api/v1/fibers/${theirs.id}`).set(...as(IDS.head))).status).toBe(403)
  })
})
