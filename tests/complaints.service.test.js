import { describe, it, expect } from 'vitest'
import { createComplaintsService, ageBucket } from '../src/modules/complaints/complaints.service.js'
import { complaintsRepository as realRepo } from '../src/modules/complaints/complaints.repository.js'

// The remarks-on-open behaviour, with fakes (the route test covers scope and the list).
const NOW = Date.parse('2026-10-26T08:00:00Z')

function setup({ remarks, remarksFetchedAt = null, deadline = 20, inScope = true }) {
  const stored = { list: [], fetchedAt: remarksFetchedAt, reads: 0 }
  const repo = {
    async findDetail(id) {
      stored.reads += 1
      return {
        id, externalNo: 'COMP1', status: 'PENDING', remarksFetchedAt: stored.fetchedAt,
        customer: { id: 'c1', name: 'C', username: 'u', mobile: null, buildingId: 'b1', building: { id: 'b1', zoneId: 'z1', createdById: 'u0', source: 'COVERAGE', permissionApproval: null }, wing: null },
        events: [], remarks: stored.list,
      }
    },
    async replaceRemarks(_id, list, at) {
      stored.list = list
      stored.fetchedAt = at
    },
    async getSyncState() {
      return null
    },
  }
  let calls = 0
  const source = { enabled: true, remarks: async (no) => { calls += 1; return remarks(no) } }
  const service = createComplaintsService({
    complaintsRepository: repo,
    customerRepository: { listBuildingsWithCustomers: async () => [] },
    // The cheap read rule — never the full building load (audit, 1 Dec 2026).
    buildingService: { readScope: async () => () => inScope, getBuilding: async () => { throw new Error('full building load') } },
    getSource: () => source,
    now: () => NOW,
    ...(deadline === undefined ? {} : { remarksDeadlineMs: deadline }),
  })
  return { service, stored, calls: () => calls }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const answer = { found: true, remarks: [{ kind: 'Complain Register', text: 'x', by: 'A', at: null }] }

describe('complaint page — remarks from the source', () => {
  it('returns fresh remarks when the source answers in time', async () => {
    const { service } = setup({ remarks: async () => answer })
    const d = await service.getComplaint('k1', { role: 'ADMIN' })
    expect(d.remarks.map((r) => r.kind)).toEqual(['Complain Register'])
    expect(d).toMatchObject({ remarksStale: false, remarksRefreshing: false })
  })

  it('stops waiting at the deadline but keeps the fetch going, and stores its answer', async () => {
    const { service, stored } = setup({ remarks: async () => { await sleep(60); return answer } })
    const d = await service.getComplaint('k1', { role: 'ADMIN' })
    expect(d).toMatchObject({ remarks: [], remarksRefreshing: true, remarksStale: false })
    await sleep(80)
    expect(stored.list).toHaveLength(1) // the background fetch finished and saved
  })

  it('two opens at once share one source request', async () => {
    const { service, calls } = setup({ remarks: async () => { await sleep(30); return answer } })
    await Promise.all([service.getComplaint('k1', { role: 'ADMIN' }), service.getComplaint('k1', { role: 'ADMIN' })])
    await sleep(40)
    expect(calls()).toBe(1)
  })

  it('a failing source marks the stored remarks stale', async () => {
    const { service } = setup({ remarks: async () => { throw new Error('down') } })
    expect(await service.getComplaint('k1', { role: 'ADMIN' })).toMatchObject({ remarksStale: true, remarksRefreshing: false })
  })

  it('does not ask the source again within 5 minutes', async () => {
    const { service, calls } = setup({ remarks: async () => answer, remarksFetchedAt: new Date(NOW - 60_000) })
    await service.getComplaint('k1', { role: 'ADMIN' })
    expect(calls()).toBe(0)
  })
})

describe('complaint page speed (audit, 1 Dec 2026: 2.4 s waiting for Synnefo)', () => {
  it('by default answers at once with the stored remarks while the source is slow', async () => {
    const { service } = setup({ deadline: undefined, remarks: async () => { await sleep(1500); return answer } })
    const t = Date.now()
    const d = await service.getComplaint('k1', { role: 'ADMIN' })
    expect(Date.now() - t).toBeLessThan(500)
    expect(d).toMatchObject({ remarksRefreshing: true })
  })
  it('out of scope is still a 404, decided from the building fields the complaint already has', async () => {
    const { service } = setup({ inScope: false, remarks: async () => answer })
    await expect(service.getComplaint('k1', { role: 'TECHNICIAN', id: 'u9' })).rejects.toMatchObject({ status: 404 })
  })
  it('a refresh in time does not read the whole complaint again', async () => {
    const { service, stored } = setup({ remarks: async () => answer })
    const d = await service.getComplaint('k1', { role: 'ADMIN' })
    expect(d.remarks).toHaveLength(1)
    expect(stored.reads).toBe(1)
  })
})

describe('complaint age buckets (spec 2026-12-21)', () => {
  const H = 3600_000
  const at = (h) => new Date(NOW - h * H)
  const open = (h) => ({ status: 'PENDING', raisedAt: at(h), modifiedAt: at(h) })

  it('an open complaint is aged up to now, at the bucket edges', () => {
    expect(ageBucket(open(0), NOW)).toBe('lt2')
    expect(ageBucket(open(1.99), NOW)).toBe('lt2')
    expect(ageBucket(open(2), NOW)).toBe('2to4')
    expect(ageBucket(open(4), NOW)).toBe('4to8')
    expect(ageBucket(open(8), NOW)).toBe('8to12')
    expect(ageBucket(open(12), NOW)).toBe('12to24')
    expect(ageBucket(open(23.99), NOW)).toBe('12to24')
    expect(ageBucket(open(24), NOW)).toBe('gt24')
    expect(ageBucket({ ...open(3), status: 'WAITING_CUSTOMER' }, new Date(NOW))).toBe('2to4')
  })

  it('a finished complaint is aged up to when it was last modified', () => {
    expect(ageBucket({ status: 'CLOSED', raisedAt: at(30), modifiedAt: at(29) }, NOW)).toBe('lt2')
    expect(ageBucket({ status: 'RESOLVED', raisedAt: at(30), modifiedAt: at(20) }, NOW)).toBe('8to12')
  })
})

describe('GET /complaints list — done and age (fakes)', () => {
  const H = 3600_000
  const ageRows = [
    { id: 'a', status: 'PENDING', raisedAt: new Date(NOW - 1 * H), modifiedAt: new Date(NOW - 1 * H) },
    { id: 'b', status: 'PENDING', raisedAt: new Date(NOW - 3 * H), modifiedAt: new Date(NOW - 3 * H) },
    { id: 'c', status: 'CLOSED', raisedAt: new Date(NOW - 30 * H), modifiedAt: new Date(NOW - 29.5 * H) },
    { id: 'd', status: 'RESOLVED', raisedAt: new Date(NOW - 50 * H), modifiedAt: new Date(NOW - 10 * H) },
  ]

  function listSetup() {
    const seen = {}
    const repo = {
      async listPage(args) { seen.page = args; return [] },
      async count(where) { if (!seen.count) seen.count = where; return 0 },
      async countByStatus() { return {} },
      async distinctTypes() { return [] },
      async listAgeRows(where) { seen.ageWhere = where; return ageRows },
      async getSyncState() { return null },
    }
    const service = createComplaintsService({
      complaintsRepository: repo,
      customerRepository: {},
      buildingService: {},
      getSource: () => null,
      now: () => NOW,
      customerScope: { of: async () => ({ buildings: [], where: async () => ({ zone: 'mine' }) }) },
    })
    const query = (over) => ({ status: 'all', page: 1, pageSize: 30, ...over })
    return { service, seen, query }
  }

  it('every fake method exists on the real repository', () => {
    for (const m of ['listPage', 'count', 'countByStatus', 'distinctTypes', 'listAgeRows', 'getSyncState']) {
      expect(typeof realRepo[m], m).toBe('function')
    }
  })

  it('counts.ages splits the list (all six buckets), without the age filter', async () => {
    const { service, seen, query } = listSetup()
    const res = await service.listComplaints(query({ age: '2to4' }), { role: 'ADMIN' })
    expect(res.counts.ages).toEqual({ lt2: 2, '2to4': 1, '4to8': 0, '8to12': 0, '12to24': 0, gt24: 1 })
    expect(JSON.stringify(seen.ageWhere)).not.toContain('"in":["b"]')
    // the age filter narrows rows and total to the matching ids
    expect(seen.page.where).toEqual({ AND: [expect.anything(), { id: { in: ['b'] } }] })
    expect(seen.count).toEqual(seen.page.where)
  })

  it('without age, rows are not narrowed by id', async () => {
    const { service, seen, query } = listSetup()
    await service.listComplaints(query(), { role: 'ADMIN' })
    expect(JSON.stringify(seen.page.where)).not.toContain('"id"')
  })

  it('status=done = resolved or closed, newest modified first', async () => {
    const { service, seen, query } = listSetup()
    await service.listComplaints(query({ status: 'done' }), { role: 'ADMIN' })
    expect(JSON.stringify(seen.page.where)).toContain('{"status":{"in":["RESOLVED","CLOSED"]}}')
    expect(seen.page.orderBy).toEqual([{ modifiedAt: 'desc' }, { id: 'asc' }])
  })
})
