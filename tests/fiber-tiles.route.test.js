import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import request from 'supertest'
import jwt from 'jsonwebtoken'
import { createApp } from '../src/app.js'
import { env } from '../src/config/env.js'
import { prisma } from '../src/lib/prisma.js'
import { fiberRepository } from '../src/modules/fibers/fiber.repository.js'
import { tileCacheStats, tileFibers } from '../src/modules/fiber-tiles/fiber-tiles.service.js'

// Fibre map tiles (spec docs/superpowers/specs/2026-11-26-fibre-tiles-design.md).
const STAMP = Date.now()
const app = createApp()
const IDS = { surveyor: `ftl-surveyor-${STAMP}`, leader: `ftl-leader-${STAMP}`, gone: `ftl-gone-${STAMP}`, ro: `ftl-ro-${STAMP}` }
const bearer = (id) => ['Authorization', `Bearer ${jwt.sign({ sub: id }, env.jwtSecret, { audience: 'staff', expiresIn: '1h' })}`]
const F = {}
let Z1
let Z2
// z16 tile around 18.5, 73.5 — every test fibre below crosses it.
const T = { z: 16, x: 46148, y: 29339 }
const tileUrl = (token, { cores = 'all', z = T.z, x = T.x, y = T.y } = {}) =>
  `/api/v1/fiber-tiles/${z}/${x}/${y}.png?token=${encodeURIComponent(token)}&v=1&cores=${cores}`

async function fiber(name, zoneId, coreCount, points) {
  const f = await prisma.fiber.create({
    data: {
      name: `FTL-${STAMP}-${name}`,
      zoneId,
      coreCount,
      points: { create: points.map(([latitude, longitude], sequence) => ({ sequence, type: 'WAYPOINT', latitude, longitude })) },
    },
  })
  await fiberRepository.refreshBox(f.id)
  return f.id
}
const session = async (id) => (await request(app).get('/api/v1/fiber-tiles/session').set(...bearer(id))).body.data

beforeAll(async () => {
  ;[Z1, Z2] = await prisma.zone.findMany({ take: 2, orderBy: { name: 'asc' } })
  await prisma.user.createMany({
    data: [
      { id: IDS.surveyor, name: 'FTL surveyor', email: `${IDS.surveyor}@vitest.local`, passwordHash: 'x', role: 'SURVEYOR' },
      { id: IDS.leader, name: 'FTL leader', email: `${IDS.leader}@vitest.local`, passwordHash: 'x', role: 'TEAM_LEADER' },
      { id: IDS.gone, name: 'FTL gone', email: `${IDS.gone}@vitest.local`, passwordHash: 'x', role: 'SURVEYOR' },
      { id: IDS.ro, name: 'FTL read-only', email: `${IDS.ro}@vitest.local`, passwordHash: 'x', role: 'READ_ONLY' },
    ],
  })
  await prisma.user.update({ where: { id: IDS.surveyor }, data: { assignedZones: { connect: { id: Z1.id } } } })
  // Both cross the tile 18.5,73.5 diagonally.
  F.A = await fiber('A-z1-4core', Z1.id, 4, [[18.49, 73.49], [18.51, 73.51]])
  F.D = await fiber('D-z2-48core', Z2.id, 48, [[18.51, 73.49], [18.49, 73.51]])
  F.FAR = await fiber('FAR', Z1.id, 4, [[20.0, 76.0], [20.1, 76.1]])
})

afterAll(async () => {
  const ids = Object.values(F)
  await prisma.fiberPoint.deleteMany({ where: { fiberId: { in: ids } } })
  await prisma.fiber.deleteMany({ where: { id: { in: ids } } })
  await prisma.systemLog.deleteMany({ where: { userId: { in: Object.values(IDS) } } })
  await prisma.user.deleteMany({ where: { id: { in: Object.values(IDS) } } })
  await prisma.$disconnect()
})

describe('GET /fiber-tiles/session', () => {
  it('gives the coverage team a tiles-only token and the network version', async () => {
    const res = await request(app).get('/api/v1/fiber-tiles/session').set(...bearer('test-admin'))
    expect(res.status).toBe(200)
    expect(typeof res.body.data.token).toBe('string')
    expect(typeof res.body.data.version).toBe('string')
    expect(jwt.verify(res.body.data.token, env.jwtSecret, { audience: 'fiber-tiles' }).sub).toBe('test-admin')
  })
  it('needs a login, and team leaders (no fibres) are refused', async () => {
    expect((await request(app).get('/api/v1/fiber-tiles/session')).status).toBe(401)
    expect((await request(app).get('/api/v1/fiber-tiles/session').set(...bearer(IDS.leader))).status).toBe(403)
  })
  it('a tiles token is not a login', async () => {
    const { token } = await session('test-admin')
    const res = await request(app).get('/api/v1/fibers?search=x').set('Authorization', `Bearer ${token}`)
    expect(res.status).toBe(401)
  })
  it('the version changes when a fibre is edited', async () => {
    const before = (await session('test-admin')).version
    await prisma.fiber.update({ where: { id: F.FAR }, data: { notes: `edit ${Date.now()}` } })
    expect((await session('test-admin')).version).not.toBe(before)
  })
})

describe('GET /fiber-tiles/:z/:x/:y.png', () => {
  it('draws a PNG for a valid token, cacheable for good (the URL carries the version)', async () => {
    const { token } = await session('test-admin')
    const res = await request(app).get(tileUrl(token))
    expect(res.status).toBe(200)
    expect(res.headers['content-type']).toBe('image/png')
    expect(res.headers['cache-control']).toContain('immutable')
    expect(res.body.subarray(1, 4).toString()).toBe('PNG')
  })
  it('refuses a missing / wrong-audience token and a deactivated user', async () => {
    expect((await request(app).get(`/api/v1/fiber-tiles/${T.z}/${T.x}/${T.y}.png?cores=all`)).status).toBe(401)
    const staffToken = jwt.sign({ sub: 'test-admin' }, env.jwtSecret, { audience: 'staff', expiresIn: '1h' })
    expect((await request(app).get(tileUrl(staffToken))).status).toBe(401)
    const { token } = await session(IDS.gone)
    await prisma.user.update({ where: { id: IDS.gone }, data: { isActive: false } })
    expect((await request(app).get(tileUrl(token))).status).toBe(401)
  })
  it('refuses bad cores and zooms outside 11–20', async () => {
    const { token } = await session('test-admin')
    expect((await request(app).get(tileUrl(token, { cores: '7' }))).status).toBe(400)
    expect((await request(app).get(tileUrl(token, { z: 10, x: 0, y: 0 }))).status).toBe(400)
    expect((await request(app).get(tileUrl(token, { z: 21, x: 0, y: 0 }))).status).toBe(400)
  })
  it('a tile with fibres is bigger than an empty one', async () => {
    const { token } = await session('test-admin')
    const full = await request(app).get(tileUrl(token))
    const empty = await request(app).get(tileUrl(token, { x: T.x + 40 }))
    expect(empty.status).toBe(200)
    expect(full.body.length).toBeGreaterThan(empty.body.length)
  })
})

describe('the URL version cannot grow the cache (security review 26 Nov)', () => {
  it('the same tile with made-up v values is ONE cache entry', async () => {
    const { token } = await session('test-admin')
    const url = (v) => `/api/v1/fiber-tiles/${T.z}/${T.x}/${T.y}.png?token=${encodeURIComponent(token)}&v=${v}&cores=all`
    await request(app).get(url('first'))
    const before = tileCacheStats().entries
    for (const v of ['x1', 'x2', 'x3', 'x4']) expect((await request(app).get(url(v))).status).toBe(200)
    expect(tileCacheStats().entries).toBe(before)
  })
})

describe('what a tile may show (same rules as GET /fibers)', () => {
  const ours = (rows) => rows.map((r) => r.id).filter((id) => Object.values(F).includes(id)).sort()
  it('ADMIN: every fibre crossing the tile', async () => {
    expect(ours(await tileFibers({ id: 'test-admin', role: 'ADMIN', zoneIds: [] }, T, null))).toEqual([F.A, F.D].sort())
  })
  it("a surveyor: only their zone's fibres", async () => {
    expect(ours(await tileFibers({ id: IDS.surveyor, role: 'SURVEYOR', zoneIds: [Z1.id] }, T, null))).toEqual([F.A])
  })
  it('the core filter', async () => {
    expect(ours(await tileFibers({ id: 'test-admin', role: 'ADMIN', zoneIds: [] }, T, [48]))).toEqual([F.D])
  })
})

describe('READ_ONLY reads the admin tiles', () => {
  const bin = (r, cb) => { const c = []; r.on('data', (d) => c.push(d)); r.on('end', () => cb(null, Buffer.concat(c))) }
  it('gets a tile session, and its tile is byte-identical to the admin one', async () => {
    const ro = await session(IDS.ro)
    expect(typeof ro.token).toBe('string')
    const adm = await session('test-admin')
    const a = await request(app).get(tileUrl(adm.token)).buffer(true).parse(bin)
    const r = await request(app).get(tileUrl(ro.token)).buffer(true).parse(bin)
    expect(a.status).toBe(200)
    expect(r.status).toBe(200)
    expect(Buffer.compare(r.body, a.body)).toBe(0)
  })
})
