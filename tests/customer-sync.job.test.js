import { describe, it, expect } from 'vitest'
import { runZoneFetch } from '../src/modules/customer-sync/run-zone-fetch.js'
import { SynnefoLayoutError, SynnefoLoginError, SynnefoRequestError } from '../src/lib/synnefo/errors.js'

const ZONE = 'MORYA INTERNET'
const HEADERS = ['Sr.no', 'Username', 'Name', 'Mobile No', 'Zone Name', 'Building Name', 'Status']

/** Synthetic grid rows; numbers keep names and mobiles unique per fixture. */
function makeRows(count, { start = 1, zone = ZONE, building = 'Sky Tower', status = 'Active' } = {}) {
  return Array.from({ length: count }, (_, i) => {
    const n = start + i
    return {
      'Sr.no': String(n),
      Username: `user${n}`,
      Name: `Fixture Person ${n}`,
      'Mobile No': `98${String(70000000 + n)}`,
      'Zone Name': zone,
      'Building Name': building,
      Status: status,
      'Installation Address': `Flat ${n}`,
    }
  })
}

/** All rows split into pages of 25. `totals` overrides the summary per page. */
function pagesOf(rows, totals = {}) {
  const pages = []
  for (let i = 0; i < rows.length; i += 25) pages.push(rows.slice(i, i + 25))
  return pages.map((pageRows, i) => ({
    total: totals[i + 1] ?? rows.length,
    from: i * 25 + 1,
    to: i * 25 + pageRows.length,
    headers: HEADERS,
    rows: pageRows,
  }))
}

/**
 * Fake client. `script` maps a page number to a list of outcomes used in order
 * (an Error is thrown); otherwise the page from `pages` is returned.
 */
function fakeClient(pages, script = {}) {
  const calls = []
  return {
    enabled: true,
    calls,
    reset() {},
    async fetchZonePage({ zoneName, page }) {
      calls.push({ zoneName, page })
      const queue = script[page]
      if (queue && queue.length) {
        const next = queue.shift()
        if (next instanceof Error) throw next
        return next
      }
      const out = pages[page - 1]
      if (!out) throw new Error(`no page ${page}`)
      return out
    },
  }
}

function fakeRepo({ active = [], stored = [], buildings = [{ id: 'b1', buildingName: 'Sky Tower', zone: { name: ZONE } }] } = {}) {
  const updates = []
  return {
    updates,
    async updateRun(id, data) {
      updates.push({ id, data })
      return { id, ...data }
    },
    async listUsernames(usernames) {
      return stored.filter((s) => usernames.includes(s.username))
    },
    async listActiveInZone() {
      return active
    },
    async listBuildingsForLookup() {
      return buildings
    },
  }
}

function fakeService() {
  const calls = []
  return {
    calls,
    async importCustomers(rows, actor, opts) {
      calls.push({ rows, actor, opts })
      return {
        createdCount: rows.length,
        updatedCount: 0,
        unchangedCount: 0,
        rows: [],
        skipped: [],
        flagged: [],
        notInSheet: [{ id: 'ignored' }],
      }
    },
  }
}

function fakeLog() {
  const entries = []
  const fn = (entry) => {
    entries.push(entry)
  }
  fn.entries = entries
  return fn
}

const baseRun = (over = {}) => ({ id: 'run1', zoneName: ZONE, dryRun: false, startedById: 'admin1', ...over })

async function go({ pages, script, repo = fakeRepo(), run = baseRun(), now, ...rest }) {
  const client = fakeClient(pages, script)
  const customerService = fakeService()
  const recordLog = fakeLog()
  const outcome = await runZoneFetch({ run, client, repo, customerService, recordLog, ...(now ? { now } : {}), ...rest })
  const last = repo.updates.at(-1)?.data
  return { client, repo, customerService, recordLog, last, outcome }
}

describe('runZoneFetch', () => {
  it('shouldStop after page 1 ends FAILED Server restarted and writes nothing', async () => {
    let c = 0
    const { client, customerService, last } = await go({
      pages: pagesOf(makeRows(60)),
      shouldStop: () => c++ >= 1,
    })
    expect(client.calls.map((x) => x.page)).toEqual([1])
    expect(customerService.calls).toHaveLength(0)
    expect(last.status).toBe('FAILED')
    expect(last.error).toBe('Server restarted')
  })

  it('DONE clears error explicitly', async () => {
    const { last } = await go({ pages: pagesOf(makeRows(10)) })
    expect(last.status).toBe('DONE')
    expect(last).toHaveProperty('error', null)
  })

  it('imports only Active rows; other statuses go to otherZones; completeness counts all rows', async () => {
    const rows = [
      ...makeRows(3, { start: 1, status: 'Active' }),
      ...makeRows(2, { start: 4, status: 'Deactive' }),
      ...makeRows(1, { start: 6, status: 'Suspended' }),
      ...makeRows(1, { start: 7, status: '' }),
    ]
    const { customerService, last } = await go({ pages: pagesOf(rows) })
    expect(last.status).toBe('DONE')
    expect(customerService.calls[0].rows.map((r) => r.username)).toEqual(['user1', 'user2', 'user3'])
    const labels = Object.fromEntries(last.report.otherZones.map((o) => [o.zone, o.rows]))
    expect(labels).toEqual({
      [`${ZONE} (status Deactive)`]: 2,
      [`${ZONE} (status Suspended)`]: 1,
      [`${ZONE} (status blank)`]: 1,
    })
  })

  it('reads every page, imports, ends DONE', async () => {
    const { client, repo, customerService, last } = await go({ pages: pagesOf(makeRows(60)) })
    expect(client.calls.map((c) => c.page)).toEqual([1, 2, 3])
    expect(repo.updates[0].data.status).toBe('RUNNING')
    expect(repo.updates[0].data.startedAt).toBeInstanceOf(Date)
    expect(customerService.calls).toHaveLength(1)
    expect(customerService.calls[0].rows).toHaveLength(60)
    expect(customerService.calls[0].actor).toEqual({ id: 'admin1' })
    expect(customerService.calls[0].opts).toEqual({ dryRun: false })
    expect(customerService.calls[0].rows[0]).not.toHaveProperty('buildingName')
    expect(customerService.calls[0].rows[0].buildingId).toBe('b1')
    expect(last.status).toBe('DONE')
    expect(last.finishedAt).toBeInstanceOf(Date)
    expect(last.createdCount).toBe(60)
    expect(last.skippedCount).toBe(0)
    const progress = repo.updates.filter((u) => 'pagesDone' in u.data).at(-1).data
    expect(progress).toMatchObject({ pagesDone: 3, pagesTotal: 3, rowsTotal: 60, rowsRead: 60 })
  })

  it('a zero-result zone is DONE with an empty report', async () => {
    const pages = [{ total: 0, from: 0, to: 0, headers: HEADERS, rows: [] }]
    const { client, customerService, last } = await go({ pages })
    expect(client.calls).toHaveLength(1)
    expect(customerService.calls).toHaveLength(0)
    expect(last).toMatchObject({ status: 'DONE', createdCount: 0, updatedCount: 0, unchangedCount: 0, skippedCount: 0 })
    expect(last.report).toMatchObject({ empty: true })
    expect(last.report.breakdown).toEqual({
      read: 0,
      otherZones: 0,
      notActive: { total: 0, byStatus: {} },
      activeInZone: 0,
      buildingNotFound: 0,
      buildingAmbiguous: 0,
      invalid: 0,
      duplicate: 0,
      importSkipped: 0,
      created: 0,
      updated: 0,
      unchanged: 0,
      noLongerActive: 0,
    })
  })

  it('report.breakdown counts every step and the sums add up', async () => {
    const rows = [
      ...makeRows(3, { start: 1, zone: 'OTHER ZONE', status: 'Active' }),
      ...makeRows(2, { start: 4, zone: 'OTHER ZONE', status: 'Deactive' }),
      ...makeRows(2, { start: 6, status: 'Deactive' }),
      ...makeRows(1, { start: 8, status: 'Suspended' }),
      ...makeRows(1, { start: 9, status: '' }),
      ...makeRows(2, { start: 10, building: 'Nowhere Heights' }),
      ...makeRows(3, { start: 12, building: 'Twin Plaza' }),
      ...makeRows(1, { start: 15 }), // schema-invalid: name too long
      ...makeRows(2, { start: 16 }), // user16 (created), user17 (importCustomers skips)
      ...makeRows(1, { start: 18 }), // user18 (updated)
      ...makeRows(1, { start: 19 }), // user19 (unchanged)
    ]
    rows[rows.findIndex((r) => r.Username === 'user15')].Name = 'x'.repeat(130)
    const dup = { ...rows.find((r) => r.Username === 'user16') }
    rows.push(dup) // duplicate of user16
    const buildings = [
      { id: 'b1', buildingName: 'Sky Tower', zone: { name: ZONE } },
      { id: 'b2', buildingName: 'Twin Plaza', zone: { name: 'Z1' } },
      { id: 'b3', buildingName: 'Twin Plaza', zone: { name: 'Z2' } },
    ]
    const repo = fakeRepo({ buildings, active: [{ id: 'gone1', username: 'gone', name: 'Gone', mobile: '9800000000' }] })
    const client = fakeClient(pagesOf(rows))
    const customerService = {
      async importCustomers(batch) {
        const skip = batch.filter((r) => r.username === 'user17')
        const rest = batch.filter((r) => r.username !== 'user17')
        const updated = rest.filter((r) => r.username === 'user18').length
        const unchanged = rest.filter((r) => r.username === 'user19').length
        return {
          createdCount: rest.length - updated - unchanged,
          updatedCount: updated,
          unchangedCount: unchanged,
          rows: [],
          skipped: skip.map((r) => ({ row: r.row, name: r.name, reason: 'Mobile already used' })),
          flagged: [],
        }
      },
    }
    await runZoneFetch({ run: baseRun(), client, repo, customerService, recordLog: fakeLog() })
    const last = repo.updates.at(-1).data
    const b = last.report.breakdown
    expect(last.status).toBe('DONE')
    expect(b).toEqual({
      read: rows.length,
      otherZones: 5,
      notActive: { total: 4, byStatus: { Deactive: 2, Suspended: 1, '(blank)': 1 } },
      activeInZone: 11,
      buildingNotFound: 2,
      buildingAmbiguous: 3,
      invalid: 1,
      duplicate: 1,
      importSkipped: 1,
      created: 1,
      updated: 1,
      unchanged: 1,
      noLongerActive: 1,
    })
    expect(b.read).toBe(b.otherZones + b.notActive.total + b.activeInZone)
    expect(b.activeInZone).toBe(
      b.buildingNotFound + b.buildingAmbiguous + b.invalid + b.duplicate + b.importSkipped + b.created + b.updated + b.unchanged,
    )
    expect(b.created).toBe(last.createdCount)
    expect(b.updated).toBe(last.updatedCount)
    expect(b.unchanged).toBe(last.unchangedCount)
    expect(b.noLongerActive).toBe(last.report.noLongerActiveTotal)
  })

  it('fails on > 400 pages without reading further', async () => {
    const pages = [{ total: 10026, from: 1, to: 25, headers: HEADERS, rows: makeRows(25) }]
    const { client, customerService, recordLog, last } = await go({ pages })
    expect(client.calls).toHaveLength(1)
    expect(customerService.calls).toHaveLength(0)
    expect(last.status).toBe('FAILED')
    expect(last.error).toBe('Zone too large (10026 rows in Synnefo) — pick a narrower zone')
    expect(last.finishedAt).toBeInstanceOf(Date)
    expect(recordLog.entries).toHaveLength(1)
    expect(recordLog.entries[0].status).toBe('FAILED')
  })

  it('3 consecutive request errors fail the run and write nothing', async () => {
    const err = () => new SynnefoRequestError()
    const { client, customerService, last } = await go({
      pages: pagesOf(makeRows(60)),
      script: { 2: [err(), err(), err()] },
    })
    expect(client.calls.map((c) => c.page)).toEqual([1, 2, 2, 2])
    expect(customerService.calls).toHaveLength(0)
    expect(last.status).toBe('FAILED')
    expect(last.error).toBe('Synnefo did not respond')
  })

  it('one request error then success continues', async () => {
    const pages = pagesOf(makeRows(60))
    const { client, customerService, last } = await go({
      pages,
      script: { 2: [new SynnefoRequestError(), pages[1]], 3: [new SynnefoRequestError(), new SynnefoRequestError(), pages[2]] },
    })
    // The counter resets after page 2 succeeds, so two more errors on page 3 are fine.
    expect(client.calls.map((c) => c.page)).toEqual([1, 2, 2, 3, 3, 3])
    expect(customerService.calls).toHaveLength(1)
    expect(last.status).toBe('DONE')
  })

  it('login failure fails the run', async () => {
    const { client, customerService, last, outcome } = await go({
      pages: pagesOf(makeRows(60)),
      script: { 1: [new SynnefoLoginError()] },
    })
    expect(outcome).toEqual({ loginFailed: true })
    expect(client.calls).toHaveLength(1)
    expect(customerService.calls).toHaveLength(0)
    expect(last.status).toBe('FAILED')
    expect(last.error).toBe('Synnefo login failed')
  })

  it('layout change fails the run and writes nothing', async () => {
    const { client, customerService, last } = await go({
      pages: pagesOf(makeRows(60)),
      script: { 2: [new SynnefoLayoutError()] },
    })
    expect(client.calls.map((c) => c.page)).toEqual([1, 2])
    expect(customerService.calls).toHaveLength(0)
    expect(last.status).toBe('FAILED')
    expect(last.error).toBe('Synnefo page layout changed')
  })

  it('a shrinking total fails the run at once and writes nothing', async () => {
    const { client, customerService, last } = await go({ pages: pagesOf(makeRows(60), { 2: 59 }) })
    expect(client.calls.map((c) => c.page)).toEqual([1, 2])
    expect(customerService.calls).toHaveLength(0)
    expect(last.status).toBe('FAILED')
    expect(last.error).toBe('Synnefo changed during the read — fetch again')
  })

  it('a duplicate username across import chunks is skipped once, not created twice', async () => {
    const rows = makeRows(1010)
    rows[1004].Username = 'user1'
    const { customerService, last } = await go({ pages: pagesOf(rows) })
    expect(customerService.calls).toHaveLength(2)
    const sent = customerService.calls.flatMap((c) => c.rows)
    expect(sent.filter((r) => r.username === 'user1')).toHaveLength(1)
    expect(last.createdCount).toBe(1009)
    expect(last.report.skipped).toEqual([{ row: 1005, name: 'Fixture Person 1005', reason: 'Duplicate in this file' }])
    expect(last.skippedCount).toBe(1)
  })

  it('count drift fails the run and writes nothing', async () => {
    const { client, customerService, last } = await go({ pages: pagesOf(makeRows(60), { 3: 61 }) })
    expect(client.calls).toHaveLength(3)
    expect(customerService.calls).toHaveLength(0)
    expect(last.status).toBe('FAILED')
    expect(last.error).toBe('Synnefo changed during the read — fetch again')
  })

  it('time limit fails the run', async () => {
    let t = 1_000_000
    let fetches = 0
    const pages = pagesOf(makeRows(60))
    const client = fakeClient(pages)
    const inner = client.fetchZonePage
    client.fetchZonePage = async (args) => {
      fetches += 1
      if (fetches === 2) t += 16 * 60 * 1000
      return inner(args)
    }
    const repo = fakeRepo()
    const customerService = fakeService()
    const recordLog = fakeLog()
    await runZoneFetch({ run: baseRun(), client, repo, customerService, recordLog, now: () => t })
    const last = repo.updates.at(-1).data
    expect(fetches).toBe(2)
    expect(customerService.calls).toHaveLength(0)
    expect(last.status).toBe('FAILED')
    expect(last.error).toBe('Took too long — stopped after 15 minutes')
  })

  it('excludes other zones but counts them as read', async () => {
    const rows = [...makeRows(35), ...makeRows(25, { start: 36, zone: 'MORYA INTERNET FTTH' })]
    const { customerService, last } = await go({ pages: pagesOf(rows) })
    expect(last.status).toBe('DONE')
    expect(customerService.calls[0].rows).toHaveLength(35)
    expect(last.report.otherZones).toEqual([{ zone: 'MORYA INTERNET FTTH', rows: 25 }])
    expect(last.report.otherZonesTotal).toBe(1)
  })

  it('schema-invalid row is skipped, others written', async () => {
    const rows = makeRows(30)
    rows[4]['Installation Address'] = 'x'.repeat(600)
    const { customerService, last } = await go({ pages: pagesOf(rows) })
    expect(customerService.calls[0].rows).toHaveLength(29)
    expect(last.report.skipped).toHaveLength(1)
    expect(last.report.skipped[0]).toMatchObject({ row: 5, name: 'Fixture Person 5' })
    expect(last.report.skipped[0].reason).toMatch(/^address: /)
    expect(last.report.skippedTotal).toBe(1)
    expect(last.skippedCount).toBe(1)
  })

  it('unresolved buildings are reported and counted as skipped', async () => {
    const rows = [...makeRows(20), ...makeRows(5, { start: 21, building: 'Nowhere Heights' })]
    const { customerService, last } = await go({ pages: pagesOf(rows) })
    expect(customerService.calls[0].rows).toHaveLength(20)
    expect(last.report.unresolvedBuildings).toEqual([{ name: 'Nowhere Heights', rows: 5, reason: 'Building not found' }])
    expect(last.skippedCount).toBe(5)
  })

  it('noLongerActive lists stored Active customers not fetched', async () => {
    const repo = fakeRepo({
      active: [
        { id: 'c1', name: 'Still Here', mobile: '9870000001', username: 'user1', building: { buildingName: 'Sky Tower' } },
        { id: 'c2', name: 'Gone Person', mobile: '9811111111', username: 'olduser', building: { buildingName: 'Sky Tower' } },
        { id: 'c3', name: 'Hand Added', mobile: '9822222222', username: null, building: { buildingName: 'Sky Tower' } },
      ],
    })
    const { last } = await go({ pages: pagesOf(makeRows(10)), repo })
    expect(last.report.noLongerActive).toEqual([
      { id: 'c2', name: 'Gone Person', mobile: '9811111111', buildingName: 'Sky Tower' },
    ])
    expect(last.report.noLongerActiveTotal).toBe(1)
  })

  it('dryRun passes dryRun:true and logs nothing', async () => {
    const { customerService, recordLog, last } = await go({ pages: pagesOf(makeRows(10)), run: baseRun({ dryRun: true }) })
    expect(customerService.calls[0].opts).toEqual({ dryRun: true })
    expect(recordLog.entries).toHaveLength(0)
    expect(last.status).toBe('DONE')
  })

  it('log entry has counts only', async () => {
    const { recordLog } = await go({ pages: pagesOf(makeRows(10)) })
    expect(recordLog.entries).toHaveLength(1)
    const entry = recordLog.entries[0]
    expect(entry).toMatchObject({ userId: 'admin1', module: 'CustomerSync', action: 'Finish', status: 'SUCCESS' })
    expect(entry.description).toBe(`Synnefo fetch ${ZONE}: 10 created, 0 updated, 0 unchanged, 0 skipped`)
    const text = JSON.stringify(entry)
    expect(text).not.toMatch(/Fixture Person/)
    expect(text).not.toMatch(/9870000/)
    expect(text).not.toMatch(/user\d/)
  })

  it('caps report lists at 500 with a total beside them', async () => {
    const rows = makeRows(600)
    const repo = fakeRepo({
      active: Array.from({ length: 520 }, (_, i) => ({
        id: `g${i}`, name: `Gone ${i}`, mobile: '9800000000', username: `gone${i}`, building: null,
      })),
    })
    const { last } = await go({ pages: pagesOf(rows), repo })
    expect(last.report.noLongerActive).toHaveLength(500)
    expect(last.report.noLongerActiveTotal).toBe(520)
    expect(last.report.noLongerActive[0].buildingName).toBeNull()
  })

  it('an unexpected throw ends the run FAILED', async () => {
    const repo = fakeRepo()
    repo.listBuildingsForLookup = async () => {
      throw new TypeError('boom with Fixture Person 1')
    }
    const { last, recordLog } = await go({ pages: pagesOf(makeRows(10)), repo })
    expect(last.status).toBe('FAILED')
    expect(last.error).toBe('Unexpected error')
    expect(JSON.stringify(recordLog.entries)).not.toMatch(/Fixture Person/)
  })
})

describe('runZoneFetch onPreviewRows', () => {
  it('a DONE dry run hands over exactly the rows it passed to importCustomers', async () => {
    const got = []
    const { customerService, last } = await go({
      pages: pagesOf(makeRows(30)),
      run: baseRun({ dryRun: true }),
      onPreviewRows: (p) => got.push(p),
    })
    expect(last.status).toBe('DONE')
    expect(got).toHaveLength(1)
    expect(got[0].rows).toEqual(customerService.calls.flatMap((c) => c.rows))
    expect(got[0].rows[0].buildingId).toBe('b1')
    expect(got[0].report).toEqual(last.report)
    expect(got[0].breakdown).toEqual(last.report.breakdown)
  })

  it('a real run or a failed preview hands over nothing', async () => {
    const got = []
    await go({ pages: pagesOf(makeRows(10)), onPreviewRows: (p) => got.push(p) })
    await go({
      pages: pagesOf(makeRows(60)),
      run: baseRun({ dryRun: true }),
      script: { 2: [new SynnefoLayoutError('x')] },
      onPreviewRows: (p) => got.push(p),
    })
    expect(got).toHaveLength(0)
  })

  it('a throwing callback does not fail the preview', async () => {
    const { last } = await go({
      pages: pagesOf(makeRows(5)),
      run: baseRun({ dryRun: true }),
      onPreviewRows: () => {
        throw new Error('boom')
      },
    })
    expect(last.status).toBe('DONE')
  })
})
