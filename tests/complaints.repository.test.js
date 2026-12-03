import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { prisma } from '../src/lib/prisma.js'
import { complaintsRepository as repo } from '../src/modules/complaints/complaints.repository.js'

const S = `cmpl-${Date.now()}`
const USER = `${S}-u`
const SYNC_ID = `${S}-sync`
let zone, building, c1, c2

const fields = (n, over = {}) => ({
  externalNo: `COMP${S.replace(/\D/g, '')}${n}`,
  externalId: String(n),
  username: `${S}-user${n}`,
  customerName: 'Test',
  mobile: '9000000001',
  flatNo: null,
  address: null,
  buildingText: 'TEST TOWER',
  networkZone: 'TEST ZONE',
  operatorName: null,
  description: 'Internet not working',
  type: 'Internet Not Working',
  channel: 'System',
  assignedTo: null,
  addedBy: 'AGENT',
  raisedAt: new Date('2026-10-26T07:00:00Z'),
  modifiedBy: null,
  modifiedAt: new Date('2026-10-26T07:00:00Z'),
  status: 'PENDING',
  statusText: 'Pending',
  openFor: '0:0:1',
  ...over,
})

beforeAll(async () => {
  await prisma.user.create({ data: { id: USER, name: 'U', email: `${USER}@t.local`, passwordHash: 'x', role: 'ADMIN' } })
  zone = await prisma.zone.create({ data: { name: `${S} Zone`, city: 'Test' } })
  building = await prisma.building.create({
    data: { buildingName: `${S} Tower`, formattedAddress: 'x', latitude: 18.5, longitude: 73.8, zoneId: zone.id, createdById: USER },
  })
  c1 = await prisma.customer.create({ data: { buildingId: building.id, name: 'C1', mobile: '9900001', username: `${S}-user1` } })
  c2 = await prisma.customer.create({ data: { buildingId: building.id, name: 'C2', mobile: '9900002', username: `${S}-USER2` } })
  // Two customers sharing a username → ambiguous, never matched.
  await prisma.customer.create({ data: { buildingId: building.id, name: 'D1', mobile: '9900003', username: `${S}-dup` } })
  await prisma.customer.create({ data: { buildingId: building.id, name: 'D2', mobile: '9900004', username: `${S}-DUP` } })
})

afterAll(async () => {
  await prisma.complaint.deleteMany({ where: { username: { startsWith: S, mode: 'insensitive' } } })
  await prisma.complaintSyncState.deleteMany({ where: { id: SYNC_ID } })
  await prisma.customer.deleteMany({ where: { buildingId: building.id } })
  await prisma.building.deleteMany({ where: { id: building.id } })
  await prisma.user.deleteMany({ where: { id: USER } })
  await prisma.zone.delete({ where: { id: zone.id } })
})

describe('complaintsRepository', () => {
  it('has every method the poller, service and their fakes use', () => {
    for (const m of ['matchCustomers', 'findByExternalNos', 'saveComplaint', 'listOpenExternalNos', 'deleteClosedBefore',
      'replaceRemarks', 'getSyncState', 'saveSyncState']) {
      expect(typeof repo[m], m).toBe('function')
    }
  })

  it('matches usernames to exactly one customer, case-insensitively; ambiguous and unknown ones are left out', async () => {
    const m = await repo.matchCustomers([`${S}-USER1`, `${S}-user2`, `${S}-dup`, `${S}-nobody`])
    expect(m.get(`${S}-user1`.toLowerCase())).toBe(c1.id)
    expect(m.get(`${S}-user2`.toLowerCase())).toBe(c2.id)
    expect(m.has(`${S}-dup`.toLowerCase())).toBe(false)
    expect(m.has(`${S}-nobody`.toLowerCase())).toBe(false)
    expect((await repo.matchCustomers([])).size).toBe(0)
  })

  it('saves a new complaint with its events, then updates it in place', async () => {
    const f = fields(1)
    const created = await repo.saveComplaint({ customerId: c1.id, fields: f, events: [{ kind: 'RAISED', toStatus: 'PENDING', at: f.raisedAt }] })
    expect(created.externalNo).toBe(f.externalNo)

    const [found] = await repo.findByExternalNos([f.externalNo])
    expect(found).toMatchObject({ id: created.id, status: 'PENDING', assignedTo: null })

    const later = new Date('2026-10-26T09:00:00Z')
    await repo.saveComplaint({
      existingId: created.id,
      customerId: c1.id,
      fields: { ...f, status: 'CLOSED', statusText: 'Closed', modifiedAt: later },
      events: [{ kind: 'STATUS_CHANGED', fromStatus: 'PENDING', toStatus: 'CLOSED', at: later }],
    })
    const row = await prisma.complaint.findUnique({ where: { id: created.id }, include: { events: { orderBy: { at: 'asc' } } } })
    expect(row.status).toBe('CLOSED')
    expect(row.events.map((e) => e.kind)).toEqual(['RAISED', 'STATUS_CHANGED'])
    expect(await prisma.complaint.count({ where: { externalNo: f.externalNo } })).toBe(1)
  })

  it('lists open complaint numbers and deletes only closed ones older than the cutoff', async () => {
    const open = fields(2, { modifiedAt: new Date('2026-01-01T00:00:00Z') })
    const oldClosed = fields(3, { status: 'CLOSED', statusText: 'Closed', modifiedAt: new Date('2026-01-01T00:00:00Z') })
    const newClosed = fields(4, { status: 'RESOLVED', statusText: 'Resolved', modifiedAt: new Date('2026-10-26T00:00:00Z') })
    for (const f of [open, oldClosed, newClosed]) await repo.saveComplaint({ customerId: c2.id, fields: f, events: [] })

    expect(await repo.listOpenExternalNos()).toEqual(expect.arrayContaining([open.externalNo]))
    expect(await repo.listOpenExternalNos()).not.toContain(oldClosed.externalNo)

    await repo.deleteClosedBefore(new Date('2026-10-01T00:00:00Z'))
    const left = (await repo.findByExternalNos([open.externalNo, oldClosed.externalNo, newClosed.externalNo])).map((r) => r.externalNo)
    expect(left.sort()).toEqual([open.externalNo, newClosed.externalNo].sort())
  })

  it('replaces the remarks timeline and stamps when it was fetched', async () => {
    const f = fields(5)
    const c = await repo.saveComplaint({ customerId: c1.id, fields: f, events: [] })
    const at = new Date('2026-10-26T10:00:00Z')
    await repo.replaceRemarks(c.id, [{ kind: 'Complain Register', text: 'a', by: 'X', at }, { kind: 'Close', text: 'b', by: 'Y', at: null }], at)
    await repo.replaceRemarks(c.id, [{ kind: 'Complain Register', text: 'a', by: 'X', at }], at)
    const row = await prisma.complaint.findUnique({ where: { id: c.id }, include: { remarks: { orderBy: { position: 'asc' } } } })
    expect(row.remarks.map((r) => r.kind)).toEqual(['Complain Register'])
    expect(row.remarksFetchedAt?.toISOString()).toBe(at.toISOString())
  })

  it('keeps one sync-state row per source', async () => {
    expect(await repo.getSyncState(SYNC_ID)).toBeNull()
    await repo.saveSyncState(SYNC_ID, { state: 'OK', consecutiveFailures: 0 })
    await repo.saveSyncState(SYNC_ID, { consecutiveFailures: 2, lastError: 'Synnefo did not answer' })
    expect(await repo.getSyncState(SYNC_ID)).toMatchObject({ state: 'OK', consecutiveFailures: 2, lastError: 'Synnefo did not answer' })
  })

  it('deleting a customer removes their complaints', async () => {
    const tmp = await prisma.customer.create({ data: { buildingId: building.id, name: 'T', mobile: '9900009', username: `${S}-tmp` } })
    const f = fields(6, { username: `${S}-tmp` })
    await repo.saveComplaint({ customerId: tmp.id, fields: f, events: [{ kind: 'RAISED', toStatus: 'PENDING', at: f.raisedAt }] })
    await prisma.customer.delete({ where: { id: tmp.id } })
    expect(await repo.findByExternalNos([f.externalNo])).toEqual([])
  })
})
