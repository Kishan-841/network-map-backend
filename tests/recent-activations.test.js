import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { prisma } from '../src/lib/prisma.js'
import { customerSyncRepository } from '../src/modules/customer-sync/customer-sync.repository.js'
import { runRecentActivations } from '../src/modules/customer-sync/run-recent-activations.js'
import { SynnefoLoginError } from '../src/lib/synnefo/errors.js'

// Today's activations, every 15 minutes (owner, 4 Dec 2026). Synnefo's Active list is newest activation first
// (checked live), so a few pages from the top hold today's and yesterday's — read until a row is older than yesterday.
const RUN = `ract${Date.now()}`
// 4 Dec 2026, 15:00 IST.
const NOW = Date.parse('2026-12-04T09:30:00Z')
let zone, user, tower
let n = 0
const row = (username, activated, extra = {}) => ({
  'Sr.no': String(++n),
  Username: `${RUN}-${username}`,
  Name: `Name ${username}`,
  'Mobile No': '919800000000',
  'Zone Name': zone.name,
  'Building Name': '',
  Status: 'Active',
  'Plan Name': 'PLAN-A',
  'Activation Date': activated,
  ...extra,
})
/** pages = arrays of rows; records which pages were asked for. */
function fakeClient(pages, { failOn } = {}) {
  const asked = []
  return {
    asked,
    fetchActivePage: async ({ page }) => {
      asked.push(page)
      if (page === failOn) throw new SynnefoLoginError()
      return { total: 17000, rows: pages[page - 1] ?? [] }
    },
  }
}
// customer-sync.all-fetch.test.js runs in parallel and leaves pulls RUNNING meanwhile: say "no pull" here, except where tested.
const repo = { ...customerSyncRepository, hasRunningPull: async () => false }
const stored = (u) => prisma.customer.findUnique({ where: { username: `${RUN}-${u}` } })

beforeAll(async () => {
  zone = await prisma.zone.create({ data: { name: `${RUN} MORYA`, city: 'Test' } })
  user = await prisma.user.create({ data: { id: `${RUN}-u`, name: 'u', email: `${RUN}@t.local`, passwordHash: 'x', role: 'ADMIN' } })
  tower = await prisma.building.create({
    data: { buildingName: `${RUN} Silver Tower`, formattedAddress: 'x', latitude: 18.5, longitude: 73.8, zoneId: zone.id, createdById: user.id },
  })
})
afterAll(async () => {
  await prisma.customer.deleteMany({ where: { username: { startsWith: RUN } } })
  await prisma.building.deleteMany({ where: { zoneId: zone.id } })
  await prisma.user.delete({ where: { id: user.id } })
  await prisma.zone.delete({ where: { id: zone.id } })
  await prisma.$disconnect()
})

describe('runRecentActivations', () => {
  it('reads from the top until a row is older than yesterday; writes today and yesterday with the pull rules', async () => {
    const client = fakeClient([
      [row('t1', '04-12-2026', { 'Building Name': `${RUN} silver tower` }), row('t2', '04-12-2026'), row('y1', '03-12-2026')],
      [row('y2', '03-12-2026'), row('old', '02-12-2026')],
      [row('older', '01-12-2026')],
    ])
    const r = await runRecentActivations({ client, repo, now: () => NOW })
    expect(client.asked).toEqual([1, 2]) // page 2 already reaches 2 Dec: stop
    expect(r).toMatchObject({ ok: true, read: 4, created: 4 })
    expect(await stored('t1')).toMatchObject({ buildingId: tower.id, planActivatedAt: new Date('2026-12-03T18:30:00Z') })
    expect(await stored('y2')).toMatchObject({ buildingId: null })
    expect(await stored('old')).toBeNull() // older than yesterday: the nightly pull's job
  })

  it('a customer we already hold is updated, not duplicated; a building already set is kept', async () => {
    await prisma.customer.update({ where: { username: `${RUN}-t2` }, data: { buildingId: tower.id } })
    const client = fakeClient([[row('t2', '04-12-2026', { Name: 'New Name', 'Building Name': 'Elsewhere' }), row('x', '01-12-2026')]])
    const r = await runRecentActivations({ client, repo, now: () => NOW })
    expect(r).toMatchObject({ ok: true, read: 1, created: 0, updated: 1 })
    expect(await stored('t2')).toMatchObject({ name: 'New Name', buildingId: tower.id })
  })

  it('stops at the page limit even if every row is recent', async () => {
    const pages = Array.from({ length: 10 }, (_, i) => [row(`p${i}`, '04-12-2026')])
    const client = fakeClient(pages)
    await runRecentActivations({ client, repo, now: () => NOW, maxPages: 3 })
    expect(client.asked).toEqual([1, 2, 3])
  })

  it('waits while a whole pull is running (the pull writes the same rows)', async () => {
    const client = fakeClient([[row('w1', '04-12-2026')]])
    const r = await runRecentActivations({ client, repo: { ...customerSyncRepository, hasRunningPull: async () => true }, now: () => NOW })
    expect(r).toMatchObject({ ok: false, skipped: 'A whole pull is running' })
    expect(client.asked).toEqual([])
  })

  it('a Synnefo failure writes nothing and returns a fixed message', async () => {
    const client = fakeClient([[row('f1', '04-12-2026')], [row('f2', '04-12-2026')]], { failOn: 2 })
    const r = await runRecentActivations({ client, repo, now: () => NOW })
    expect(r).toEqual({ ok: false, error: 'Synnefo login failed' })
    expect(await stored('f1')).toBeNull()
  })

  it('the real repository has what it uses', () => {
    for (const m of ['hasRunningPull', 'listCustomersForSync', 'createCustomers', 'updateCustomers', 'setBuildingsIfNone', 'listBuildingsForLookup']) {
      expect(typeof customerSyncRepository[m], m).toBe('function')
    }
  })
})
