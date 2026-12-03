import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { prisma } from '../src/lib/prisma.js'
import { customerSyncRepository } from '../src/modules/customer-sync/customer-sync.repository.js'
import { runAllFetch, ALL_ZONES, deleteCap } from '../src/modules/customer-sync/run-all-fetch.js'

// The whole-Synnefo pull (spec 2026-12-03-synnefo-all-customers). Fake Synnefo, real DB; every test deletes only inside
// its own `deleteScope` (production passes {}).
const RUN = `caf${Date.now()}`
let zone, user, tower, other
let n = 0
// Only the runs this file made: a real pull may be running against the same dev DB.
const madeRuns = []

const grid = (p, username, extra = {}) => ({
  'Sr.no': String(++n),
  Username: `${p}-${username}`,
  Name: `Name ${username}`,
  'Mobile No': '919800000000',
  'Zone Name': zone.name,
  'Building Name': '',
  Status: 'Active',
  'Plan Name': 'PLAN-A',
  ...extra,
})

/** pages: rows split 25 a page; `totals` overrides the total a page reports. */
function fakeClient(rows, { totals = {}, pages = null } = {}) {
  return {
    fetchActivePage: async ({ page }) => ({
      total: totals[page] ?? rows.length,
      rows: pages ? (pages[page - 1] ?? []) : rows.slice((page - 1) * 25, page * 25),
    }),
  }
}

async function pull(p, rows, opts = {}) {
  const run = await customerSyncRepository.createRun({ zoneName: ALL_ZONES, dryRun: false, startedById: null })
  madeRuns.push(run.id)
  await runAllFetch({
    run,
    client: fakeClient(rows, opts),
    repo: customerSyncRepository,
    recordLog: () => {},
    deleteScope: { username: { startsWith: p } },
    ...(opts.run ?? {}),
  })
  return prisma.customerSyncRun.findUnique({ where: { id: run.id } })
}

const stored = (p, username) => prisma.customer.findUnique({ where: { username: `${p}-${username}` } })
const store = (p, username, data = {}) =>
  prisma.customer.create({ data: { username: `${p}-${username}`, name: `Name ${username}`, mobile: '9800000000', ...data } })

beforeAll(async () => {
  zone = await prisma.zone.create({ data: { name: `${RUN} MORYA INTERNET`, city: 'Test' } })
  user = await prisma.user.create({ data: { id: `${RUN}-u`, name: 'u', email: `${RUN}@t.local`, passwordHash: 'x', role: 'ADMIN' } })
  const b = (name) =>
    prisma.building.create({
      data: { buildingName: name, formattedAddress: 'x', latitude: 18.5, longitude: 73.8, zoneId: zone.id, createdById: user.id },
    })
  tower = await b(`${RUN} Silver Tower`)
  other = await b(`${RUN} Other Tower`)
})

afterAll(async () => {
  await prisma.complaint.deleteMany({ where: { externalNo: { startsWith: RUN } } })
  await prisma.customer.deleteMany({ where: { username: { startsWith: RUN } } })
  await prisma.customerSyncRun.deleteMany({ where: { id: { in: madeRuns } } })
  await prisma.building.deleteMany({ where: { zoneId: zone.id } })
  await prisma.user.delete({ where: { id: user.id } })
  await prisma.zone.delete({ where: { id: zone.id } })
})

describe('runAllFetch', () => {
  it('creates new customers: building matched by name, else none; mobile normalised; non-Active rows ignored', async () => {
    const p = `${RUN}a`
    const run = await pull(p, [
      grid(p, 'in', { 'Building Name': ` ${RUN} silver tower ` }),
      grid(p, 'out', { 'Building Name': 'Somewhere Not Ours' }),
      grid(p, 'off', { Status: 'Deactive' }),
    ])
    expect(run.status).toBe('DONE')
    expect(await stored(p, 'in')).toMatchObject({ buildingId: tower.id, mobile: '9800000000', status: 'Active', networkZone: zone.name })
    expect(await stored(p, 'out')).toMatchObject({ buildingId: null, synnefoBuilding: 'Somewhere Not Ours' })
    expect(await stored(p, 'off')).toBeNull()
    expect(run.createdCount).toBe(2)
    expect(run.report.breakdown).toMatchObject({ read: 3, active: 2, created: 2, noBuilding: 1 })
  })

  it('a building already set (by hand or match) is kept, whatever Synnefo names', async () => {
    const p = `${RUN}b`
    await store(p, 'manual', { buildingId: other.id })
    await pull(p, [grid(p, 'manual', { 'Building Name': `${RUN} Silver Tower` })])
    expect((await stored(p, 'manual')).buildingId).toBe(other.id)
  })

  it('a stored customer with no building is matched once the building exists', async () => {
    const p = `${RUN}c`
    await store(p, 'later', { buildingId: null })
    const run = await pull(p, [grid(p, 'later', { 'Building Name': `${RUN} Silver Tower` })])
    expect((await stored(p, 'later')).buildingId).toBe(tower.id)
    expect(run.report.breakdown.matched).toBe(1)
  })

  it('updates changed fields; a blank Synnefo cell never erases what we stored (PON, email)', async () => {
    const p = `${RUN}d`
    await store(p, 'keep', { ponNumber: '6', email: 'a@b.c', planName: 'OLD' })
    const run = await pull(p, [grid(p, 'keep', { 'Plan Name': 'NEW', Email: '' })])
    expect(await stored(p, 'keep')).toMatchObject({ ponNumber: '6', email: 'a@b.c', planName: 'NEW' })
    expect(run.updatedCount).toBe(1)
  })

  it('Synnefo changing during the read (live activations) → writes what it read, deletes nothing', async () => {
    const p = `${RUN}e`
    await store(p, 'old') // not in the read: would be deleted by a steady read
    const rows = Array.from({ length: 30 }, (_, i) => grid(p, `r${i}`))
    const run = await pull(p, rows, { totals: { 2: 31 } })
    expect(run.status).toBe('DONE')
    expect(await prisma.customer.count({ where: { username: { startsWith: `${p}-r` } } })).toBe(30)
    expect(await stored(p, 'old')).not.toBeNull()
    expect(run.report.breakdown.deleted).toBe(0)
    expect(run.report.deleteSkipped).toMatch(/changed during the read/)
  })

  it('a short read (fewer than 90 % of stored customers) writes but deletes nothing', async () => {
    const p = `${RUN}f`
    for (let i = 0; i < 10; i++) await store(p, `s${i}`)
    const run = await pull(p, [grid(p, 's0')])
    expect(run.status).toBe('DONE')
    expect(await prisma.customer.count({ where: { username: { startsWith: p } } })).toBe(10)
    expect(run.report.breakdown.deleted).toBe(0)
    expect(run.report.deleteSkipped).toMatch(/1 Active .* 10 stored/)
  })

  it('a complete read deletes customers Synnefo no longer lists (their complaints go too)', async () => {
    const p = `${RUN}g`
    await store(p, 'stay1')
    await store(p, 'stay2')
    const gone = await store(p, 'gone')
    const t = new Date()
    await prisma.complaint.create({
      data: { externalNo: `${p}-cmp`, customerId: gone.id, username: gone.username, description: 'x', raisedAt: t, modifiedAt: t, status: 'PENDING', statusText: 'P' },
    })
    const run = await pull(p, [grid(p, 'stay1'), grid(p, 'stay2'), grid(p, 'new')])
    expect(await stored(p, 'gone')).toBeNull()
    expect(await prisma.complaint.count({ where: { externalNo: `${p}-cmp` } })).toBe(0)
    expect(await stored(p, 'new')).not.toBeNull()
    expect(run.report.breakdown.deleted).toBe(1)
  })

  // Final review #1: one customer leaves and one joins during the read — the total never changes, but a row slides
  // across a page boundary: one is read twice, another never. The missed one is still Active and must not be deleted.
  it('a net-zero shift (same total, one row read twice, one missed) deletes nothing', async () => {
    const p = `${RUN}i`
    const rows = Array.from({ length: 30 }, (_, i) => grid(p, `r${String(i).padStart(2, '0')}`))
    for (const r of rows) await store(p, r.Username.slice(p.length + 1))
    const pages = [rows.slice(0, 25), [rows[24], ...rows.slice(25, 29)]] // r29 never read, r24 twice
    const run = await pull(p, rows, { pages })
    expect(run.report.breakdown.duplicate).toBe(1)
    expect(await stored(p, 'r29')).not.toBeNull()
    expect(run.report.breakdown.deleted).toBe(0)
    expect(run.report.deleteSkipped).toMatch(/changed during the read/)
  })

  // Final review #4: a steady, ≥90 % read can still mean hundreds of deletes if Synnefo's filter quietly narrows.
  it('more deletes than the nightly cap → nothing deleted, the count reported', async () => {
    const p = `${RUN}j`
    for (let i = 0; i < 10; i++) await store(p, `k${i}`)
    const rows = Array.from({ length: 9 }, (_, i) => grid(p, `k${i}`)).concat([grid(p, 'n1'), grid(p, 'n2')])
    const run = await pull(p, rows, { run: { maxDeletes: () => 0 } })
    expect(await stored(p, 'k9')).not.toBeNull()
    expect(run.report.breakdown.deleted).toBe(0)
    expect(run.report.deleteSkipped).toMatch(/1 customers? .*more than the 0/)
  })

  it('the nightly delete cap: 200, or 2 % of what we store if more', () => {
    expect(deleteCap(994)).toBe(200)
    expect(deleteCap(17000)).toBe(340)
  })

  it('rows with no username are skipped and reported', async () => {
    const p = `${RUN}h`
    const run = await pull(p, [{ ...grid(p, 'x'), Username: '' }, grid(p, 'ok')])
    expect(run.report.breakdown.noUsername).toBe(1)
    expect(await stored(p, 'ok')).not.toBeNull()
  })
})
