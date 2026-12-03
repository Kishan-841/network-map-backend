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
      'failRunning', 'failQueued', 'zonePicker', 'lastRunsByZone', 'listUsernames', 'listActiveInZone', 'listBuildingsForLookup']) {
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

  it('listRuns omits report; findRun includes it', async () => {
    const run = await repo.createRun({ zoneName: `${S}-lr`, dryRun: false, startedById: USER })
    await repo.updateRun(run.id, { report: { a: 1 } })
    const rows = await repo.listRuns(500)
    const mine = rows.find((r) => r.id === run.id)
    expect(mine).toBeTruthy()
    expect('report' in mine).toBe(false)
    expect((await repo.findRun(run.id)).report).toEqual({ a: 1 })
  })

  it('listActiveInZone excludes Deactive and other zones, keeps null/Active', async () => {
    const z = `${S}-LiveZone`
    const a = await cust('1', { networkZone: z, status: 'Active', username: `${S}-u1` })
    const b = await cust('2', { networkZone: z, status: null, username: `${S}-u2` })
    await cust('3', { networkZone: z, status: 'Deactive', username: `${S}-u3` })
    await cust('4', { networkZone: `${S}-other`, status: 'Active', username: `${S}-u4` })
    const rows = await repo.listActiveInZone(z.toLowerCase())
    expect(rows.map((r) => r.id).sort()).toEqual([a.id, b.id].sort())
    expect(rows[0].building.buildingName).toBe(building.buildingName)
    const found = await repo.listUsernames([`${S}-u1`, `${S}-nope`])
    expect(found).toHaveLength(1)
    expect(found[0].buildingId).toBe(building.id)
  })

  it('zonePicker merges Zone names and customer zones by folded name, keeping the Zone spelling', async () => {
    await cust('5', { networkZone: `${S.toUpperCase()}-zone`.replace('-', ' ') })
    await cust('6', { networkZone: `${S}-onlycustomer` })
    await cust('7', { networkZone: '   ' })
    const picker = await repo.zonePicker()
    const ours = picker.find((p) => p.name === `${S} Zone`)
    expect(ours).toMatchObject({ buildingCount: 1, customerCount: 1 })
    const fold = (v) => v.toLowerCase().replace(/[^a-z0-9]/g, '')
    expect(picker.filter((p) => fold(p.name) === fold(`${S} Zone`))).toHaveLength(1)
    const only = picker.find((p) => p.name === `${S}-onlycustomer`)
    expect(only).toMatchObject({ buildingCount: 0, customerCount: 1 })
    expect(picker.some((p) => p.name.trim() === '')).toBe(false)
    const idx = (n) => picker.findIndex((p) => p.name === n)
    const seeded = [`${S} Zone`, `${S}-onlycustomer`]
    const order = seeded.map(idx)
    expect(order.every((i) => i >= 0)).toBe(true)
    const expected = [...seeded].sort((x, y) => x.toLowerCase().localeCompare(y.toLowerCase()))
    expect(seeded.slice().sort((x, y) => idx(x) - idx(y))).toEqual(expected)
  })

  it('lastRunsByZone keeps the latest finished run per folded zone', async () => {
    const z = `${S} Last-Zone`
    const old = await repo.createRun({ zoneName: z, dryRun: false, startedById: USER })
    await repo.updateRun(old.id, { status: 'DONE', finishedAt: new Date(Date.now() - 60000) })
    const fresh = await repo.createRun({ zoneName: z.toUpperCase(), dryRun: true, startedById: USER })
    await repo.updateRun(fresh.id, { status: 'FAILED', finishedAt: new Date() })
    const queued = await repo.createRun({ zoneName: z, dryRun: false, startedById: USER })
    const map = await repo.lastRunsByZone()
    expect(map).toBeInstanceOf(Map)
    const key = z.toLowerCase().replace(/[^a-z0-9]/g, '')
    expect(map.get(key).id).toBe(fresh.id)
    await repo.updateRun(queued.id, { status: 'DONE' })
  })
})
