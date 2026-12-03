import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import request from 'supertest'
import jwt from 'jsonwebtoken'
import { createApp } from '../src/app.js'
import { env } from '../src/config/env.js'
import { prisma } from '../src/lib/prisma.js'
import { customerSyncRepository } from '../src/modules/customer-sync/customer-sync.repository.js'
import { createCustomerSyncService, setCustomerSyncServiceForTests } from '../src/modules/customer-sync/customer-sync.service.js'
import { ALL_ZONES } from '../src/modules/customer-sync/run-all-fetch.js'

// The whole-Synnefo pull's routes (spec 2026-12-03): ADMIN only; one '*' run at a time.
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
const make = (enabled) => createCustomerSyncService({ repo: customerSyncRepository, queue: fakeQueue, enabled })

beforeAll(async () => {
  for (const [k, role] of [['admin', 'ADMIN'], ['surveyor', 'SURVEYOR']]) {
    await prisma.user.create({ data: { id: IDS[k], name: k, email: `${IDS[k]}@t.local`, passwordHash: 'x', role } })
  }
  // An open '*' run left by a real fetch would be reused: start clean for this test's own runs.
  setCustomerSyncServiceForTests(make(true))
})

afterAll(async () => {
  setCustomerSyncServiceForTests(null)
  await prisma.customerSyncRun.deleteMany({ where: { startedById: { in: Object.values(IDS) } } })
  await prisma.systemLog.deleteMany({ where: { userId: { in: Object.values(IDS) } } }).catch(() => {})
  await prisma.user.deleteMany({ where: { id: { in: Object.values(IDS) } } })
})

const start = (who = ADMIN) => request(app).post('/api/v1/customer-sync/runs').set(who).send({})

describe('customer-sync routes', () => {
  it('SURVEYOR gets 403 on every route', async () => {
    expect((await start(SV)).status).toBe(403)
    expect((await request(app).get('/api/v1/customer-sync/runs').set(SV)).status).toBe(403)
    expect((await request(app).get('/api/v1/customer-sync/runs/x').set(SV)).status).toBe(403)
  })

  it('POST /runs queues one whole-Synnefo run, reuses it while open, kicks the queue', async () => {
    const before = kicks
    const a = await start()
    expect(a.status).toBe(202)
    expect(a.body.data.run).toMatchObject({ zoneName: ALL_ZONES, status: 'QUEUED', dryRun: false })
    const b = await start()
    expect(b.body.data.run.id).toBe(a.body.data.run.id)
    expect(kicks).toBe(before + 2)
    await prisma.customerSyncRun.update({ where: { id: a.body.data.run.id }, data: { status: 'DONE', finishedAt: new Date() } })
  })

  it('lists runs (newest first, no report) and 404s an unknown run', async () => {
    const list = await request(app).get('/api/v1/customer-sync/runs').set(ADMIN)
    expect(list.status).toBe(200)
    expect(list.body.data.runs[0]).not.toHaveProperty('report')
    expect((await request(app).get('/api/v1/customer-sync/runs/nope').set(ADMIN)).status).toBe(404)
  })

  it('disabled answers 503 SYNNEFO_DISABLED', async () => {
    setCustomerSyncServiceForTests(make(false))
    const res = await start()
    expect(res.status).toBe(503)
    expect(res.body.error.code).toBe('SYNNEFO_DISABLED')
    setCustomerSyncServiceForTests(make(true))
  })
})
