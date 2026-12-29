import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { prisma } from '../src/lib/prisma.js'
import { createHrmsClient } from '../src/lib/hrms/client.js'
import { createHrmsSync } from '../src/modules/attendance/hrms-sync.js'
import { FAKE_LOGIN, startFakeHrms } from './helpers/fake-hrms.js'

// Copying attendance from the HRMS (spec 2026-12-29-hrms-attendance-design), against a stand-in HRMS.
const S = `hs${Date.now()}`
const ID = { asha: `${S}A`, left: `${S}L`, ghost: `${S}G`, ravi: `${S}R` }
const stateId = `${S}-state`
let clock = new Date('2026-12-29T06:00:00Z')
let hrms
let sync
const day = (employeeId, date) => prisma.hrmsDay.findUnique({ where: { employeeId_date: { employeeId, date: new Date(date) } } })
const person = (employeeId) => prisma.hrmsPerson.findUnique({ where: { employeeId } })
const make = (login = FAKE_LOGIN) =>
  createHrmsSync({ client: createHrmsClient({ url: hrms.url, ...login, minGapMs: 0, now: () => clock }), now: () => clock, where: { id: { startsWith: S } }, stateId })

beforeAll(async () => {
  const user = (n, role, employeeId, extra = {}) => prisma.user.create({ data: { id: `${S}-${n}`, name: `${S} ${n}`, email: `${S}-${n}@t.local`, passwordHash: 'x', role, employeeId, ...extra } })
  await user('asha', 'TECHNICIAN', ID.asha.toLowerCase()) // typed in another case than the HRMS has it
  await user('asha2', 'TEAM_LEADER', ID.asha.toLowerCase()) // the same person's second login
  await user('left', 'TECHNICIAN', ID.left)
  await user('ghost', 'TECHNICIAN', ID.ghost)
  await user('ravi', 'SALES_EXECUTIVE', ID.ravi)
  await user('noid', 'TECHNICIAN', null)
  await user('admin', 'ADMIN', ID.ravi)
})
beforeEach(async () => {
  clock = new Date('2026-12-29T06:00:00Z')
  hrms = await startFakeHrms({
    today: '2026-12-29',
    people: [
      { code: 'T10', name: 'First Person', days: {} },
      { code: ID.asha, name: 'Asha Kale', days: { '2026-12-28': ['In:09:30 AM', 'Out:07:00 PM', 'InOut:P'], '2026-12-29': ['In:09:18 AM', 'InOut:ABSHD'], '2026-11-30': ['Leave:PL [SUBMIT]'] } },
      { code: ID.left, name: 'Left Person', leftOn: '2025-12-31', days: {} },
      { code: ID.ravi, name: 'Ravi More', days: { '2026-12-29': ['InOut:WEO'] } },
    ],
  })
  sync = make()
})
afterEach(async () => {
  await hrms.close()
  await prisma.hrmsDay.deleteMany({ where: { employeeId: { startsWith: S } } })
  await prisma.hrmsPerson.deleteMany({ where: { employeeId: { startsWith: S } } })
  await prisma.complaintSyncState.deleteMany({ where: { id: stateId } })
})
afterAll(async () => {
  await prisma.user.deleteMany({ where: { id: { startsWith: S } } })
  await prisma.$disconnect()
})
const asha = ID.asha.toLowerCase()

describe('the HRMS copy', () => {
  it('copies this month and the one before, for each linked employee ID once', async () => {
    const r = await sync.run()
    expect(r).toMatchObject({ ok: true, people: 3, notFound: 1, failed: 0 })
    expect((await day(asha, '2026-12-28')).outAt.toISOString()).toBe('2026-12-28T13:30:00.000Z')
    expect(await day(asha, '2026-12-29')).toMatchObject({ items: ['In:09:18 AM', 'InOut:ABSHD'], outAt: null })
    expect((await day(asha, '2026-11-30')).items).toEqual(['Leave:PL [SUBMIT]'])
    expect(hrms.log.reads.filter((x) => x.startsWith(ID.asha))).toEqual([`${ID.asha} 2026-12`, `${ID.asha} 2026-11`])
    expect(await person(asha)).toMatchObject({ found: true, name: 'Asha Kale', leftOn: null })
  })
  it('says who left and which IDs the HRMS does not have', async () => {
    await sync.run()
    expect((await person(ID.left)).leftOn.toISOString().slice(0, 10)).toBe('2025-12-31')
    expect(await person(ID.ghost)).toMatchObject({ found: false, name: null })
  })
  it('the next run reads this month only, and writes only what changed', async () => {
    await sync.run()
    hrms.log.reads.length = 0
    clock = new Date('2026-12-29T14:00:00Z')
    hrms.people[1].days['2026-12-29'] = ['In:09:18 AM', 'Out:07:05 PM', 'InOut:P']
    sync = make()
    const lastState = await prisma.complaintSyncState.update({ where: { id: stateId }, data: { lastReconcileAt: new Date('2026-12-29T13:00:00Z') } })
    expect(lastState.lastError).toBe(null)
    expect((await sync.run()).written).toBe(1)
    expect(hrms.log.reads).toEqual([`${ID.asha} 2026-12`, `${ID.left} 2026-12`, `${ID.ravi} 2026-12`].sort((a, b) => hrms.log.reads.indexOf(a) - hrms.log.reads.indexOf(b)))
    expect((await day(asha, '2026-12-29')).outAt.toISOString()).toBe('2026-12-29T13:35:00.000Z')
  })
  it('a leave taken back in the HRMS is taken back here', async () => {
    await sync.run()
    hrms.people[3].days['2026-12-29'] = []
    await sync.run()
    expect((await day(ID.ravi, '2026-12-29')).items).toEqual([])
  })
  it("a page showing someone else changes nothing, and the admin is told", async () => {
    await sync.run()
    const before = await person(asha)
    hrms.control.wrongPersonFor = ID.asha
    clock = new Date('2026-12-29T06:10:00Z')
    expect((await sync.run()).failed).toBe(1)
    expect((await day(asha, '2026-12-28')).items).toContain('InOut:P')
    expect((await person(asha)).syncedAt).toEqual(before.syncedAt)
    expect((await sync.state()).lastError).toBe('1 person could not be read')
  })
  it('a refused login keeps what we had and records only a fixed message', async () => {
    await sync.run()
    const bad = make({ ...FAKE_LOGIN, password: 'secret-typo' })
    expect(await bad.run()).toMatchObject({ ok: false, error: 'HRMS login failed' })
    const s = await bad.state()
    expect(s).toMatchObject({ lastError: 'HRMS login failed', consecutiveFailures: 1 })
    expect(JSON.stringify(s)).not.toContain('secret')
    expect(await day(asha, '2026-12-28')).not.toBe(null)
  })
  it('two calls at once are one run', async () => {
    const [a, b] = await Promise.all([sync.run(), sync.run()])
    expect(a).toBe(b)
    expect(hrms.log.logins).toBe(1)
  })
})
