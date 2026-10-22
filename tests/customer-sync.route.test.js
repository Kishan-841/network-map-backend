import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import request from 'supertest'
import jwt from 'jsonwebtoken'
import { createApp } from '../src/app.js'
import { env } from '../src/config/env.js'
import { prisma } from '../src/lib/prisma.js'
import { customerSyncRepository } from '../src/modules/customer-sync/customer-sync.repository.js'
import {
  createCustomerSyncService,
  setCustomerSyncServiceForTests,
} from '../src/modules/customer-sync/customer-sync.service.js'

const app = createApp()
const S = `csr-${Date.now()}`
const auth = (id, role) => ({
  Authorization: `Bearer ${jwt.sign({ sub: id, role }, env.jwtSecret, { audience: 'staff', expiresIn: '1h' })}`,
})
const IDS = { admin: `${S}-admin`, surveyor: `${S}-sv` }
const ADMIN = auth(IDS.admin, 'ADMIN')
const SV = auth(IDS.surveyor, 'SURVEYOR')
let kicks = 0
const fakeQueue = { kick: () => { kicks++ }, recoverOnBoot: async () => 0, stop() {} }
const make = (enabled) =>
  createCustomerSyncService({ repo: customerSyncRepository, queue: fakeQueue, enabled })

beforeAll(async () => {
  for (const [k, role] of [['admin', 'ADMIN'], ['surveyor', 'SURVEYOR']]) {
    await prisma.user.create({ data: { id: IDS[k], name: k, email: `${IDS[k]}@t.local`, passwordHash: 'x', role } })
  }
  setCustomerSyncServiceForTests(make(true))
})

afterAll(async () => {
  setCustomerSyncServiceForTests(null)
  await prisma.customerSyncRun.deleteMany({ where: { zoneName: { startsWith: S, mode: 'insensitive' } } })
  await prisma.systemLog.deleteMany({ where: { userId: { in: Object.values(IDS) } } }).catch(() => {})
  await prisma.user.deleteMany({ where: { id: { in: Object.values(IDS) } } })
})

const start = (body, who = ADMIN) => request(app).post('/api/v1/customer-sync/runs').set(who).send(body)

describe('customer-sync routes', () => {
  it('SURVEYOR gets 403 on every route', async () => {
    expect((await request(app).get('/api/v1/customer-sync/zones').set(SV)).status).toBe(403)
    expect((await start({ zoneNames: [`${S}-a`] }, SV)).status).toBe(403)
    expect((await request(app).get('/api/v1/customer-sync/runs').set(SV)).status).toBe(403)
    expect((await request(app).get('/api/v1/customer-sync/runs/x').set(SV)).status).toBe(403)
  })

  it('POST /runs queues, reuses an open run, splits by dryRun, dedupes names, kicks', async () => {
    const before = kicks
    const a = await start({ zoneNames: [`${S}-Alpha`, `  ${S}-ALPHA `] })
    expect(a.status).toBe(202)
    expect(a.body.data.runs).toHaveLength(1)
    expect(a.body.data.runs[0].status).toBe('QUEUED')
    expect(kicks).toBeGreaterThan(before)
    const b = await start({ zoneNames: [`${S}-alpha`] })
    expect(b.body.data.runs[0].id).toBe(a.body.data.runs[0].id)
    const c = await start({ zoneNames: [`${S}-alpha`], dryRun: true })
    expect(c.body.data.runs[0].id).not.toBe(a.body.data.runs[0].id)
  })

  it('concurrent POSTs for one zone share one run', async () => {
    const [x, y] = await Promise.all([start({ zoneNames: [`${S}-race`] }), start({ zoneNames: [`${S}-race`] })])
    expect(x.body.data.runs[0].id).toBe(y.body.data.runs[0].id)
  })

  it('rejects an empty zone list', async () => {
    expect((await start({ zoneNames: [] })).status).toBe(400)
  })

  it('a non-array zoneNames is a 400 and does not crash the audit hook', async () => {
    expect((await start({ zoneNames: 'abc' })).status).toBe(400)
    expect((await start({ zoneNames: 5 })).status).toBe(400)
    await new Promise((r) => setTimeout(r, 50))
    expect((await start({ zoneNames: [`${S}-after`] })).status).toBe(202)
  })

  it('lists runs and 404s an unknown run', async () => {
    const list = await request(app).get('/api/v1/customer-sync/runs?limit=5').set(ADMIN)
    expect(list.status).toBe(200)
    expect(Array.isArray(list.body.data.runs)).toBe(true)
    expect((await request(app).get('/api/v1/customer-sync/runs/nope').set(ADMIN)).status).toBe(404)
  })

  it('GET /zones returns the picker with lastRun', async () => {
    const res = await request(app).get('/api/v1/customer-sync/zones').set(ADMIN)
    expect(res.status).toBe(200)
    expect(Array.isArray(res.body.data)).toBe(true)
  })

  it('disabled answers 503 SYNNEFO_DISABLED', async () => {
    setCustomerSyncServiceForTests(make(false))
    const res = await start({ zoneNames: [`${S}-off`] })
    setCustomerSyncServiceForTests(make(true))
    expect(res.status).toBe(503)
    expect(res.body.error.code).toBe('SYNNEFO_DISABLED')
  })
})
