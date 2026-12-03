import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import request from 'supertest'
import jwt from 'jsonwebtoken'
import { createApp } from '../src/app.js'
import { env } from '../src/config/env.js'
import { prisma } from '../src/lib/prisma.js'

// Technicians & area heads, part 1 (spec docs/superpowers/specs/2026-11-27-technicians-01-roles-design.md).
const STAMP = Date.now()
const app = createApp()
const bearer = (id) => ['Authorization', `Bearer ${jwt.sign({ sub: id }, env.jwtSecret, { audience: 'staff', expiresIn: '1h' })}`]
const admin = bearer('test-admin')
const email = (k) => `tech-${k}-${STAMP}@vitest.local`
const PASSWORD = 'secret123'
let Z1
let Z2
const made = []

async function create(body, as = admin) {
  const res = await request(app).post('/api/v1/users').set(...as).send({ password: PASSWORD, name: body.email, ...body })
  if (res.status === 201) made.push(res.body.data.id)
  return res
}

beforeAll(async () => {
  ;[Z1, Z2] = await prisma.zone.findMany({ take: 2, orderBy: { name: 'asc' } })
})

afterAll(async () => {
  await prisma.systemLog.deleteMany({ where: { userId: { in: made } } })
  // Technicians first: they point at area heads.
  await prisma.user.deleteMany({ where: { id: { in: made }, role: 'TECHNICIAN' } })
  await prisma.user.deleteMany({ where: { id: { in: made } } })
  await prisma.$disconnect()
})

describe('creating area heads and technicians', () => {
  let head
  it('an admin creates an AREA_HEAD with zones', async () => {
    const res = await create({ email: email('head'), role: 'AREA_HEAD', zoneIds: [Z1.id] })
    expect(res.status).toBe(201)
    head = res.body.data
    const stored = await prisma.user.findUnique({ where: { id: head.id }, include: { assignedZones: true } })
    expect(stored.assignedZones.map((z) => z.id)).toEqual([Z1.id])
  })
  it('a TECHNICIAN needs an area head', async () => {
    const res = await create({ email: email('orphan'), role: 'TECHNICIAN', zoneIds: [Z1.id] })
    expect(res.status).toBe(400)
  })
  it('the area head must really be an AREA_HEAD', async () => {
    const res = await create({ email: email('wrong'), role: 'TECHNICIAN', zoneIds: [Z1.id], managerId: 'test-admin' })
    expect(res.status).toBe(400)
  })
  it('a TECHNICIAN with zones and an area head is created and linked', async () => {
    const res = await create({ email: email('tech'), role: 'TECHNICIAN', zoneIds: [Z1.id, Z2.id], managerId: head.id })
    expect(res.status).toBe(201)
    const stored = await prisma.user.findUnique({ where: { id: res.body.data.id }, include: { assignedZones: true } })
    expect(stored.managerId).toBe(head.id)
    expect(stored.assignedZones.map((z) => z.id).sort()).toEqual([Z1.id, Z2.id].sort())
  })
  it("an area head's user list is their own technicians only", async () => {
    const other = await create({ email: email('head2'), role: 'AREA_HEAD', zoneIds: [Z2.id] })
    await create({ email: email('tech2'), role: 'TECHNICIAN', zoneIds: [Z2.id], managerId: other.body.data.id })
    const res = await request(app).get('/api/v1/users').set(...bearer(head.id))
    expect(res.status).toBe(200)
    const rows = res.body.data.items ?? res.body.data
    expect(rows.map((u) => u.email)).toEqual([email('tech')])
  })
  it('a technician cannot list or create users', async () => {
    const techId = (await prisma.user.findUnique({ where: { email: email('tech') } })).id
    expect((await request(app).get('/api/v1/users').set(...bearer(techId))).status).toBe(403)
    expect((await create({ email: email('x'), role: 'TECHNICIAN', managerId: head.id }, bearer(techId))).status).toBe(403)
  })
  it("an area head with technicians can't change role until they are moved", async () => {
    const res = await request(app).patch(`/api/v1/users/${head.id}`).set(...admin).send({ role: 'SURVEYOR' })
    expect(res.status).toBe(400)
    expect(res.body.error.message).toMatch(/technician/i)
    expect((await prisma.user.findUnique({ where: { id: head.id } })).role).toBe('AREA_HEAD')
  })
  it('a technician moved to SURVEYOR loses the area-head link', async () => {
    const t = await prisma.user.findUnique({ where: { email: email('tech') } })
    const res = await request(app).patch(`/api/v1/users/${t.id}`).set(...admin).send({ role: 'SURVEYOR' })
    expect(res.status).toBe(200)
    expect((await prisma.user.findUnique({ where: { id: t.id } })).managerId).toBe(null)
  })
})
