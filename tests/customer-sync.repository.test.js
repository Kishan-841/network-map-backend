import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { prisma } from '../src/lib/prisma.js'
import { customerSyncRepository as repo } from '../src/modules/customer-sync/customer-sync.repository.js'

const S = `csync-${Date.now()}`
const USER = `${S}-u`
let zone, building

beforeAll(async () => {
  await prisma.user.create({ data: { id: USER, name: 'U', email: `${USER}@t.local`, passwordHash: 'x', role: 'ADMIN' } })
  zone = await prisma.zone.create({ data: { name: `${S} Zone`, city: 'Test' } })
  building = await prisma.building.create({
    data: { buildingName: `${S} Tower`, formattedAddress: 'x', latitude: 18.5, longitude: 73.8, zoneId: zone.id, createdById: USER },
  })
})

afterAll(async () => {
  await prisma.customerSyncRun.deleteMany({ where: { zoneName: { startsWith: S, mode: 'insensitive' } } })
  await prisma.customer.deleteMany({ where: { buildingId: building.id } })
  await prisma.building.deleteMany({ where: { id: building.id } })
  await prisma.user.deleteMany({ where: { id: USER } })
  await prisma.zone.delete({ where: { id: zone.id } })
})

const cust = (n, extra = {}) =>
  prisma.customer.create({ data: { buildingId: building.id, name: `${S}-c${n}`, mobile: `9900${n}`, ...extra } })

describe('customerSyncRepository', () => {
  it('has every method the service, job and queue fakes use', () => {
    for (const m of ['createRun', 'findOpenRun', 'nextQueued', 'updateRun', 'findRun', 'listRuns',
      'failRunning', 'failQueued', 'failLegacyQueued', 'forgetScopeCache', 'listBuildingsForLookup', 'listCustomersForSync', 'createCustomers', 'updateCustomers',
      'setBuildingsIfNone', 'listForDelete', 'deleteCustomers']) {
      expect(typeof repo[m], m).toBe('function')
    }
  })

  it('createRun queues; findOpenRun matches zone case-insensitively and dryRun exactly', async () => {
    const z = `${S}-open`
    const run = await repo.createRun({ zoneName: z, dryRun: false, startedById: USER })
    expect(run.status).toBe('QUEUED')
    expect((await repo.findOpenRun(z.toUpperCase(), false))?.id).toBe(run.id)
    expect(await repo.findOpenRun(z, true)).toBeNull()
    await repo.updateRun(run.id, { status: 'DONE' })
    expect(await repo.findOpenRun(z, false)).toBeNull()
  })

  it('nextQueued returns the oldest QUEUED run', async () => {
    const z = `${S}-q`
    const a = await repo.createRun({ zoneName: `${z}a`, dryRun: false, startedById: USER })
    await new Promise((r) => setTimeout(r, 5))
    const b = await repo.createRun({ zoneName: `${z}b`, dryRun: false, startedById: USER })
    // Older QUEUED rows from elsewhere may exist; ours must never jump ahead of a.
    const first = await repo.nextQueued()
    expect(first.createdAt.getTime()).toBeLessThanOrEqual(a.createdAt.getTime())
    await repo.updateRun(a.id, { status: 'DONE' })
    const second = await repo.nextQueued()
    expect(second?.id).not.toBe(a.id)
    if (second) expect(second.createdAt.getTime()).toBeLessThanOrEqual(b.createdAt.getTime())
    await repo.updateRun(b.id, { status: 'DONE' })
  })

  it('failRunning flips RUNNING to FAILED with finishedAt', async () => {
    const run = await repo.createRun({ zoneName: `${S}-fr`, dryRun: false, startedById: USER })
    await repo.updateRun(run.id, { status: 'RUNNING' })
    const n = await repo.failRunning('Server restarted')
    expect(n).toBeGreaterThanOrEqual(1)
    const after = await repo.findRun(run.id)
    expect(after.status).toBe('FAILED')
    expect(after.error).toBe('Server restarted')
    expect(after.finishedAt).toBeInstanceOf(Date)
  })

  // Final review #5: the job now runs every run as a whole live pull — a per-zone run or a preview still queued from
  // before the deploy must never start as one (it would delete).
  it('failLegacyQueued fails queued per-zone or dry runs, never a queued whole pull', async () => {
    const zoneRun = await repo.createRun({ zoneName: `${S} Old`, dryRun: false, startedById: null })
    const preview = await repo.createRun({ zoneName: `${S} Preview`, dryRun: true, startedById: null })
    const whole = await repo.createRun({ zoneName: '*', dryRun: false, startedById: null })
    try {
      await repo.failLegacyQueued('Old kind of run')
      const by = async (id) => (await prisma.customerSyncRun.findUnique({ where: { id } })).status
      expect([await by(zoneRun.id), await by(preview.id), await by(whole.id)]).toEqual(['FAILED', 'FAILED', 'QUEUED'])
    } finally {
      await prisma.customerSyncRun.delete({ where: { id: whole.id } })
    }
  })

  it('listRuns omits report; findRun includes it', async () => {
    const run = await repo.createRun({ zoneName: `${S}-lr`, dryRun: false, startedById: USER })
    await repo.updateRun(run.id, { report: { a: 1 } })
    const rows = await repo.listRuns(500)
    const mine = rows.find((r) => r.id === run.id)
    expect(mine).toBeTruthy()
    expect('report' in mine).toBe(false)
    expect((await repo.findRun(run.id)).report).toEqual({ a: 1 })
  })
})
