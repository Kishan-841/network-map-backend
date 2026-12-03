import { describe, it, expect } from 'vitest'
import { createComplaintPoller } from '../src/modules/complaints/complaint-poller.js'
import { complaintsRepository } from '../src/modules/complaints/complaints.repository.js'
import { createSynnefoComplaintSource } from '../src/lib/complaints/synnefo-source.js'
import { SynnefoLayoutError, SynnefoLoginError, SynnefoRequestError } from '../src/lib/synnefo/errors.js'

const NOW = Date.parse('2026-10-26T08:00:00Z')
const min = (n) => n * 60_000
const at = (minutesAgo) => new Date(NOW - min(minutesAgo))

const complaint = (n, over = {}) => ({
  externalNo: `COMP${n}`,
  externalId: String(n),
  username: `user${n}`,
  customerName: `Customer ${n}`,
  mobile: null, flatNo: null, address: null, buildingText: null, networkZone: 'Z', operatorName: null,
  description: 'Internet not working', type: 'Internet Not Working', channel: 'System',
  assignedTo: null, addedBy: 'AGENT', modifiedBy: null,
  raisedAt: at(30), modifiedAt: at(30),
  status: 'PENDING', statusText: 'Pending', openFor: '0:0:1',
  ...over,
})

/** A source whose change feed is `feed` (newest modified first) and open lists by status. */
function fakeSource({ feed = [], open = { PENDING: [], WAITING_CUSTOMER: [] }, one = {}, fail } = {}) {
  const calls = []
  const pageOf = (list, page) => ({ total: list.length, complaints: list.slice((page - 1) * 25, page * 25), rejected: 0 })
  return {
    calls,
    pageSize: 25,
    async changedPage(page) {
      calls.push(['changed', page])
      if (fail) throw fail
      return pageOf(feed, page)
    },
    async openPage(status, page) {
      calls.push(['open', status, page])
      return pageOf(open[status] ?? [], page)
    },
    async findOne(no) {
      calls.push(['one', no])
      return one[no] ?? null
    },
    async remarks() {
      return { found: true, remarks: [] }
    },
  }
}

/** In-memory twin of complaintsRepository (same method names — checked below). */
function fakeRepo({ customers = {}, state = null, complaints = [] } = {}) {
  const rows = new Map(complaints.map((c) => [c.externalNo, { id: `id-${c.externalNo}`, customerId: 'c', ...c }]))
  const events = []
  let sync = state
  const deleted = []
  return {
    rows, events, deleted,
    get state() { return sync },
    async matchCustomers(usernames) {
      return new Map(usernames.map((u) => u.toLowerCase()).filter((u) => customers[u]).map((u) => [u, customers[u]]))
    },
    async findByExternalNos(nos) {
      return nos.filter((n) => rows.has(n)).map((n) => rows.get(n))
    },
    async saveComplaint({ existingId, customerId, fields, events: evs }) {
      const row = { ...(existingId ? rows.get(fields.externalNo) : {}), ...fields, customerId, id: existingId ?? `id-${fields.externalNo}` }
      rows.set(fields.externalNo, row)
      events.push(...evs.map((e) => ({ ...e, externalNo: fields.externalNo })))
      return row
    },
    async listOpenExternalNos() {
      return [...rows.values()].filter((r) => ['PENDING', 'WAITING_CUSTOMER'].includes(r.status)).map((r) => r.externalNo)
    },
    async deleteClosedBefore(before) {
      deleted.push(before)
      return { count: 0 }
    },
    async replaceRemarks() {},
    async getSyncState() {
      return sync
    },
    async saveSyncState(_id, data) {
      sync = { ...(sync ?? {}), ...data }
      return sync
    },
  }
}

const make = (source, repo, extra = {}) =>
  createComplaintPoller({ source, repo, now: () => NOW, log: { info() {}, warn() {}, error() {} }, ...extra })

describe('complaint poller — fakes match the real code', () => {
  it('every method the fake repo offers exists on the real repository', () => {
    const fake = Object.keys(fakeRepo()).filter((k) => typeof fakeRepo()[k] === 'function')
    for (const m of fake) expect(typeof complaintsRepository[m], m).toBe('function')
  })
  it('the fake source has the methods the Synnefo source provides', () => {
    const real = createSynnefoComplaintSource({ getClient: () => ({ enabled: true }) })
    for (const m of ['changedPage', 'openPage', 'findOne', 'remarks']) expect(typeof real[m], m).toBe('function')
    expect(real.pageSize).toBe(25)
  })
})

describe('complaint poller — first run (backfill)', () => {
  it('reads the change feed back 7 days, stores only our customers, and stays silent', async () => {
    const feed = [
      complaint(1, { modifiedAt: at(5) }),
      complaint(2, { modifiedAt: at(60 * 24 * 3) }),
      complaint(3, { modifiedAt: at(60 * 24 * 8) }), // older than 7 days: not read
    ]
    const repo = fakeRepo({ customers: { user1: 'cust1', user3: 'cust3' } })
    const source = fakeSource({ feed })
    const res = await make(source, repo).tick()

    expect([...repo.rows.keys()]).toEqual(['COMP1']) // user2 isn't ours; COMP3 is too old
    expect(res).toMatchObject({ saved: 1, skippedUnmatched: 1 })
    expect(repo.events).toEqual([expect.objectContaining({ kind: 'RAISED', externalNo: 'COMP1', notifiedAt: new Date(NOW) })])
    expect(repo.state).toMatchObject({ state: 'OK', consecutiveFailures: 0, backfilledAt: new Date(NOW), watermark: at(5) })
  })

  it('pages back until it passes the 7-day line', async () => {
    const feed = Array.from({ length: 60 }, (_, i) => complaint(100 + i, { modifiedAt: at(i * 60 * 4) })) // every 4 h
    const source = fakeSource({ feed })
    await make(source, fakeRepo()).tick()
    const changed = source.calls.filter((c) => c[0] === 'changed').map((c) => c[1])
    expect(changed).toEqual([1, 2]) // page 2 already reaches back past 7 days (row 42 = 7 days)
  })

  it('also brings in open complaints older than 7 days (reconcile runs after the backfill)', async () => {
    const oldOpen = complaint(9, { modifiedAt: at(60 * 24 * 30), raisedAt: at(60 * 24 * 30) })
    const repo = fakeRepo({ customers: { user9: 'cust9' } })
    const source = fakeSource({ open: { PENDING: [oldOpen], WAITING_CUSTOMER: [] } })
    await make(source, repo).tick()
    expect(repo.rows.has('COMP9')).toBe(true)
    expect(repo.state.lastReconcileAt).toEqual(new Date(NOW))
  })
})

describe('complaint poller — every minute', () => {
  const ready = (over = {}) => ({ state: 'OK', consecutiveFailures: 0, backfilledAt: at(60), watermark: at(10), lastReconcileAt: at(2), ...over })

  it('reads only page 1 when the watermark is on it, and raises events for new and changed complaints', async () => {
    const known = complaint(1, { modifiedAt: at(20), status: 'PENDING', statusText: 'Pending' })
    const repo = fakeRepo({ customers: { user1: 'c1', user2: 'c2', user3: 'c3' }, state: ready(), complaints: [known] })
    const feed = [
      complaint(2, { modifiedAt: at(1) }), // new
      complaint(1, { modifiedAt: at(2), status: 'CLOSED', statusText: 'Closed', assignedTo: 'FIELD ENGINEER 1' }), // changed
      complaint(3, { modifiedAt: at(15) }), // older than the watermark: stop
    ]
    const source = fakeSource({ feed })
    await make(source, repo).tick()

    expect(source.calls).toEqual([['changed', 1]])
    expect(repo.events.map((e) => [e.kind, e.externalNo, e.fromStatus ?? null, e.toStatus ?? null])).toEqual([
      ['RAISED', 'COMP2', null, 'PENDING'],
      ['STATUS_CHANGED', 'COMP1', 'PENDING', 'CLOSED'],
      ['REASSIGNED', 'COMP1', null, null],
    ])
    expect(repo.events.every((e) => e.notifiedAt == null)).toBe(true) // live changes may notify (later)
    expect(repo.rows.has('COMP3')).toBe(false)
    expect(repo.state.watermark).toEqual(at(1))
  })

  it('does not rewrite a complaint that has not changed', async () => {
    const known = complaint(1, { modifiedAt: at(10) })
    const repo = fakeRepo({ customers: { user1: 'c1' }, state: ready(), complaints: [{ ...known, customerId: 'c1' }] })
    let saves = 0
    const save = repo.saveComplaint
    repo.saveComplaint = (args) => { saves += 1; return save(args) }
    await make(fakeSource({ feed: [known] }), repo).tick()
    expect(saves).toBe(0)
    expect(repo.events).toEqual([])
  })

  it('follows a burst onto the next pages, but never past the page cap', async () => {
    const feed = Array.from({ length: 80 }, (_, i) => complaint(200 + i, { modifiedAt: at(1 + i * 0.01) }))
    const source = fakeSource({ feed })
    const repo = fakeRepo({ state: ready({ watermark: at(10) }) })
    await make(source, repo, { maxFeedPages: 2 }).tick()
    expect(source.calls.filter((c) => c[0] === 'changed').map((c) => c[1])).toEqual([1, 2])
    // It didn't reach the watermark, so the next tick re-reads the last 7 days instead of leaving a gap.
    expect(repo.state.backfilledAt).toBeNull()
  })

  it('reconciles every 10 min: an open complaint missing from the open lists is looked up one by one', async () => {
    const stale = complaint(5, { modifiedAt: at(60) })
    const repo = fakeRepo({ customers: { user5: 'c5' }, state: ready({ lastReconcileAt: at(11) }), complaints: [stale] })
    const closedNow = complaint(5, { modifiedAt: at(60), status: 'RESOLVED', statusText: 'Resolved' }) // Modified On not bumped
    const source = fakeSource({ one: { COMP5: closedNow } })
    await make(source, repo).tick()
    expect(source.calls).toContainEqual(['one', 'COMP5'])
    expect(repo.rows.get('COMP5').status).toBe('RESOLVED')
    expect(repo.events.map((e) => e.kind)).toEqual(['STATUS_CHANGED'])
  })

  it('skips the reconcile when the last one was under 10 min ago', async () => {
    const source = fakeSource()
    await make(source, fakeRepo({ state: ready({ lastReconcileAt: at(3) }) })).tick()
    expect(source.calls.some((c) => c[0] === 'open')).toBe(false)
  })

  it('cleans up closed complaints older than 7 days, once a day', async () => {
    const repo = fakeRepo({ state: ready() })
    const poller = make(fakeSource(), repo)
    await poller.tick()
    await poller.tick()
    expect(repo.deleted).toEqual([new Date(NOW - 7 * 24 * 60 * 60_000)])
  })
})

describe('complaint poller — failures', () => {
  const ready = { state: 'OK', consecutiveFailures: 0, backfilledAt: at(60), watermark: at(10), lastReconcileAt: at(2) }

  it('a failed poll changes no complaints and records a fixed message', async () => {
    const repo = fakeRepo({ state: ready })
    const res = await make(fakeSource({ fail: new SynnefoRequestError() }), repo).tick()
    expect(res.error).toBe('Synnefo did not answer')
    expect(repo.rows.size).toBe(0)
    expect(repo.state).toMatchObject({ consecutiveFailures: 1, lastError: 'Synnefo did not answer', state: 'OK', watermark: at(10) })
  })

  it('five failures in a row mark the sync DEGRADED; the next success clears it', async () => {
    const repo = fakeRepo({ state: { ...ready, consecutiveFailures: 4 } })
    await make(fakeSource({ fail: new SynnefoLayoutError() }), repo).tick()
    expect(repo.state).toMatchObject({ state: 'DEGRADED', consecutiveFailures: 5, lastError: 'Synnefo page layout changed' })
    await make(fakeSource(), repo).tick()
    expect(repo.state).toMatchObject({ state: 'OK', consecutiveFailures: 0, lastError: null, lastOkAt: new Date(NOW) })
  })

  it('a login failure stops the poller until the server restarts', async () => {
    const repo = fakeRepo({ state: ready })
    const poller = make(fakeSource({ fail: new SynnefoLoginError() }), repo)
    await poller.tick()
    expect(repo.state.state).toBe('STOPPED')
    expect(await poller.tick()).toMatchObject({ skipped: 'stopped' })
  })

  it('never runs two ticks at once', async () => {
    let release
    const gate = new Promise((r) => { release = r })
    const source = fakeSource()
    const slow = source.changedPage
    source.changedPage = async (p) => { await gate; return slow(p) }
    const poller = make(source, fakeRepo({ state: ready }))
    const first = poller.tick()
    expect(await poller.tick()).toMatchObject({ skipped: 'running' })
    release()
    await first
  })
})
