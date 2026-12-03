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
import { createPreviewStore } from '../src/modules/customer-sync/preview-store.js'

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
const store = createPreviewStore()
const links = new Map()
const pending = new Map()
const make = (enabled) =>
  createCustomerSyncService({
    repo: customerSyncRepository,
    queue: fakeQueue,
    enabled,
    getStore: () => store,
    applyFrom: links,
    pendingApply: pending,
  })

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

describe('POST /runs/:id/apply', () => {
  const apply = (id, who = ADMIN) => request(app).post(`/api/v1/customer-sync/runs/${id}/apply`).set(who).send()
  const seed = (data) =>
    prisma.customerSyncRun.create({ data: { zoneName: `${S}-ap`, status: 'DONE', dryRun: true, startedById: IDS.admin, ...data } })
  const held = (id) => store.put(id, { zoneName: `${S}-ap`, rows: [], breakdown: {}, report: {}, at: Date.now() })

  it('SURVEYOR gets 403', async () => {
    const p = await seed({})
    held(p.id)
    expect((await apply(p.id, SV)).status).toBe(403)
  })

  it('404 for an unknown run', async () => {
    expect((await apply('nope')).status).toBe(404)
  })

  it('409 NOT_A_PREVIEW for a real run or an unfinished preview', async () => {
    const real = await seed({ dryRun: false })
    const queued = await seed({ status: 'QUEUED' })
    for (const r of [real, queued]) {
      held(r.id)
      const res = await apply(r.id)
      expect(res.status).toBe(409)
      expect(res.body.error.code).toBe('NOT_A_PREVIEW')
    }
  })

  it('410 PREVIEW_EXPIRED when the rows are no longer held', async () => {
    const p = await seed({})
    const res = await apply(p.id)
    expect(res.status).toBe(410)
    expect(res.body.error).toEqual({ code: 'PREVIEW_EXPIRED', message: 'This preview has expired — fetch again' })
  })

  it('202 creates a real run, records the link, kicks, audits; a second call reuses it', async () => {
    const p = await seed({})
    held(p.id)
    const before = kicks
    const res = await apply(p.id)
    expect(res.status).toBe(202)
    const run = res.body.data.runs[0]
    expect(run).toMatchObject({ zoneName: `${S}-ap`, dryRun: false, status: 'QUEUED', startedById: IDS.admin })
    expect(links.get(run.id)).toBe(p.id)
    // Rows are claimed now, out of the store's TTL/eviction.
    expect(pending.get(run.id)?.previewRunId).toBe(p.id)
    expect(store.has(p.id)).toBe(false)
    expect(kicks).toBe(before + 1)

    const again = await apply(p.id)
    expect(again.status).toBe(200)
    expect(again.body.data.runs[0].id).toBe(run.id)
    expect(kicks).toBe(before + 1)

    // Still reused once the run is DONE.
    await prisma.customerSyncRun.update({ where: { id: run.id }, data: { status: 'DONE' } })
    expect((await apply(p.id)).body.data.runs[0].id).toBe(run.id)

    await new Promise((r) => setTimeout(r, 100))
    const logs = await prisma.systemLog.findMany({
      where: { userId: IDS.admin, module: 'CustomerSync', action: 'Start', recordId: run.id },
    })
    // The two reuses (200) are not logged.
    expect(logs).toHaveLength(1)
    const log = logs[0]
    expect(log?.newValue).toEqual({ zoneNames: [`${S}-ap`], dryRun: false, fromPreview: p.id })
  })

  it('a FAILED apply run is not reused', async () => {
    const p = await seed({})
    const failed = await seed({ dryRun: false, status: 'FAILED' })
    links.set(failed.id, p.id)
    held(p.id)
    const res = await apply(p.id)
    expect(res.status).toBe(202)
    expect(res.body.data.runs[0].id).not.toBe(failed.id)
  })
})
