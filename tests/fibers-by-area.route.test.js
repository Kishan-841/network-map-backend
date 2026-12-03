import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import request from 'supertest'
import jwt from 'jsonwebtoken'
import { createApp } from '../src/app.js'
import { env } from '../src/config/env.js'
import { prisma } from '../src/lib/prisma.js'
import { fiberRepository } from '../src/modules/fibers/fiber.repository.js'

// GET /fibers?bbox= | ?zoneId= | ?search= (spec 2026-11-06 fibres-by-area).
const STAMP = Date.now()
const app = createApp()
const IDS = { surveyor: `fba-surveyor-${STAMP}` }
const token = (id) => ['Authorization', `Bearer ${jwt.sign({ sub: id, role: 'IGNORED' }, env.jwtSecret, { audience: 'staff', expiresIn: '1h' })}`]
const admin = token('test-admin')
const surveyor = token(IDS.surveyor)
const F = {}
let Z1
let Z2
const BOX = '73.45,18.45,73.55,18.55'
const ours = (rows) => rows.map((r) => r.id).filter((id) => Object.values(F).includes(id))

async function fiber(name, zoneId, points) {
  const f = await prisma.fiber.create({
    data: {
      name: `FBA-${STAMP}-${name}`,
      zoneId,
      coreCount: 4,
      points: { create: points.map(([latitude, longitude], sequence) => ({ sequence, type: 'WAYPOINT', latitude, longitude })) },
    },
  })
  await fiberRepository.refreshBox(f.id)
  return f.id
}

beforeAll(async () => {
  ;[Z1, Z2] = await prisma.zone.findMany({ take: 2, orderBy: { name: 'asc' } })
  await prisma.user.create({
    data: { id: IDS.surveyor, name: 'FBA surveyor', email: `${IDS.surveyor}@vitest.local`, passwordHash: 'x', role: 'SURVEYOR', assignedZones: { connect: { id: Z1.id } } },
  })
  F.A = await fiber('A-inside', Z1.id, [[18.5, 73.5], [18.51, 73.51]])
  F.C = await fiber('C-crosses', Z1.id, [[18.0, 73.0], [19.0, 74.0]]) // no point inside the box
  F.B = await fiber('B-outside', Z1.id, [[20.0, 76.0], [20.1, 76.1]])
  F.D = await fiber('D-other-zone', Z2.id, [[18.52, 73.52], [18.53, 73.53]])
})

afterAll(async () => {
  const ids = Object.values(F)
  await prisma.fiberPoint.deleteMany({ where: { fiberId: { in: ids } } })
  await prisma.fiber.deleteMany({ where: { id: { in: ids } } })
  await prisma.systemLog.deleteMany({ where: { userId: IDS.surveyor } })
  await prisma.user.deleteMany({ where: { id: IDS.surveyor } })
  await prisma.$disconnect()
})

describe('GET /fibers?bbox=', () => {
  it('returns fibres inside or crossing the area, not those outside', async () => {
    const res = await request(app).get(`/api/v1/fibers?bbox=${BOX}`).set(...admin)
    expect(res.status).toBe(200)
    expect(ours(res.body.data).sort()).toEqual([F.A, F.C, F.D].sort())
    const a = res.body.data.find((r) => r.id === F.A)
    expect(a.points).toHaveLength(2) // the list shape, points included
  })

  it('keeps a surveyor to their own zone', async () => {
    const res = await request(app).get(`/api/v1/fibers?bbox=${BOX}`).set(...surveyor)
    expect(res.status).toBe(200)
    expect(ours(res.body.data).sort()).toEqual([F.A, F.C].sort())
  })

  it('refuses a malformed area', async () => {
    for (const bad of ['1,2,3', 'a,b,c,d', '73.55,18.45,73.45,18.55', '73.45,18.55,73.55,18.45']) {
      expect((await request(app).get(`/api/v1/fibers?bbox=${bad}`).set(...admin)).status).toBe(400)
    }
  })
})

describe('GET /fibers?zoneId=', () => {
  it('returns that zone’s fibres', async () => {
    const res = await request(app).get(`/api/v1/fibers?zoneId=${Z2.id}`).set(...admin)
    expect(ours(res.body.data)).toEqual([F.D])
  })

  it('cannot widen a surveyor’s scope', async () => {
    const res = await request(app).get(`/api/v1/fibers?zoneId=${Z2.id}`).set(...surveyor)
    expect(res.status).toBe(200)
    expect(ours(res.body.data)).toEqual([])
  })
})

describe('GET /fibers?search=', () => {
  it('matches the fibre name, with the slim row shape', async () => {
    const res = await request(app).get(`/api/v1/fibers?search=FBA-${STAMP}-a-ins`).set(...admin)
    expect(res.status).toBe(200)
    expect(res.body.data.map((r) => r.id)).toEqual([F.A])
    expect(Object.keys(res.body.data[0]).sort()).toEqual(['coreCount', 'id', 'name', 'start', 'zone'])
    expect(res.body.data[0].start).toEqual({ latitude: 18.5, longitude: 73.5 })
  })

  it('matches the zone name', async () => {
    const res = await request(app).get(`/api/v1/fibers?search=${encodeURIComponent(Z2.name)}&limit=50`).set(...admin)
    expect(res.body.data.map((r) => r.id)).toContain(F.D)
  })

  it('respects the limit', async () => {
    const res = await request(app).get(`/api/v1/fibers?search=FBA-${STAMP}&limit=2`).set(...admin)
    expect(res.body.data).toHaveLength(2)
  })

  it('with no text lists the most recently changed fibres first', async () => {
    await prisma.fiber.update({ where: { id: F.B }, data: { coreCount: 6 } }) // newest change
    const res = await request(app).get('/api/v1/fibers?search=&limit=1').set(...admin)
    expect(res.body.data.map((r) => r.id)).toEqual([F.B])
  })

  it('keeps a surveyor to their own zone', async () => {
    const res = await request(app).get(`/api/v1/fibers?search=FBA-${STAMP}`).set(...surveyor)
    expect(res.body.data.map((r) => r.id).sort()).toEqual([F.A, F.B, F.C].sort())
  })
})
