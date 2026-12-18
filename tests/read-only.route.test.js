import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import request from 'supertest'
import jwt from 'jsonwebtoken'
import { createApp } from '../src/app.js'
import { env } from '../src/config/env.js'
import { prisma } from '../src/lib/prisma.js'

// An ADMIN can create a READ_ONLY (view-only) login (spec 2026-12-18-read-only-role).
const app = createApp()
const S = `ro${Date.now()}`
const ADMIN = `${S}-admin`
const as = (id) => ['Authorization', `Bearer ${jwt.sign({ sub: id }, env.jwtSecret, { audience: 'staff', expiresIn: '1h' })}`]
let createdId

beforeAll(async () => {
  await prisma.user.create({ data: { id: ADMIN, name: ADMIN, email: `${ADMIN}@t.local`, passwordHash: 'x', role: 'ADMIN' } })
})
afterAll(async () => {
  await prisma.user.deleteMany({ where: { id: { in: [ADMIN, createdId].filter(Boolean) } } })
  await prisma.$disconnect()
})

describe('READ_ONLY role', () => {
  it('an admin can create a READ_ONLY user with no zones and no manager', async () => {
    const res = await request(app).post('/api/v1/users').set(...as(ADMIN))
      .send({ name: `${S} viewer`, email: `${S}-viewer@t.local`, password: 'Passw0rd!x', role: 'READ_ONLY' })
    expect(res.status).toBe(201)
    createdId = res.body.data.id
    const row = await prisma.user.findUnique({ where: { id: createdId }, include: { assignedZones: true } })
    expect(row.role).toBe('READ_ONLY')
    expect(row.assignedZones).toHaveLength(0)
    expect(row.managerId).toBeNull()
  })
})
