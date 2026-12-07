import { describe, it, expect, afterAll } from 'vitest'
import { prisma } from '../src/lib/prisma.js'
import { createNetworkAlertsSync } from '../src/modules/network-alerts/network-alerts-sync.js'

// The 2-min copy of the OLT portal's incidents (spec 2026-12-04-olt-network-alerts-design).
// This file owns externalIds 9_100_000–9_199_999 (the route test owns 9_200_000+).
const BASE = 9_100_000 + (Date.now() % 1000) * 50
const SCOPE = { externalId: { gte: BASE, lt: BASE + 50 } }
const STATE_ID = `olt-incidents-test-${BASE}`
const T0 = new Date('2026-12-04T10:00:00Z')

const raw = (n, extra = {}) => ({
  id: BASE + n,
  olt_id: 7,
  olt_name: `OLT-${n}`,
  pon: 'GPON0/1',
  kind: 'pon_outage',
  cause: 'fiber',
  state: 'open',
  onu_count: 10,
  customer_count: 8,
  customers: 'a, b',
  message: `m${n}`,
  opened_at: '2026-12-04T09:30:00Z',
  resolved_at: null,
  ...extra,
})

function fakeClient({ open = [], resolved = [], olts = [{ id: 7, name: 'OLT', mgmtIp: '172.16.9.9' }], fail } = {}) {
  return {
    enabled: true,
    listIncidents: async (state) => {
      if (fail === state) throw new Error('portal down')
      return state === 'open' ? open : resolved
    },
    listOlts: async () => olts,
  }
}
const sync = (client, at = T0) => createNetworkAlertsSync({ client, now: () => at, scope: SCOPE, stateId: STATE_ID, notify: async () => 0 })
const row = (n) => prisma.oltIncident.findUnique({ where: { externalId: BASE + n } })

afterAll(async () => {
  await prisma.oltIncident.deleteMany({ where: SCOPE })
  await prisma.complaintSyncState.deleteMany({ where: { id: STATE_ID } })
})

describe('network alerts sync', () => {
  it('stores open incidents, with the OLT ip from the OLT list', async () => {
    const r = await sync(fakeClient({ open: [raw(1), raw(2, { cause: 'power', kind: 'area_power' })] })).runOnce()
    expect(r.ok).toBe(true)
    const one = await row(1)
    expect(one).toMatchObject({ state: 'open', cause: 'fiber', oltIp: '172.16.9.9', customerUsernames: ['a', 'b'] })
    expect(one.firstSeenAt).toEqual(T0)
    expect((await row(2)).cause).toBe('power')
    const state = await prisma.complaintSyncState.findUnique({ where: { id: STATE_ID } })
    expect(state.lastOkAt).toEqual(T0)
  })

  it('a second pass with no change keeps firstSeenAt and moves lastSeenAt', async () => {
    const later = new Date(T0.getTime() + 120_000)
    await sync(fakeClient({ open: [raw(1), raw(2, { cause: 'power', kind: 'area_power' })] }), later).runOnce()
    const one = await row(1)
    expect(one.firstSeenAt).toEqual(T0)
    expect(one.lastSeenAt).toEqual(later)
  })

  it('a resolved one in the resolved list takes its resolved_at', async () => {
    const at = new Date(T0.getTime() + 240_000)
    await sync(fakeClient({ open: [raw(1)], resolved: [raw(2, { cause: 'power', kind: 'area_power', state: 'resolved', resolved_at: '2026-12-04T10:03:00Z' })] }), at).runOnce()
    expect(await row(2)).toMatchObject({ state: 'resolved', resolvedAt: new Date('2026-12-04T10:03:00Z') })
  })

  it('a failed fetch closes nothing and records the failure', async () => {
    const at = new Date(T0.getTime() + 360_000)
    const r = await sync(fakeClient({ open: [], fail: 'resolved' }), at).runOnce()
    expect(r.ok).toBe(false)
    expect((await row(1)).state).toBe('open')
    const state = await prisma.complaintSyncState.findUnique({ where: { id: STATE_ID } })
    expect(state.lastError).toBeTruthy()
    expect(state.lastOkAt.getTime()).toBeLessThan(at.getTime()) // the failure did not move lastOkAt
  })

  it('an open one missing from both lists closes with resolvedAt = lastSeenAt', async () => {
    const before = (await row(1)).lastSeenAt
    const at = new Date(T0.getTime() + 480_000)
    const r = await sync(fakeClient({ open: [raw(5)], resolved: [] }), at).runOnce()
    expect(r.closed).toBeGreaterThanOrEqual(1)
    expect(await row(1)).toMatchObject({ state: 'resolved', resolvedAt: before })
  })

  it('an open list that fails to parse an OLT list still stores incidents (olts are optional)', async () => {
    const c = fakeClient({ open: [raw(3)] })
    c.listOlts = async () => {
      throw new Error('olts down')
    }
    const r = await createNetworkAlertsSync({ client: c, now: () => T0, scope: SCOPE, stateId: STATE_ID, notify: async () => 0 }).runOnce()
    expect(r.ok).toBe(true)
    expect((await row(3)).oltIp).toBeNull()
  })

  it('never closes an open row outside its scope', async () => {
    const outside = BASE + 50 // just past SCOPE's range
    await prisma.oltIncident.create({
      data: { externalId: outside, kind: 'pon_outage', cause: 'fiber', state: 'open', openedAt: T0, firstSeenAt: T0, lastSeenAt: T0 },
    })
    try {
      await sync(fakeClient({ open: [], resolved: [] })).runOnce()
      expect((await prisma.oltIncident.findUnique({ where: { externalId: outside } })).state).toBe('open')
    } finally {
      await prisma.oltIncident.deleteMany({ where: { externalId: outside } })
    }
  })

  it('an empty open list closes nothing (a portal hiccup must not end every outage)', async () => {
    await sync(fakeClient({ open: [raw(10), raw(11)] })).runOnce()
    const r = await sync(fakeClient({ open: [], resolved: [] }), new Date(T0.getTime() + 600_000)).runOnce()
    expect(r.ok).toBe(true)
    expect(r.closed).toBe(0)
    expect((await row(10)).state).toBe('open')
  })

  it('an open incident the parser rejects is not closed', async () => {
    await sync(fakeClient({ open: [raw(12), raw(13)] })).runOnce()
    await sync(fakeClient({ open: [raw(12), raw(13, { opened_at: null })] }), new Date(T0.getTime() + 720_000)).runOnce()
    expect((await row(13)).state).toBe('open')
  })

  it('a resolved incident that reopens clears its restored-push mark', async () => {
    await sync(fakeClient({ open: [raw(14)] })).runOnce()
    await prisma.oltIncident.update({ where: { externalId: BASE + 14 }, data: { state: 'resolved', resolvedAt: T0, notifiedAt: T0, restoredNotifiedAt: T0 } })
    await sync(fakeClient({ open: [raw(14)] }), new Date(T0.getTime() + 840_000)).runOnce()
    expect(await row(14)).toMatchObject({ state: 'open', resolvedAt: null, restoredNotifiedAt: null })
  })

  it('purges rows resolved more than 90 days ago', async () => {
    const old = new Date(T0.getTime() - 91 * 86_400_000)
    await prisma.oltIncident.create({
      data: { externalId: BASE + 40, kind: 'pon_outage', cause: 'fiber', state: 'resolved', openedAt: old, resolvedAt: old, firstSeenAt: old, lastSeenAt: old },
    })
    const r = await sync(fakeClient({ open: [] })).runOnce()
    expect(r.purged).toBeGreaterThanOrEqual(1)
    expect(await row(40)).toBeNull()
  })
})
