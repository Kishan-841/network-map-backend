import { describe, it, expect } from 'vitest'
import { createComplaintsService } from '../src/modules/complaints/complaints.service.js'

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
