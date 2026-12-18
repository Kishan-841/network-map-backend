import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { prisma } from '../src/lib/prisma.js'
import { createSalesDashboardService } from '../src/modules/sales-dashboard/sales-dashboard.service.js'

// Spec 2026-12-09-sales-activation-dashboard §5–§6. Rows: users @sa-test.local, activations TST-SA-V*. Sales-person names
// here ("Svcravi Patil") must not appear in other files: activations of every file share the month.
const NOW = new Date('2026-12-09T08:00:00Z') // 9 Dec 13:30 IST
const service = createSalesDashboardService({ now: () => NOW })
const EMAIL = { endsWith: '@sa-test.local' }
const ACTS = { username: { startsWith: 'TST-SA-V' } }
let u = {}
const actor = (user) => ({ id: user.id, role: user.role })

async function clean() {
  await prisma.synnefoActivation.deleteMany({ where: ACTS })
  await prisma.customer.deleteMany({ where: ACTS })
  const users = await prisma.user.findMany({ where: { email: EMAIL }, select: { id: true } })
  const ids = users.map((x) => x.id)
  await prisma.salesTarget.deleteMany({ where: { userId: { in: ids } } })
  await prisma.synnefoNameClaim.deleteMany({ where: { userId: { in: ids } } })
  await prisma.user.updateMany({ where: { email: EMAIL }, data: { teamLeaderId: null, managerId: null } })
  await prisma.user.deleteMany({ where: { email: EMAIL } })
}
const mk = (key, role, name, extra = {}) =>
  prisma.user.create({ data: { email: `${key}@sa-test.local`, name, role, passwordHash: 'x', ...extra } })
const activation = (n, iso, salesPerson, planPrice = '1779.66') =>
  prisma.synnefoActivation.create({
    data: { username: `TST-SA-V${n}`, activatedAt: new Date(iso), salesPerson, salesPersonKey: salesPerson?.trim().replace(/\s+/g, ' ').toLowerCase() ?? null,
      planPrice, planName: 'P100', zone: 'Z', operatorName: 'OP', customerName: `Cust ${n}`, syncedAt: NOW,
      mobile: '9800000000', productName: 'FTTH 100', sgst: '160.17', cgst: '160.17', expiresAt: new Date('2027-06-02T00:00:00Z'), activatedBy: 'ops1', serialNumber: 'SN-SECRET', securityDeposit: '500' },
  })

beforeAll(async () => {
  await clean()
  u.admin = await mk('admin', 'ADMIN', 'SA Admin')
  u.sm = await mk('sm', 'SALES_MANAGER', 'SA Manager')
  u.tl = await mk('tl', 'TEAM_LEADER', 'SA Leader', { managerId: u.sm.id })
  u.se1 = await mk('se1', 'SALES_EXECUTIVE', 'Ravi Patil', { managerId: u.sm.id, teamLeaderId: u.tl.id })
  u.se2 = await mk('se2', 'SALES_EXECUTIVE', 'Priya Shah', { managerId: u.sm.id, teamLeaderId: u.tl.id })
  u.direct = await mk('direct', 'SALES_EXECUTIVE', 'Direct Dev', { managerId: u.sm.id })
  u.gone = await mk('gone', 'SALES_EXECUTIVE', 'Gone Guy', { managerId: u.sm.id, teamLeaderId: u.tl.id, isActive: false })
  u.tl2 = await mk('tl2', 'TEAM_LEADER', 'Other Leader')
  u.surveyor = await mk('surv', 'SURVEYOR', 'SA Surveyor')
  await activation(1, '2026-12-02T05:00:00Z', 'SVCRAVI  patil')
  await activation(2, '2026-12-02T09:00:00Z', 'Svcravi Patil')
  await activation(3, '2026-12-05T05:00:00Z', 'Svcravi Patil')
  await activation(4, '2026-12-06T05:00:00Z', null)
  await activation(5, '2026-12-07T05:00:00Z', 'TL Self Sale')
  await activation(6, '2026-11-20T05:00:00Z', 'Svcravi Patil')
  await service.setSynnefoName(actor(u.admin), { userId: u.se1.id, synnefoName: 'Svcravi Patil' })
  await service.setSynnefoName(actor(u.admin), { userId: u.tl.id, synnefoName: 'TL Self Sale' })
  await service.setTarget(actor(u.admin), { userId: u.se1.id, month: '2026-12', activations: 25 })
})
afterAll(clean)

describe('sales dashboard', () => {
  it("an executive's own month: target, achieved, revenue, days", async () => {
    const d = await service.dashboard(actor(u.se1), { month: '2026-12' })
    expect(d.target).toBe(25)
    expect(d.achieved).toBe(3)
    expect(d.revenue).toBe('5338.98')
    expect(d.daysElapsed).toBe(9)
    expect(d.daysWithActivation).toBe(2)
    expect(d.days).toHaveLength(9)
    expect(d.activations.map((a) => a.username)).toEqual(['TST-SA-V3', 'TST-SA-V2', 'TST-SA-V1'])
  })
  it('no target set → null', async () => {
    const d = await service.dashboard(actor(u.se2), { month: '2026-12' })
    expect(d.target).toBeNull()
    expect(d.achieved).toBe(0)
  })
  it('the first name given credits earlier months too', async () => {
    expect((await service.dashboard(actor(u.se1), { month: '2026-11' })).achieved).toBe(1)
  })
  it('a TL sees their team: themselves first, then executives; inactive with nothing is left out', async () => {
    const t = await service.team(actor(u.tl), { month: '2026-12' })
    expect(t.groups).toHaveLength(1)
    const g = t.groups[0]
    expect(g.members.map((m) => m.name)).toEqual(['SA Leader', 'Priya Shah', 'Ravi Patil'])
    expect(g.members[0].isSelf).toBe(true)
    expect(g.totals).toMatchObject({ target: 25, achieved: 4 })
  })
  it('an SM sees the TL team and a "Direct to" group', async () => {
    const t = await service.team(actor(u.sm), { month: '2026-12' })
    expect(t.groups.map((g) => g.title)).toEqual(["SA Leader's team", 'Direct to SA Manager'])
    expect(t.groups[1].members.map((m) => m.name)).toEqual(['SA Manager', 'Direct Dev'])
  })
  it('out of scope → 404; non-sales role → 403', async () => {
    await expect(service.dashboard(actor(u.tl2), { month: '2026-12', userId: u.se1.id })).rejects.toMatchObject({ status: 404 })
    await expect(service.dashboard(actor(u.se2), { month: '2026-12', userId: u.se1.id })).rejects.toMatchObject({ status: 404 })
    await expect(service.dashboard(actor(u.surveyor), { month: '2026-12' })).rejects.toMatchObject({ status: 403 })
    expect((await service.dashboard(actor(u.sm), { month: '2026-12', userId: u.se1.id })).achieved).toBe(3)
  })
  it('unassigned lists blank and unclaimed sales persons', async () => {
    const list = await service.unassigned(actor(u.admin), { month: '2026-12' })
    const mine = list.filter((a) => a.username.startsWith('TST-SA-V'))
    expect(mine.map((a) => a.username)).toEqual(['TST-SA-V4'])
  })
  it('a name held by someone else: 409 without hand-over; with it, credit splits at now', async () => {
    await expect(service.setSynnefoName(actor(u.admin), { userId: u.se2.id, synnefoName: 'svcravi patil' })).rejects.toMatchObject({ status: 409 })
    await service.setSynnefoName(actor(u.admin), { userId: u.se2.id, synnefoName: 'svcravi patil', handOver: true })
    await activation(7, '2026-12-09T09:00:00Z', 'Svcravi Patil') // after the hand-over instant (NOW)
    expect((await service.dashboard(actor(u.se1), { month: '2026-12' })).achieved).toBe(3)
    expect((await service.dashboard(actor(u.se2), { month: '2026-12' })).achieved).toBe(1)
    expect((await service.synnefoNames(actor(u.admin), { userId: u.se1.id })).current).toBeNull()
  })
  // Since 14 Dec 2026 an SM / TL sets their team's targets (spec 2026-12-14-sales-dashboard-tab): a non-sales user is
  // "not found" (404) like anyone out of scope; an executive may not set any.
  it('targets: only for sales users, valid months, not by executives', async () => {
    await expect(service.setTarget(actor(u.admin), { userId: u.surveyor.id, month: '2026-12', activations: 5 })).rejects.toMatchObject({ status: 404 })
    await expect(service.setTarget(actor(u.admin), { userId: u.se2.id, month: '2026-13', activations: 5 })).rejects.toMatchObject({ status: 400 })
    await expect(service.setTarget(actor(u.se1), { userId: u.se2.id, month: '2026-12', activations: 5 })).rejects.toMatchObject({ status: 403 })
  })
  it('months: not in the future', async () => {
    await expect(service.dashboard(actor(u.se1), { month: '2027-01' })).rejects.toMatchObject({ status: 400 })
  })
  it('names: suggestions for a user from what Synnefo uses', async () => {
    const n = await service.synnefoNames(actor(u.admin), { userId: u.tl.id })
    expect(n.current).toBe('TL Self Sale')
    expect(n.all.find((x) => x.name === 'TL Self Sale').claimedBy.id).toBe(u.tl.id)
  })
  it('a wrong pick undone (mistake) leaves no trace: the right person later gets the whole history (review I1)', async () => {
    const a = await mk('mis-a', 'SALES_EXECUTIVE', 'Mis A')
    const b = await mk('mis-b', 'SALES_EXECUTIVE', 'Mis B')
    await activation(8, '2026-12-03T05:00:00Z', 'Svcwrong Name')
    await service.setSynnefoName(actor(u.admin), { userId: a.id, synnefoName: 'Svcwrong Name' })
    expect((await service.dashboard(actor(u.admin), { month: '2026-12', userId: a.id })).achieved).toBe(1)
    await service.setSynnefoName(actor(u.admin), { userId: a.id, synnefoName: null, mistake: true })
    await service.setSynnefoName(actor(u.admin), { userId: b.id, synnefoName: 'Svcwrong Name' })
    expect((await service.dashboard(actor(u.admin), { month: '2026-12', userId: a.id })).achieved).toBe(0)
    expect((await service.dashboard(actor(u.admin), { month: '2026-12', userId: b.id })).achieved).toBe(1)
  })
  it('a hand-over undone (mistake) gives the name back to the one who had it (review I1)', async () => {
    const c = await mk('mis-c', 'SALES_EXECUTIVE', 'Mis C')
    const e = await mk('mis-e', 'SALES_EXECUTIVE', 'Mis E')
    await activation(9, '2026-12-04T05:00:00Z', 'Svcback Name')
    await service.setSynnefoName(actor(u.admin), { userId: c.id, synnefoName: 'Svcback Name' })
    await service.setSynnefoName(actor(u.admin), { userId: e.id, synnefoName: 'Svcback Name', handOver: true })
    await service.setSynnefoName(actor(u.admin), { userId: e.id, synnefoName: null, mistake: true })
    expect((await service.synnefoNames(actor(u.admin), { userId: c.id })).current).toBe('Svcback Name')
    expect((await service.synnefoNames(actor(u.admin), { userId: e.id })).current).toBeNull()
    await activation(10, '2026-12-09T10:00:00Z', 'Svcback Name') // after the undone hand-over: still C's
    expect((await service.dashboard(actor(u.admin), { month: '2026-12', userId: c.id })).achieved).toBe(2)
  })
})

// Every activation opens a details sheet on the dashboard (owner, 11 Dec 2026): its own copied fields, and the
// customer page link only for someone who may open that customer — never a link that answers "Not available".
describe('activation details', () => {
  it('each activation carries what the sheet shows, never the serial or deposit', async () => {
    const d = await service.dashboard(actor(u.se1), { month: '2026-12' })
    const a = d.activations.find((x) => x.username === 'TST-SA-V1')
    expect(a).toMatchObject({ customerName: 'Cust 1', mobile: '9800000000', productName: 'FTTH 100', sgst: '160.17', cgst: '160.17', activatedBy: 'ops1', planName: 'P100', zone: 'Z' })
    expect(a.expiresAt).toBe('2027-06-02T00:00:00.000Z')
    expect(a).not.toHaveProperty('serialNumber')
    expect(a).not.toHaveProperty('securityDeposit')
  })
  it('the customer link only when this viewer may open that customer', async () => {
    const c = await prisma.customer.create({ data: { username: 'TST-SA-V1', name: 'Cust 1', mobile: '9800000000', networkZone: 'NOWHERE ZONE' } })
    const mine = await service.dashboard(actor(u.se1), { month: '2026-12' })
    expect(mine.activations.find((x) => x.username === 'TST-SA-V1').customerId).toBeNull()
    const admin = await service.dashboard(actor(u.admin), { month: '2026-12', userId: u.se1.id })
    expect(admin.activations.find((x) => x.username === 'TST-SA-V1').customerId).toBe(c.id)
  })
})

// The Dashboard tab (spec 2026-12-14-sales-dashboard-tab): revenue target beside the number, and the summary.
describe('revenue target and summary', () => {
  it('dashboard() keeps target a number and adds revenueTarget', async () => {
    await service.setTarget(actor(u.admin), { userId: u.se1.id, month: '2026-12', activations: 25, revenue: 100000 })
    const d = await service.dashboard(actor(u.se1), { month: '2026-12' })
    expect(d.target).toBe(25)
    expect(d.revenueTarget).toBe('100000.00')
    expect((await service.dashboard(actor(u.se2), { month: '2026-12' })).revenueTarget).toBeNull()
  })
  it('team members and groups carry revenueTarget', async () => {
    const t = await service.team(actor(u.tl), { month: '2026-12' })
    expect(t.groups[0].members.find((m) => m.id === u.se1.id).revenueTarget).toBe('100000.00')
    expect(t.groups[0].totals.revenueTarget).toBe('100000.00')
  })
  it('summary for a TL with no userId sums self + executives, day by day (same totals as the team page)', async () => {
    const s = await service.summary(actor(u.tl), { month: '2026-12' })
    const g = (await service.team(actor(u.tl), { month: '2026-12' })).groups[0]
    expect(s).toMatchObject({ month: '2026-12', scope: 'team', userId: null, target: 25, revenueTarget: '100000.00', targetsSet: 1 })
    expect(s.people).toBe(g.members.length)
    expect(s.achieved).toBe(g.totals.achieved)
    expect(s.revenue).toBe(g.totals.revenue)
    expect(s.days).toHaveLength(9)
    expect(s.days.reduce((n, d) => n + d.count, 0)).toBe(s.achieved)
    expect(s.days[1]).toEqual({ day: '2026-12-02', count: 2 })
  })
  it("summary with nobody's target → target and revenueTarget null", async () => {
    const s = await service.summary(actor(u.tl2), { month: '2026-12' })
    expect(s).toMatchObject({ target: null, revenueTarget: null, targetsSet: 0, people: 1, achieved: 0 })
  })
  it('summary for one person: in scope yes, out of scope 404; an executive only ever sees themselves', async () => {
    expect(await service.summary(actor(u.tl), { month: '2026-12', userId: u.se1.id })).toMatchObject({ scope: 'person', userId: u.se1.id, achieved: 3, target: 25 })
    await expect(service.summary(actor(u.tl2), { month: '2026-12', userId: u.se1.id })).rejects.toMatchObject({ status: 404 })
    await expect(service.summary(actor(u.se1), { month: '2026-12', userId: u.se2.id })).rejects.toMatchObject({ status: 404 })
    expect(await service.summary(actor(u.se1), { month: '2026-12' })).toMatchObject({ scope: 'person', userId: u.se1.id, achieved: 3 })
  })
  it('summary for ADMIN with no userId covers every sales user', async () => {
    const s = await service.summary(actor(u.admin), { month: '2026-12' })
    expect(s.scope).toBe('team')
    expect(s.achieved).toBeGreaterThanOrEqual(4)
    expect(s.people).toBeGreaterThanOrEqual(5)
  })
  it('summary is refused to non-sales roles', async () => {
    await expect(service.summary(actor(u.surveyor), { month: '2026-12' })).rejects.toMatchObject({ status: 403 })
  })
})

// A team leader who types themselves into "Added by" with "Sales person" blank is credited, and the picker offers that
// name (owner, 18 Dec 2026: Deepak Salve's activations matched nobody).
describe('sales person blank → Added by', () => {
  beforeAll(async () => {
    await prisma.synnefoActivation.create({
      data: { username: 'TST-SA-V9', activatedAt: new Date('2026-12-08T05:00:00Z'), salesPerson: null, salesPersonKey: null, addedBy: 'SVCLEADER  ADDS',
        planPrice: '1000.00', planName: 'P100', zone: 'Z', operatorName: 'OP', customerName: 'Cust 9', syncedAt: NOW },
    })
  })
  it('the picker lists the Added by name of a row with no sales person', async () => {
    const names = await service.synnefoNames(actor(u.admin), { userId: u.tl2.id })
    expect(names.all.map((n) => n.name)).toContain('SVCLEADER ADDS')
  })
  it('giving that name credits the team leader', async () => {
    await service.setSynnefoName(actor(u.admin), { userId: u.tl2.id, synnefoName: 'Svcleader Adds' })
    const d = await service.dashboard(actor(u.admin), { month: '2026-12', userId: u.tl2.id })
    expect(d.achieved).toBe(1)
  })
  it("a row the team leader added counts for them even when an executive is the Sales person", async () => {
    const before = (await service.dashboard(actor(u.admin), { month: '2026-12', userId: u.se1.id })).achieved
    await prisma.synnefoActivation.create({
      data: { username: 'TST-SA-V10', activatedAt: new Date('2026-12-08T06:00:00Z'), salesPerson: 'Svcravi Patil', salesPersonKey: 'svcravi patil',
        addedBy: 'Svcleader Adds', planPrice: '1000.00', planName: 'P100', zone: 'Z', operatorName: 'OP', customerName: 'Cust 10', syncedAt: NOW },
    })
    expect((await service.dashboard(actor(u.admin), { month: '2026-12', userId: u.tl2.id })).achieved).toBe(2)
    expect((await service.dashboard(actor(u.admin), { month: '2026-12', userId: u.se1.id })).achieved).toBe(before)
  })
})
