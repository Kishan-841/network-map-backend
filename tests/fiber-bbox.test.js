import { describe, it, expect, afterAll } from 'vitest'
import request from 'supertest'
import jwt from 'jsonwebtoken'
import { createApp } from '../src/app.js'
import { env } from '../src/config/env.js'
import { prisma } from '../src/lib/prisma.js'
import { fiberRepository } from '../src/modules/fibers/fiber.repository.js'

// Every fibre stores the box its points cover (minLat/maxLat/minLng/maxLng),
// so "fibres crossing this area" is one indexed query (spec 2026-11-06
// fibres-by-area). Every path that writes points must keep it current.
const app = createApp()
const manager = ['Authorization', `Bearer ${jwt.sign({ sub: 'test-fiber-manager', role: 'MANAGER' }, env.jwtSecret, { audience: 'staff', expiresIn: '1h' })}`]
const created = { fibers: [], pops: [] }
const zoneId = async () => (await prisma.zone.findFirst()).id
const boxOf = async (id) =>
  prisma.fiber.findUnique({ where: { id }, select: { minLat: true, maxLat: true, minLng: true, maxLng: true } })

afterAll(async () => {
  for (const id of created.fibers) await request(app).delete(`/api/v1/fibers/${id}`).set(...manager)
  for (const id of created.pops) await request(app).delete(`/api/v1/pops/${id}`).set(...manager)
  await prisma.$disconnect()
})

async function makeFiber(points) {
  const res = await request(app).post('/api/v1/fibers').set(...manager).send({ zoneId: await zoneId(), coreCount: 4, points })
  expect(res.status).toBe(201)
  created.fibers.push(res.body.data.id)
  return res.body.data
}

describe('fibre bounding box', () => {
  it('is set when a fibre is created', async () => {
    const fiber = await makeFiber([
      { type: 'WAYPOINT', latitude: 18.5, longitude: 73.8 },
      { type: 'WAYPOINT', latitude: 18.6, longitude: 73.9 },
    ])
    expect(await boxOf(fiber.id)).toEqual({ minLat: 18.5, maxLat: 18.6, minLng: 73.8, maxLng: 73.9 })
  })

  it('follows a points edit', async () => {
    const fiber = await makeFiber([
      { type: 'WAYPOINT', latitude: 18.5, longitude: 73.8 },
      { type: 'WAYPOINT', latitude: 18.6, longitude: 73.9 },
    ])
    const res = await request(app)
      .patch(`/api/v1/fibers/${fiber.id}`)
      .set(...manager)
      .send({ points: [
        { type: 'WAYPOINT', latitude: 18.1, longitude: 73.2 },
        { type: 'WAYPOINT', latitude: 18.3, longitude: 73.1 },
        { type: 'WAYPOINT', latitude: 18.2, longitude: 73.4 },
      ] })
    expect(res.status).toBe(200)
    expect(await boxOf(fiber.id)).toEqual({ minLat: 18.1, maxLat: 18.3, minLng: 73.1, maxLng: 73.4 })
  })

  it('follows a closure the fibre passes through when the closure moves', async () => {
    const fiber = await makeFiber([
      { type: 'WAYPOINT', latitude: 18.5, longitude: 73.8 },
      { type: 'CLOSURE', newClosure: { kind: 'Compass' }, latitude: 18.51, longitude: 73.81 },
    ])
    const closureId = fiber.points[1].closureId
    const moved = await request(app).patch(`/api/v1/closures/${closureId}`).set(...manager).send({ latitude: 18.9, longitude: 74.2 })
    expect(moved.status).toBe(200)
    expect(await boxOf(fiber.id)).toEqual({ minLat: 18.5, maxLat: 18.9, minLng: 73.8, maxLng: 74.2 })
  })

  it('follows a POP the fibre starts at when the POP moves', async () => {
    const pop = await request(app).post('/api/v1/pops').set(...manager).send({ zoneId: await zoneId(), name: `POP-BBOX-${Date.now()}`, latitude: 18.6, longitude: 73.9 })
    expect(pop.status).toBe(201)
    created.pops.push(pop.body.data.id)
    const fiber = await makeFiber([
      { type: 'POP', popId: pop.body.data.id, latitude: 18.6, longitude: 73.9 },
      { type: 'WAYPOINT', latitude: 18.61, longitude: 73.91 },
    ])
    const moved = await request(app).patch(`/api/v1/pops/${pop.body.data.id}`).set(...manager).send({ latitude: 18.2, longitude: 73.5 })
    expect(moved.status).toBe(200)
    expect(await boxOf(fiber.id)).toEqual({ minLat: 18.2, maxLat: 18.61, minLng: 73.5, maxLng: 73.91 })
  })

  it('is empty for a fibre with no points', async () => {
    const fiber = await makeFiber([
      { type: 'WAYPOINT', latitude: 18.5, longitude: 73.8 },
      { type: 'WAYPOINT', latitude: 18.6, longitude: 73.9 },
    ])
    await prisma.fiberSegment.deleteMany({ where: { fiberId: fiber.id } })
    await prisma.fiberPoint.deleteMany({ where: { fiberId: fiber.id } })
    await fiberRepository.refreshBox(fiber.id)
    expect(await boxOf(fiber.id)).toEqual({ minLat: null, maxLat: null, minLng: null, maxLng: null })
  })
})
