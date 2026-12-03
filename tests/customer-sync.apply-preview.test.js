import { describe, it, expect } from 'vitest'
import { applyPreview } from '../src/modules/customer-sync/apply-preview.js'
import { createRunJob } from '../src/modules/customer-sync/customer-sync.runtime.js'
import { createPreviewStore } from '../src/modules/customer-sync/preview-store.js'
import { createCustomerSyncService } from '../src/modules/customer-sync/customer-sync.service.js'

const PREVIEW = { id: 'p1', status: 'DONE', dryRun: true, pagesDone: 3, pagesTotal: 3, rowsRead: 60, rowsTotal: 60 }

function fakeRepo() {
  const updates = []
  return {
    updates,
    async updateRun(id, data) {
      updates.push({ id, data })
      return { id, ...data }
    },
    async findRun(id) {
      return id === PREVIEW.id ? PREVIEW : null
    },
  }
}

function fakeService({ fail = false } = {}) {
  const calls = []
  return {
    calls,
    async importCustomers(rows, actor, opts) {
      calls.push({ rows, actor, opts })
      if (fail) throw new Error('db down')
      return { createdCount: rows.length - 1, updatedCount: 1, unchangedCount: 0, skipped: [], flagged: [] }
    },
  }
}

const rows = (n) => Array.from({ length: n }, (_, i) => ({ row: i + 2, name: `P${i}`, buildingId: 'b1' }))
const previewEntry = (n) => ({
  zoneName: 'Z',
  rows: rows(n),
  breakdown: { read: n, created: n, updated: 0, unchanged: 0, importSkipped: 0, invalid: 2, duplicate: 1, buildingNotFound: 0, buildingAmbiguous: 0 },
  report: { skipped: [], skippedTotal: 0, breakdown: {} },
  at: Date.parse('2026-10-22T10:00:00Z'),
})
const run = { id: 'r1', zoneName: 'Z', dryRun: false, startedById: 'admin1' }

describe('applyPreview', () => {
  it('writes in chunks of 1,000 and reports counts + fromPreview', async () => {
    const repo = fakeRepo()
    const svc = fakeService()
    const logs = []
    await applyPreview({ run, previewEntry: previewEntry(2500), previewRunId: 'p1', repo, customerService: svc, recordLog: (e) => logs.push(e) })
    expect(svc.calls.map((c) => c.rows.length)).toEqual([1000, 1000, 500])
    expect(svc.calls.every((c) => c.opts.dryRun === false && c.actor.id === 'admin1')).toBe(true)
    expect(repo.updates[0].data.status).toBe('RUNNING')
    const last = repo.updates.at(-1).data
    expect(last).toMatchObject({ status: 'DONE', error: null, createdCount: 2497, updatedCount: 3, unchangedCount: 0, skippedCount: 3 })
    expect(last).toMatchObject({ pagesDone: 3, pagesTotal: 3, rowsRead: 60, rowsTotal: 60 })
    expect(last.report.fromPreview).toEqual({ runId: 'p1', at: '2026-10-22T10:00:00.000Z' })
    expect(last.report.breakdown).toMatchObject({ read: 2500, created: 2497, updated: 3, unchanged: 0, importSkipped: 0, invalid: 2 })
    expect(logs).toHaveLength(1)
    expect(logs[0]).toMatchObject({ action: 'Finish', status: 'SUCCESS' })
    expect(JSON.stringify(logs[0])).not.toContain('P0')
  })

  it('an import error ends FAILED Unexpected error and does not throw', async () => {
    const repo = fakeRepo()
    await applyPreview({ run, previewEntry: previewEntry(3), previewRunId: 'p1', repo, customerService: fakeService({ fail: true }), recordLog: () => {} })
    expect(repo.updates.at(-1).data).toMatchObject({ status: 'FAILED', error: 'Unexpected error' })
  })
})

describe('createRunJob', () => {
  function setup({ store = createPreviewStore() } = {}) {
    const links = new Map()
    const calls = { fetch: [], apply: [] }
    let clientUsed = 0
    const job = createRunJob({
      getClient: () => {
        clientUsed++
        return { reset() {} }
      },
      repo: fakeRepo(),
      customerService: fakeService(),
      recordLog: () => {},
      getStore: () => store,
      pendingApply: links,
      runZoneFetch: async (deps) => {
        calls.fetch.push(deps)
        return {}
      },
      applyPreview: async (deps) => {
        calls.apply.push(deps)
        return {}
      },
      now: () => 42,
    })
    return { store, links, calls, job, clientUsed: () => clientUsed }
  }

  it('an apply run with claimed rows uses applyPreview and no client, and drops the claim', async () => {
    const s = setup()
    s.links.set('r1', { previewRunId: 'p1', entry: previewEntry(2) })
    await s.job(run)
    expect(s.calls.apply).toHaveLength(1)
    expect(s.calls.apply[0].previewRunId).toBe('p1')
    expect(s.calls.fetch).toHaveLength(0)
    expect(s.clientUsed()).toBe(0)
    expect(s.links.has('r1')).toBe(false)
  })

  it('falls back to a fresh fetch when nothing was claimed (e.g. after a restart)', async () => {
    const s = setup()
    await s.job(run)
    expect(s.calls.apply).toHaveLength(0)
    expect(s.calls.fetch).toHaveLength(1)
  })

  it('rows claimed at Save survive TTL expiry and eviction while the run waits', async () => {
    let t = 0
    const store = createPreviewStore({ ttlMs: 1000, max: 50, now: () => t })
    const s = setup({ store })
    const created = []
    const svc = createCustomerSyncService({
      repo: {
        findRun: async (id) => (id === 'p1' ? { id: 'p1', zoneName: 'Z', status: 'DONE', dryRun: true } : created.find((r) => r.id === id) ?? null),
        createRun: async (data) => {
          const r = { id: `r${created.length + 1}`, status: 'QUEUED', ...data }
          created.push(r)
          return r
        },
      },
      queue: { kick() {} },
      enabled: true,
      getStore: () => store,
      applyFrom: new Map(),
      pendingApply: s.links,
    })
    store.put('p1', previewEntry(3))
    const { run: realRun } = await svc.applyPreview('p1', { id: 'admin1' })
    t += 5000
    for (let i = 0; i < 50; i++) store.put(`x${i}`, previewEntry(1))
    await s.job(realRun)
    expect(s.calls.apply).toHaveLength(1)
    expect(s.calls.apply[0].previewEntry.rows).toHaveLength(3)
    expect(s.calls.fetch).toHaveLength(0)
  })

  it('a fetch stores the preview rows under its run id; shouldStop is passed through', async () => {
    const s = setup()
    const shouldStop = () => false
    await s.job({ ...run, id: 'p9', dryRun: true }, { shouldStop })
    expect(s.calls.fetch[0].shouldStop).toBe(shouldStop)
    s.calls.fetch[0].onPreviewRows({ rows: [1], breakdown: { a: 1 }, report: { b: 2 } })
    expect(s.store.take('p9')).toEqual({ zoneName: 'Z', rows: [1], breakdown: { a: 1 }, report: { b: 2 }, at: 42 })
  })

  it('a failed login still resets the client and is returned', async () => {
    let reset = 0
    const job = createRunJob({
      getClient: () => ({ reset: () => reset++ }),
      repo: fakeRepo(),
      customerService: fakeService(),
      recordLog: () => {},
      getStore: () => createPreviewStore(),
      pendingApply: new Map(),
      runZoneFetch: async () => ({ loginFailed: true }),
    })
    expect(await job(run)).toEqual({ loginFailed: true })
    expect(reset).toBe(1)
  })
})
