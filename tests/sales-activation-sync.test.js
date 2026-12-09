import { describe, it, expect, beforeEach, afterAll } from 'vitest'
import { prisma } from '../src/lib/prisma.js'
import { createActivationSync } from '../src/modules/sales-dashboard/activation-sync.js'
import { SynnefoLoginError } from '../src/lib/synnefo/errors.js'

// The activation copy (spec 2026-12-09-sales-activation-dashboard §6.2). This file manages only TST-SA-S rows.
const SCOPE = { username: { startsWith: 'TST-SA-S' } }
const STATE = 'test-sales-activations-sync'
const at = (iso) => new Date(iso)
const row = (u, iso, over = {}) => ({
  username: `TST-SA-S${u}`, activatedAt: at(iso), operatorName: 'OP', zone: 'Z', customerName: `C ${u}`, mobile: '9000000000',
  planName: 'P', sellingPrice: '2100.00', planPrice: '1779.66', sgst: '160.17', cgst: '160.17', salesPerson: 'Ravi  Patil',
  expiresAt: null, activatedBy: null, addedBy: null, productName: null, serialNumber: null, securityDeposit: null, ...over,
})
/** byRange['from..to'] = rows; total defaults to rows.length; fail = throw on every call. */
function fakeClient(byRange = {}, { totals = {}, fail } = {}) {
  const asked = []
  return {
    asked,
    enabled: true,
    async fetchActivationDetails({ from, to }) {
      asked.push(`${from}..${to}`)
      if (fail) throw new SynnefoLoginError()
      const rows = byRange[`${from}..${to}`] ?? []
      return { rows, total: totals[`${from}..${to}`] ?? rows.length }
    },
  }
}
const make = (client, nowIso, extra = {}) => createActivationSync({ client, now: () => at(nowIso), scope: SCOPE, stateId: STATE, ...extra })
const mine = () => prisma.synnefoActivation.findMany({ where: SCOPE, orderBy: [{ username: 'asc' }] })

const clean = async () => {
  await prisma.synnefoActivation.deleteMany({ where: SCOPE })
  await prisma.complaintSyncState.deleteMany({ where: { id: STATE } })
}
beforeEach(clean)
afterAll(clean)

describe('activation sync', () => {
  it('recent reads yesterday..today (IST) and writes rows with their sales-person key', async () => {
    const client = fakeClient({ '2026-12-08..2026-12-09': [row('1', '2026-12-09T04:55:03Z')] })
    const out = await make(client, '2026-12-09T08:00:00Z').runRecent()
    expect(client.asked).toEqual(['2026-12-08..2026-12-09'])
    expect(out).toMatchObject({ ok: true, read: 1, written: 1, deleted: 0 })
    const [r] = await mine()
    expect(r.salesPerson).toBe('Ravi  Patil')
    expect(r.salesPersonKey).toBe('ravi patil')
    expect(String(r.planPrice)).toBe('1779.66')
  })

  it('a second pass updates the same row (no duplicate)', async () => {
    const one = fakeClient({ '2026-12-08..2026-12-09': [row('1', '2026-12-09T04:55:03Z', { salesPerson: null })] })
    await make(one, '2026-12-09T08:00:00Z').runRecent()
    const two = fakeClient({ '2026-12-08..2026-12-09': [row('1', '2026-12-09T04:55:03Z', { salesPerson: 'MADHAV MORE' })] })
    await make(two, '2026-12-09T08:15:00Z').runRecent()
    const rows = await mine()
    expect(rows).toHaveLength(1)
    expect(rows[0].salesPersonKey).toBe('madhav more')
  })

  it('nightly on 9 Dec reads the month so far only', async () => {
    const client = fakeClient()
    await make(client, '2026-12-09T20:00:00Z').runNightly()
    expect(client.asked).toEqual(['2026-12-01..2026-12-10'])
  })

  it('nightly on 2 Dec (IST) also re-reads the whole previous month', async () => {
    const client = fakeClient()
    await make(client, '2026-12-02T03:00:00Z').runNightly()
    expect(client.asked).toEqual(['2026-12-01..2026-12-02', '2026-11-01..2026-11-30'])
  })

  it('nightly deletes a row in its range that Synnefo no longer lists', async () => {
    await make(fakeClient({ '2026-12-08..2026-12-09': [row('1', '2026-12-08T05:00:00Z'), row('2', '2026-12-09T05:00:00Z')] }), '2026-12-09T08:00:00Z').runRecent()
    const out = await make(fakeClient({ '2026-12-01..2026-12-09': [row('2', '2026-12-09T05:00:00Z')] }), '2026-12-09T08:00:00Z').runNightly()
    expect(out).toMatchObject({ ok: true, deleted: 1 })
    expect((await mine()).map((r) => r.username)).toEqual(['TST-SA-S2'])
  })

  it('nightly does not delete when the read is short or empty', async () => {
    await make(fakeClient({ '2026-12-08..2026-12-09': [row('1', '2026-12-08T05:00:00Z'), row('2', '2026-12-09T05:00:00Z')] }), '2026-12-09T08:00:00Z').runRecent()
    const short = fakeClient({ '2026-12-01..2026-12-09': [row('2', '2026-12-09T05:00:00Z')] }, { totals: { '2026-12-01..2026-12-09': 2 } })
    expect(await make(short, '2026-12-09T08:00:00Z').runNightly()).toMatchObject({ ok: true, deleted: 0 })
    expect(await make(fakeClient(), '2026-12-09T08:00:00Z').runNightly()).toMatchObject({ ok: true, deleted: 0 })
    expect(await mine()).toHaveLength(2)
  })

  it('a prune bigger than the cap deletes nothing', async () => {
    await make(fakeClient({ '2026-12-08..2026-12-09': [row('1', '2026-12-08T05:00:00Z'), row('2', '2026-12-09T05:00:00Z'), row('3', '2026-12-09T06:00:00Z')] }), '2026-12-09T08:00:00Z').runRecent()
    const out = await make(fakeClient({ '2026-12-01..2026-12-09': [row('3', '2026-12-09T06:00:00Z')] }), '2026-12-09T08:00:00Z', { maxDeletes: 1 }).runNightly()
    expect(out).toMatchObject({ ok: true, deleted: 0 })
    expect(await mine()).toHaveLength(3)
  })

  it('backfill(3) on 9 Dec reads September, October and November', async () => {
    const client = fakeClient()
    await make(client, '2026-12-09T08:00:00Z').runBackfill({ months: 3 })
    expect(client.asked).toEqual(['2026-09-01..2026-09-30', '2026-10-01..2026-10-31', '2026-11-01..2026-11-30'])
  })

  it('a Synnefo failure answers ok:false, deletes nothing and records the error', async () => {
    await make(fakeClient({ '2026-12-08..2026-12-09': [row('1', '2026-12-08T05:00:00Z')] }), '2026-12-09T08:00:00Z').runRecent()
    const out = await make(fakeClient({}, { fail: true }), '2026-12-09T08:00:00Z').runNightly()
    expect(out.ok).toBe(false)
    expect(await mine()).toHaveLength(1)
    const state = await prisma.complaintSyncState.findUnique({ where: { id: STATE } })
    expect(state.consecutiveFailures).toBe(1)
    expect(state.lastError).toBeTruthy()
  })

  it('one run at a time', async () => {
    let release
    const gate = new Promise((r) => (release = r))
    const client = { enabled: true, async fetchActivationDetails() { await gate; return { rows: [], total: 0 } } }
    const sync = make(client, '2026-12-09T08:00:00Z')
    const a = sync.runRecent()
    expect(sync.isRunning()).toBe(true)
    const b = sync.runNightly()
    release()
    expect(await b).toEqual(await a)
    expect(sync.isRunning()).toBe(false)
  })
})
