import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import request from 'supertest'
import jwt from 'jsonwebtoken'
import { createApp } from '../src/app.js'
import { env } from '../src/config/env.js'
import { prisma } from '../src/lib/prisma.js'
import { PortalError } from '../src/lib/network-alerts/portal-client.js'
import { createFlapsService } from '../src/modules/network-alerts/flaps.service.js'

// Flapping ONUs / MACs from the OLT portal, linked to our data (spec 2026-12-08-olt-flapping-design). ADMIN only.
// The service gets a fake portal; the route tests stop before the portal (401 / 403 / 400), so tests never call it.
const app = createApp()
const S = `flp-${Date.now()}`
const IDS = { admin: `${S}-admin`, tech: `${S}-tech` }
const ADMIN = { id: IDS.admin, role: 'ADMIN' }
const as = (id) => ['Authorization', `Bearer ${jwt.sign({ sub: id }, env.jwtSecret, { audience: 'staff', expiresIn: '1h' })}`]
const IP = `10.252.${(Date.now() % 200) + 20}.1`
const fx = {}

function fakePortal({ flaps = [], olts = [], fail = null } = {}) {
  const calls = { flaps: 0, olts: 0 }
  return {
    calls,
    client: {
      enabled: true,
      async listFlaps() {
        calls.flaps++
        if (fail) throw fail
        return flaps
      },
      async listOlts() {
        calls.olts++
        return olts
      },
    },
  }
}
const event = (data) => ({ time: new Date().toISOString(), onu_id: 41, onu_index: '0/1/3:12', olt_name: 'OLT-X', count: 2, severity: 'warning', ...data })

beforeAll(async () => {
  const user = (id, role) => prisma.user.create({ data: { id, name: id, email: `${id}@t.local`, passwordHash: 'x', role } })
  await user(IDS.admin, 'ADMIN')
  await user(IDS.tech, 'TECHNICIAN')
  fx.zone = await prisma.zone.create({ data: { name: `${S}-zone`, city: 'Test' } })
  fx.pop = await prisma.pop.create({ data: { name: `${S} POP`, latitude: 18.51, longitude: 73.81, zones: { connect: { id: fx.zone.id } } } })
  fx.olt = await prisma.olt.create({ data: { popId: fx.pop.id, name: `${S} OLT`, ponPortCount: 8, ipAddress: IP } })
  fx.bld = await prisma.building.create({
    data: { buildingName: `${S} Sargam`, formattedAddress: 'x', latitude: 18.52, longitude: 73.82, zoneId: fx.zone.id, createdById: IDS.admin },
  })
  fx.cust = await prisma.customer.create({ data: { buildingId: fx.bld.id, name: `${S} Ravi`, mobile: '9000000201', username: `${S}-ravi` } })
})

afterAll(async () => {
  await prisma.customer.deleteMany({ where: { username: { startsWith: S } } })
  await prisma.building.deleteMany({ where: { buildingName: { startsWith: S } } })
  await prisma.olt.deleteMany({ where: { name: { startsWith: S } } })
  await prisma.pop.deleteMany({ where: { name: { startsWith: S } } })
  await prisma.zone.deleteMany({ where: { name: { startsWith: S } } })
  await prisma.user.deleteMany({ where: { id: { in: Object.values(IDS) } } })
})

describe('flaps service', () => {
  it('links a flapping ONU to our customer, building, zone and POP', async () => {
    const p = fakePortal({ flaps: [event({ customer: `${S}-RAVI` })], olts: [{ id: 1, name: 'OLT-X', mgmtIp: IP }] })
    const d = await createFlapsService({ client: p.client }).list(ADMIN, { type: 'onu' })
    expect(d.type).toBe('onu')
    expect(typeof d.fetchedAt).toBe('string')
    expect(d.rows).toHaveLength(1)
    const r = d.rows[0]
    expect(r).toMatchObject({ key: 'onu:41', flaps: 2, username: `${S}-ravi` })
    expect(r.customer).toMatchObject({ id: fx.cust.id, name: `${S} Ravi` })
    expect(r.building).toMatchObject({ id: fx.bld.id, name: `${S} Sargam`, zone: fx.zone.name })
    expect(r.olt).toMatchObject({ id: fx.olt.id })
    expect(r.pop).toMatchObject({ id: fx.pop.id, name: `${S} POP` })
    expect(r.zones).toContain(fx.zone.name)
  })

  it('an OLT name the portal has twice links no POP', async () => {
    const olts = [
      { id: 1, name: 'OLT-X', mgmtIp: IP },
      { id: 2, name: 'OLT-X', mgmtIp: '10.0.0.9' },
    ]
    const p = fakePortal({ flaps: [event({ customer: `${S}-ravi` })], olts })
    const [r] = (await createFlapsService({ client: p.client }).list(ADMIN, { type: 'onu' })).rows
    expect(r.pop).toBeNull()
    expect(r.olt).toBeNull()
    expect(r.customer).toMatchObject({ id: fx.cust.id })
  })

  it('an unknown username stays unmatched but listed', async () => {
    const p = fakePortal({ flaps: [event({ customer: `Nobody-${S}` })], olts: [] })
    const [r] = (await createFlapsService({ client: p.client }).list(ADMIN, { type: 'onu' })).rows
    expect(r.customer).toBeNull()
    expect(r.building).toBeNull()
    expect(r.username).toBe(`nobody-${S}`)
  })

  it('a MAC flap links its OLT and POP only', async () => {
    const p = fakePortal({ flaps: [{ time: new Date().toISOString(), mac: 'AA:BB:CC:00:11:22', olt_name: 'OLT-X', count: 1 }], olts: [{ id: 1, name: 'OLT-X', mgmtIp: IP }] })
    const [r] = (await createFlapsService({ client: p.client }).list(ADMIN, { type: 'mac' })).rows
    expect(r).toMatchObject({ key: 'mac:aa:bb:cc:00:11:22', customer: null, building: null })
    expect(r.pop).toMatchObject({ id: fx.pop.id })
    expect(r.zones).toEqual([fx.zone.name])
  })

  it('answers from the cache for 60 s, then asks again', async () => {
    let t = Date.now()
    const p = fakePortal({ flaps: [], olts: [] })
    const svc = createFlapsService({ client: p.client, now: () => new Date(t) })
    await svc.list(ADMIN, { type: 'onu' })
    t += 59_000
    await svc.list(ADMIN, { type: 'onu' })
    expect(p.calls.flaps).toBe(1)
    t += 2_000
    await svc.list(ADMIN, { type: 'onu' })
    expect(p.calls.flaps).toBe(2)
  })

  it('a portal error is a 503 with no portal text', async () => {
    const p = fakePortal({ fail: new PortalError('OLT portal answered 500 …secret body…') })
    const err = await createFlapsService({ client: p.client })
      .list(ADMIN, { type: 'onu' })
      .catch((e) => e)
    expect(err.status).toBe(503)
    expect(err.message).toBe('OLT portal not reachable — try again')
  })

  it('only admins', async () => {
    const p = fakePortal()
    const err = await createFlapsService({ client: p.client })
      .list({ id: IDS.tech, role: 'TECHNICIAN' }, { type: 'onu' })
      .catch((e) => e)
    expect(err.status).toBe(403)
    expect(p.calls.flaps).toBe(0)
  })
})

describe('GET /network-alerts/flaps', () => {
  it('needs a sign-in, an admin, and a known type', async () => {
    expect((await request(app).get('/api/v1/network-alerts/flaps')).status).toBe(401)
    expect((await request(app).get('/api/v1/network-alerts/flaps').set(...as(IDS.tech))).status).toBe(403)
    expect((await request(app).get('/api/v1/network-alerts/flaps').query({ type: 'x' }).set(...as(IDS.admin))).status).toBe(400)
  })
})
