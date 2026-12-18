import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import request from 'supertest'
import jwt from 'jsonwebtoken'
import { createApp } from '../src/app.js'
import { env } from '../src/config/env.js'
import { prisma } from '../src/lib/prisma.js'
import { addDays, istDay } from '../src/lib/visit-plan.js'

// GET /activations, /activations/count (owner, 4 Dec 2026): customers by activation date (IST), each traced to its
// Synnefo enquiry by username when there is one.
const app = createApp()
const S = `act${Date.now()}`
const IDS = { admin: `${S}-admin`, tech: `${S}-tech`, head: `${S}-head`, se: `${S}-se` }
const as = (id) => ['Authorization', `Bearer ${jwt.sign({ sub: id }, env.jwtSecret, { audience: 'staff', expiresIn: '1h' })}`]
const get = (who, q = {}) => request(app).get('/api/v1/activations').query(q).set(...as(who))
const TODAY = istDay(new Date())
const YESTERDAY = addDays(TODAY, -1)
const at = (day) => new Date(`${day}T00:00:00+05:30`)
let zA, zB
const PAST_DAY = '2026-06-10'
const MOBILE_DAY = '2026-06-20'

beforeAll(async () => {
  zA = await prisma.zone.create({ data: { name: `${S} Nanded`, city: 'Test' } })
  zB = await prisma.zone.create({ data: { name: `${S} Waluj`, city: 'Test' } })
  const user = (id, role, zoneId) =>
    prisma.user.create({ data: { id, name: id, email: `${id}@t.local`, passwordHash: 'x', role, ...(zoneId && { assignedZones: { connect: { id: zoneId } } }) } })
  await user(IDS.admin, 'ADMIN')
  await user(IDS.tech, 'TECHNICIAN', zA.id)
  await user(IDS.head, 'AREA_HEAD', zB.id)
  await user(IDS.se, 'SALES_EXECUTIVE', zA.id)
  const cust = (u, zone, day, over = {}) =>
    prisma.customer.create({
      data: { username: `${S}-${u}`, name: `Cust ${u}`, mobile: '9800000000', networkZone: zone, planName: 'GZ 100', planActivatedAt: at(day), ...over },
    })
  // Synnefo spells zones its own way: upper case.
  await cust('t1', `${S} NANDED`, TODAY)
  await cust('t2', `${S} NANDED`, TODAY)
  await cust('y1', `${S} NANDED`, YESTERDAY)
  await cust('p1', `${S} NANDED`, PAST_DAY)
  await cust('w1', `${S} WALUJ`, TODAY)
  const enq = (no, u, over = {}) =>
    prisma.synnefoEnquiry.create({
      data: {
        externalNo: `${S}-${no}`, stageCode: 12, stageText: 'Installation done', username: `${S}-${u}`, zoneName: `${S} NANDED`,
        leadSource: 'Walk In', salesExecutive: 'TUSHAR', salesTl: 'DEEPAK', createdOnAt: new Date(at(TODAY).getTime() - 5 * 86_400_000),
        seenAt: new Date('2099-01-01T00:00:00Z'), closedAt: new Date(), ...over,
      },
    })
  await enq('E1', 't1')
  await enq('E2', 'y1', { leadSource: 'Facebook', salesExecutive: 'RAHUL', closedAt: null })
  // Mobile fallback (owner, 4 Dec 2026): most Synnefo enquiries carry no username.
  const M = String(Date.now()).slice(-8)
  await cust('m1', `${S} NANDED`, MOBILE_DAY, { mobile: `91${M}` })
  await cust('m2', `${S} NANDED`, MOBILE_DAY, { mobile: `92${M}` })
  await cust('m3', `${S} NANDED`, MOBILE_DAY, { mobile: `93${M}` })
  const before = new Date(at(MOBILE_DAY).getTime() - 3 * 86_400_000)
  // Left the open list the day it was activated: that is what converting looks like.
  const closed = new Date(at(MOBILE_DAY).getTime() + 12 * 3600_000)
  await cust('m4', `${S} NANDED`, MOBILE_DAY, { mobile: `94${M}` })
  await cust('m5', `${S} NANDED`, MOBILE_DAY, { mobile: `95${M}` })
  await enq('M1', 'm1-not', { username: null, mobile: `91${M}`, leadSource: 'Miss Call', createdOnAt: before, closedAt: closed })
  // Still open in Synnefo: another lead on the same phone (real cases, 4 Dec 2026), not the one that got connected.
  await enq('M4', 'm4-not', { username: null, mobile: `94${M}`, createdOnAt: before, closedAt: null })
  // Dropped long before the activation.
  await enq('M5', 'm5-not', { username: null, mobile: `95${M}`, createdOnAt: before, closedAt: new Date(at(MOBILE_DAY).getTime() - 20 * 86_400_000) })
  // Someone else's enquiry (its username is another customer's) on the same phone: never borrowed.
  await enq('M2', 'someone-else', { mobile: `92${M}`, createdOnAt: before })
  // A username match wins over a phone match.
  await enq('M3a', 'm3', { mobile: null, leadSource: 'Web', createdOnAt: before })
  await enq('M3b', 'm3-not', { username: null, mobile: `93${M}`, leadSource: 'Facebook', createdOnAt: before, closedAt: closed })
  // An existing customer asking again (a second connection): an enquiry made AFTER the activation is not where it came from.
  await enq('E3', 't2', { leadSource: 'Repeat', createdOnAt: new Date(at(TODAY).getTime() + 2 * 86_400_000), closedAt: null })
})
afterAll(async () => {
  await prisma.synnefoEnquiry.deleteMany({ where: { externalNo: { startsWith: S } } })
  await prisma.customer.deleteMany({ where: { username: { startsWith: S } } })
  await prisma.user.deleteMany({ where: { id: { in: Object.values(IDS) } } })
  await prisma.zone.deleteMany({ where: { id: { in: [zA.id, zB.id] } } })
  await prisma.$disconnect()
})
const names = (r) => r.body.data.rows.map((x) => x.username.replace(`${S}-`, '')).sort()

describe('GET /activations', () => {
  it('defaults to today in my zones, with the enquiry it came from', async () => {
    const r = await get(IDS.tech)
    expect(r.status).toBe(200)
    expect(r.body.data.period).toEqual({ from: TODAY, to: TODAY })
    expect(r.body.data.enquiryLinksSince).toBe('2026-12-04')
    expect(names(r)).toEqual(['t1', 't2'])
    const t1 = r.body.data.rows.find((x) => x.username.endsWith('-t1'))
    expect(t1).toMatchObject({ name: 'Cust t1', planName: 'GZ 100', building: null })
    expect(t1.enquiry).toMatchObject({ externalNo: `${S}-E1`, leadSource: 'Walk In', salesExecutive: 'TUSHAR', daysToActivate: 5, matchedBy: 'username' })
    expect(r.body.data.rows.find((x) => x.username.endsWith('-t2')).enquiry).toBeNull()
  })
  it('counts today / yesterday / this month in my zones', async () => {
    const { counts } = (await get(IDS.tech)).body.data
    expect(counts.today).toBe(2)
    expect(counts.yesterday).toBe(1)
    expect(counts.thisMonth).toBe(TODAY.slice(0, 7) === YESTERDAY.slice(0, 7) ? 3 : 2)
  })
  it('a day, a month, or a from–to range (IST days, both ends included)', async () => {
    expect(names(await get(IDS.tech, { day: YESTERDAY }))).toEqual(['y1'])
    const m = await get(IDS.tech, { month: '2026-06' })
    expect(names(m)).toEqual(['m1', 'm2', 'm3', 'm4', 'm5', 'p1'])
    expect(m.body.data.period).toEqual({ from: '2026-06-01', to: '2026-06-30' })
    expect(names(await get(IDS.tech, { from: YESTERDAY, to: TODAY }))).toEqual(['t1', 't2', 'y1'])
    expect(names(await get(IDS.tech, { from: '2026-06-10', to: '2026-06-10' }))).toEqual(['p1'])
  })
  it('a range: from and to together, from ≤ to, at most 92 days', async () => {
    expect((await get(IDS.tech, { from: TODAY })).status).toBe(400)
    expect((await get(IDS.tech, { from: TODAY, to: YESTERDAY })).status).toBe(400)
    expect((await get(IDS.tech, { from: '2026-01-01', to: '2026-06-30' })).status).toBe(400)
    expect((await get(IDS.tech, { from: TODAY, to: TODAY, day: TODAY })).status).toBe(400)
  })
  it('filters by lead source, sales executive, enquiry or not', async () => {
    const month = { month: TODAY.slice(0, 7) }
    expect(names(await get(IDS.tech, { ...month, leadSource: 'Walk In' }))).toEqual(['t1'])
    expect(names(await get(IDS.tech, { day: YESTERDAY, salesExecutive: 'RAHUL' }))).toEqual(['y1'])
    expect(names(await get(IDS.tech, { source: 'none' }))).toEqual(['t2'])
    expect(names(await get(IDS.tech, { source: 'enquiry' }))).toEqual(['t1'])
  })
  it('facets for the filter chips, over the period before filters', async () => {
    const { facets } = (await get(IDS.tech, { source: 'none' })).body.data
    expect(facets.source).toEqual({ enquiry: 1, none: 1, untracked: 0 })
    expect(facets.leadSources).toEqual([{ value: 'Walk In', count: 1 }])
    expect(facets.salesExecutives).toEqual([{ value: 'TUSHAR', count: 1 }])
    expect(facets.zones).toEqual([{ value: `${S} NANDED`, count: 2 }])
  })
  it('admin: every zone, narrowed by zone', async () => {
    expect(names(await get(IDS.admin, { zone: `${S} WALUJ` }))).toEqual(['w1'])
    expect(names(await get(IDS.admin, { q: S }))).toEqual(['t1', 't2', 'w1'])
  })
  it('an area head: their zones only; a zone filter never widens', async () => {
    // w1 is in their zone but nobody of theirs activated it (15 Dec 2026: see the area-head block below).
    expect(names(await get(IDS.head))).not.toContain('t1')
    expect(names(await get(IDS.head, { zone: `${S} NANDED` }))).toEqual([])
  })
  it('search by name, username or phone', async () => {
    expect(names(await get(IDS.tech, { q: 'cust t2' }))).toEqual(['t2'])
  })
  it('other roles 403; a bad date 400', async () => {
    expect((await get(IDS.se)).status).toBe(403)
    expect((await get(IDS.tech, { day: '04-12-2026' })).status).toBe(400)
    expect((await get(IDS.tech, { day: TODAY, month: '2026-12' })).status).toBe(400)
  })
})

describe('mobile-number fallback (4 Dec 2026)', () => {
  const rows = async () => (await get(IDS.tech, { day: MOBILE_DAY })).body.data.rows
  const of = (list, u) => list.find((x) => x.username === `${S}-${u}`)
  it('no username match → the enquiry on the same mobile, marked as matched by phone', async () => {
    expect(of(await rows(), 'm1').enquiry).toMatchObject({ externalNo: `${S}-M1`, leadSource: 'Miss Call', matchedBy: 'mobile', daysToActivate: 3 })
  })
  it("never another customer's enquiry (it has someone else's username)", async () => {
    expect(of(await rows(), 'm2').enquiry).toBeNull()
  })
  it('only an enquiry that LEFT the open list within 2 days of the activation — not one still open, not one dropped long before', async () => {
    const list = await rows()
    expect(of(list, 'm4').enquiry).toBeNull()
    expect(of(list, 'm5').enquiry).toBeNull()
  })
  it('a username match wins', async () => {
    expect(of(await rows(), 'm3').enquiry).toMatchObject({ externalNo: `${S}-M3a`, matchedBy: 'username' })
  })
  it('counts and filters treat a phone match as from an enquiry', async () => {
    const d = (await get(IDS.tech, { day: MOBILE_DAY })).body.data
    // June is before enquiries were kept (4 Dec): an unmatched one there is "before tracking", not "no enquiry".
    expect(d.facets.source).toEqual({ enquiry: 2, none: 0, untracked: 3 })
    // "No enquiry" lists only activations that could have been matched.
    expect((await get(IDS.tech, { day: MOBILE_DAY, source: 'none' })).body.data.rows).toEqual([])
  })
})

describe('GET /activations/count', () => {
  it('today in my zones', async () => {
    const r = await request(app).get('/api/v1/activations/count').set(...as(IDS.tech))
    expect(r.body.data).toEqual({ today: 2 })
  })
})

// Area heads see only activations done by their technicians or themselves (owner, 15 Dec 2026): Synnefo's "Added by"
// matched to their Names in Synnefo (dated claims, as on the technician dashboard), still only in their zones. Sales
// executives' activations are the team leaders' and the admin's, not the area head's.
describe('area head: their technicians and themselves, in their zones (15 Dec 2026)', () => {
  // Letters only: other test files search Synnefo names, and digits would match theirs.
  const L = [...String(Date.now())].map((d) => 'abcdefghij'[Number(d)]).join('')
  const NAME = { head: `Head ${L}`, tech: `Tech ${L}`, other: `Other ${L}`, office: `Office ${L}` }
  const ids = { tech: `${S}-ah-tech`, other: `${S}-ah-other` }
  const since = new Date('2026-01-01T00:00:00Z')
  beforeAll(async () => {
    const { nameKey } = await import('../src/lib/synnefo-name.js')
    await prisma.user.create({ data: { id: ids.tech, name: ids.tech, email: `${ids.tech}@t.local`, passwordHash: 'x', role: 'TECHNICIAN', managerId: IDS.head } })
    await prisma.user.create({ data: { id: ids.other, name: ids.other, email: `${ids.other}@t.local`, passwordHash: 'x', role: 'TECHNICIAN' } })
    const claim = (userId, name) => prisma.synnefoNameClaim.create({ data: { userId, synnefoName: name, nameKey: nameKey(name), validFrom: since, setById: IDS.admin } })
    await claim(IDS.head, NAME.head)
    await claim(ids.tech, NAME.tech)
    await claim(ids.other, NAME.other)
    const cust = (u, zone) =>
      prisma.customer.create({ data: { username: `${S}-${u}`, name: `Cust ${u}`, mobile: '9800000000', networkZone: zone, planName: 'GZ 100', planActivatedAt: at(TODAY) } })
    const act = (u, over) =>
      prisma.synnefoActivation.create({ data: { username: `${S}-${u}`, activatedAt: at(TODAY), syncedAt: new Date(), planName: '100MBPS_UL_3M_SO', ...over } })
    for (const [u, zone, over] of [
      ['ah-tech', `${S} WALUJ`, { addedBy: NAME.tech }],
      ['ah-self', `${S} WALUJ`, { addedBy: ` ${NAME.head.toUpperCase()} ` }],
      ['ah-other', `${S} WALUJ`, { addedBy: NAME.other }],
      ['ah-sales', `${S} WALUJ`, { addedBy: NAME.office, salesPerson: 'Some Sales Exec' }],
      ['ah-away', `${S} NANDED`, { addedBy: NAME.tech }],
    ]) {
      await cust(u, zone)
      await act(u, over)
    }
  })
  afterAll(async () => {
    await prisma.synnefoActivation.deleteMany({ where: { username: { startsWith: S } } })
    await prisma.synnefoNameClaim.deleteMany({ where: { userId: { in: [IDS.head, ids.tech, ids.other] } } })
    await prisma.user.deleteMany({ where: { id: { in: Object.values(ids) } } })
  })

  it("lists only their technicians' and their own activations, in their zones", async () => {
    // Not w1 (nobody credited), not another area's technician, not a sales activation, not outside their zones.
    expect(names(await get(IDS.head))).toEqual(['ah-self', 'ah-tech'])
    expect((await get(IDS.head)).body.data.counts.today).toBe(2)
  })
  it('the Today tile count agrees', async () => {
    const r = await request(app).get('/api/v1/activations/count').set(...as(IDS.head))
    expect(r.body.data).toEqual({ today: 2 })
  })
  it('the admin still sees every activation', async () => {
    expect(names(await get(IDS.admin, { zone: `${S} WALUJ` }))).toEqual(['ah-other', 'ah-sales', 'ah-self', 'ah-tech', 'w1'])
  })
})

// Admin: who did each activation and whose team it is (owner, 17 Dec 2026) — sales by "Sales person", technicians by
// "Added by", matched to Names in Synnefo; the team is the team leader's (sales) or the area head's (technicians).
describe('admin: done by and team (17 Dec 2026)', () => {
  const L = [...String(Date.now() + 7)].map((d) => 'klmnopqrst'[Number(d)]).join('')
  const ids = { sm: `${S}-tm-sm`, tl: `${S}-tm-tl`, se: `${S}-tm-se`, tech: `${S}-tm-tech`, ah: `${S}-tm-ah` }
  const NAME = { se: `Seller ${L}`, tl: `Leader ${L}`, tech: `Fixer ${L}` }
  const since = new Date('2026-01-01T00:00:00Z')
  beforeAll(async () => {
    const { nameKey } = await import('../src/lib/synnefo-name.js')
    const user = (id, role, managerId, teamLeaderId) =>
      prisma.user.create({
        data: { id, name: `${role} ${L}`, email: `${id}@t.local`, passwordHash: 'x', role, ...(managerId && { managerId }), ...(teamLeaderId && { teamLeaderId }) },
      })
    // As in production: everyone in sales reports to the sales manager (managerId); an executive's team leader is
    // teamLeaderId (18 Dec 2026 — #51 read managerId and put every sale in the sales manager's team).
    await user(ids.sm, 'SALES_MANAGER')
    await user(ids.tl, 'TEAM_LEADER', ids.sm)
    await user(ids.se, 'SALES_EXECUTIVE', ids.sm, ids.tl)
    await user(ids.ah, 'AREA_HEAD')
    await user(ids.tech, 'TECHNICIAN', ids.ah)
    const claim = (userId, name) =>
      prisma.synnefoNameClaim.create({ data: { userId, synnefoName: name, nameKey: nameKey(name), validFrom: since, setById: IDS.admin } })
    await claim(ids.se, NAME.se)
    await claim(ids.tl, NAME.tl)
    await claim(ids.tech, NAME.tech)
    const row = async (u, over) => {
      await prisma.customer.create({
        data: { username: `${S}-${u}`, name: `Cust ${u}`, mobile: '9800000000', networkZone: `${S} TEAMZONE`, planName: 'GZ 100', planActivatedAt: at(TODAY) },
      })
      await prisma.synnefoActivation.create({
        data: { username: `${S}-${u}`, activatedAt: at(TODAY), syncedAt: new Date(), planName: '100MBPS_UL_3M_SO', ...over, salesPersonKey: nameKey(over.salesPerson) },
      })
    }
    await row('tm-se', { salesPerson: NAME.se, addedBy: 'Office desk' })
    await row('tm-tl', { salesPerson: NAME.tl })
    await row('tm-tech', { addedBy: NAME.tech })
    await row('tm-none', { salesPerson: 'Nobody known', addedBy: 'Office desk' })
  })
  afterAll(async () => {
    await prisma.synnefoActivation.deleteMany({ where: { username: { startsWith: `${S}-tm-` } } })
    await prisma.customer.deleteMany({ where: { username: { startsWith: `${S}-tm-` } } })
    await prisma.synnefoNameClaim.deleteMany({ where: { userId: { in: Object.values(ids) } } })
    await prisma.user.deleteMany({ where: { id: { in: [ids.se, ids.tech] } } })
    await prisma.user.deleteMany({ where: { id: { in: [ids.tl, ids.ah] } } })
    await prisma.user.deleteMany({ where: { id: ids.sm } })
  })
  const zone = { zone: `${S} TEAMZONE` }
  const byName = (r) => Object.fromEntries(r.body.data.rows.map((x) => [x.username.replace(`${S}-`, ''), x]))

  it('each row says who did it and whose team it is', async () => {
    const rows = byName(await get(IDS.admin, zone))
    expect(rows['tm-se'].doneBy).toEqual({ id: ids.se, name: `SALES_EXECUTIVE ${L}`, role: 'SALES_EXECUTIVE' })
    expect(rows['tm-se'].team).toEqual({ id: ids.tl, name: `TEAM_LEADER ${L}'s team` })
    expect(rows['tm-tl'].team).toEqual({ id: ids.tl, name: `TEAM_LEADER ${L}'s team` })
    expect(rows['tm-tech'].doneBy).toMatchObject({ id: ids.tech, role: 'TECHNICIAN' })
    expect(rows['tm-tech'].team).toEqual({ id: ids.ah, name: `AREA_HEAD ${L}'s team` })
    expect(rows['tm-none'].doneBy).toBeNull()
    expect(rows['tm-none'].team).toBeNull()
  })
  it('a Team filter with counts, and "not linked"', async () => {
    const r = await get(IDS.admin, zone)
    expect(r.body.data.facets.teams).toEqual(
      expect.arrayContaining([
        { value: ids.tl, label: `TEAM_LEADER ${L}'s team`, count: 2 },
        { value: ids.ah, label: `AREA_HEAD ${L}'s team`, count: 1 },
      ]),
    )
    expect(r.body.data.facets.unlinked).toBeGreaterThanOrEqual(1)
    expect(Object.keys(byName(await get(IDS.admin, { ...zone, team: ids.tl }))).sort()).toEqual(['tm-se', 'tm-tl'])
    expect(Object.keys(byName(await get(IDS.admin, { ...zone, team: 'unlinked' })))).toEqual(['tm-none'])
  })
  it('a Done by filter with each person and their count — a team leader\'s own, not their team\'s', async () => {
    const r = await get(IDS.admin, zone)
    expect(r.body.data.facets.people).toEqual(
      expect.arrayContaining([
        { value: ids.tl, label: `TEAM_LEADER ${L}`, role: 'TEAM_LEADER', count: 1 },
        { value: ids.se, label: `SALES_EXECUTIVE ${L}`, role: 'SALES_EXECUTIVE', count: 1 },
        { value: ids.tech, label: `TECHNICIAN ${L}`, role: 'TECHNICIAN', count: 1 },
      ]),
    )
    expect(Object.keys(byName(await get(IDS.admin, { ...zone, doneBy: ids.tl })))).toEqual(['tm-tl'])
    expect((await get(IDS.admin, { ...zone, doneBy: 'nope' })).body.data.rows).toEqual([])
  })
  it('a team id that is not a team leader / area head is just an empty filter, never an error', async () => {
    expect((await get(IDS.admin, { ...zone, team: 'nope' })).body.data.rows).toEqual([])
  })
})
