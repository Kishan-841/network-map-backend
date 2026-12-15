import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import request from 'supertest'
import jwt from 'jsonwebtoken'
import { createApp } from '../src/app.js'
import { env } from '../src/config/env.js'
import { prisma } from '../src/lib/prisma.js'

// GET /network-alerts, /network-alerts/:id, /network-alerts/count (spec 2026-12-04-olt-network-alerts-design). ADMIN only.
// This file owns externalIds 9_200_000–9_299_999; other tests' rows may be listed too, so it looks for its own.
const app = createApp()
const S = `nar-${Date.now()}`
const IDS = { admin: `${S}-admin`, tech: `${S}-tech`, techIn: `${S}-tech-in`, head: `${S}-head`, surveyor: `${S}-surv` }
const as = (id) => ['Authorization', `Bearer ${jwt.sign({ sub: id }, env.jwtSecret, { audience: 'staff', expiresIn: '1h' })}`]
const get = (who, path = '', q = {}) => request(app).get(`/api/v1/network-alerts${path}`).query(q).set(...as(who))
const BASE = 9_200_000 + (Date.now() % 1000) * 50
const n = (x) => BASE + x
const oct = (Date.now() % 200) + 20
const IP = `10.251.${oct}.1`
const IP_TWICE = `10.251.${oct}.2`
const min = (m) => new Date(Date.now() - m * 60_000)
const fx = {}

beforeAll(async () => {
  const user = (id, role) => prisma.user.create({ data: { id, name: id, email: `${id}@t.local`, passwordHash: 'x', role } })
  await user(IDS.admin, 'ADMIN')
  await user(IDS.tech, 'TECHNICIAN')
  await user(IDS.surveyor, 'SURVEYOR')
  fx.zone = await prisma.zone.create({ data: { name: `${S}-zone`, city: 'Test' } })
  fx.otherZone = await prisma.zone.create({ data: { name: `${S}-zone-other`, city: 'Test' } })
  // A technician in the POP's zone, an area head holding it among others, and IDS.tech in another zone only.
  await prisma.user.create({ data: { id: IDS.techIn, name: IDS.techIn, email: `${IDS.techIn}@t.local`, passwordHash: 'x', role: 'TECHNICIAN', assignedZones: { connect: { id: fx.zone.id } } } })
  await prisma.user.create({
    data: { id: IDS.head, name: IDS.head, email: `${IDS.head}@t.local`, passwordHash: 'x', role: 'AREA_HEAD', assignedZones: { connect: [{ id: fx.otherZone.id }, { id: fx.zone.id }] } },
  })
  await prisma.user.update({ where: { id: IDS.tech }, data: { assignedZones: { connect: { id: fx.otherZone.id } } } })
  fx.pop = await prisma.pop.create({ data: { name: `${S} POP`, latitude: 18.51, longitude: 73.81, zones: { connect: { id: fx.zone.id } } } })
  fx.olt = await prisma.olt.create({ data: { popId: fx.pop.id, name: `${S} OLT`, ponPortCount: 8, ipAddress: IP } })
  fx.popB = await prisma.pop.create({ data: { name: `${S} POP-B`, latitude: 18.6, longitude: 73.9 } })
  await prisma.olt.create({ data: { popId: fx.pop.id, name: `${S} OLT-2a`, ponPortCount: 8, ipAddress: IP_TWICE } })
  await prisma.olt.create({ data: { popId: fx.popB.id, name: `${S} OLT-2b`, ponPortCount: 8, ipAddress: IP_TWICE } })
  const bld = (name) =>
    prisma.building.create({ data: { buildingName: `${S} ${name}`, formattedAddress: 'x', latitude: 18.52, longitude: 73.82, zoneId: fx.zone.id, createdById: IDS.admin } })
  fx.sargam = await bld('Sargam')
  fx.pancham = await bld('Pancham')
  const cust = (u, b, mobile) => prisma.customer.create({ data: { buildingId: b?.id ?? null, name: `${S} ${u}`, mobile, username: `${S}-${u}`, networkZone: 'SYN-ZONE' } })
  fx.c1 = await cust('c1', fx.sargam, '9000000101')
  fx.c2 = await cust('c2', fx.sargam, '9000000102')
  fx.c3 = await cust('c3', fx.pancham, '9000000103')
  fx.c4 = await cust('c4', null, '9000000104')
  const inc = (x, data) =>
    prisma.oltIncident.create({
      data: { externalId: n(x), kind: 'pon_outage', cause: 'fiber', state: 'open', pon: 'GPON0/8', oltName: `${S}-PORTAL-OLT`, onuCount: 35, customerCount: 34, message: 'probable fiber cut', firstSeenAt: min(30), lastSeenAt: new Date(), ...data },
    })
  fx.cut = await inc(1, { openedAt: min(30), oltIp: IP, customerUsernames: [`${S}-c1`, `${S}-c2`, `${S}-c3`, 'ghost-user'], notifiedAt: min(20) })
  fx.fresh = await inc(2, { openedAt: min(5), oltIp: IP, customerUsernames: [] })
  fx.power = await inc(3, { cause: 'power', kind: 'area_power', openedAt: min(40), oltIp: IP_TWICE, customerUsernames: [`${S}-c4`] })
  fx.blip = await inc(4, { state: 'resolved', openedAt: min(20), resolvedAt: min(15), customerUsernames: [] })
  fx.long = await inc(5, { state: 'resolved', openedAt: min(90), resolvedAt: min(1), customerUsernames: [`${S}-c3`] })
})

afterAll(async () => {
  await prisma.oltIncident.deleteMany({ where: { externalId: { gte: BASE, lt: BASE + 50 } } })
  await prisma.customer.deleteMany({ where: { username: { startsWith: S } } })
  await prisma.building.deleteMany({ where: { buildingName: { startsWith: S } } })
  await prisma.olt.deleteMany({ where: { name: { startsWith: S } } })
  await prisma.pop.deleteMany({ where: { name: { startsWith: S } } })
  await prisma.zone.deleteMany({ where: { name: { startsWith: S } } })
  await prisma.user.deleteMany({ where: { id: { in: Object.values(IDS) } } })
})

const mine = (rows) => rows.filter((r) => r.externalId >= BASE && r.externalId < BASE + 50)

describe('GET /network-alerts', () => {
  it('ADMIN, TECHNICIAN and AREA_HEAD only; flapping stays ADMIN only', async () => {
    expect((await get(IDS.surveyor)).status).toBe(403)
    expect((await get(IDS.surveyor, '/count')).status).toBe(403)
    expect((await get(IDS.surveyor, `/${fx.cut.id}`)).status).toBe(403)
    expect((await get(IDS.techIn, '/flaps')).status).toBe(403)
  })

  // Zone-wise (spec 2026-12-14-network-alerts-technicians): an alert is theirs when one of its zones is one of theirs.
  it('a technician sees only alerts in their zones, counted the same way', async () => {
    const res = await get(IDS.techIn, '', { pageSize: 50, q: S })
    expect(res.status).toBe(200)
    // The power alert (3) sits on an ambiguous OLT ip; its only customer has no building → Synnefo zone only → not theirs.
    expect(mine(res.body.data.rows).map((r) => r.externalId)).toEqual([n(2), n(1)])
    expect(res.body.data.counts.open).toMatchObject({ fiber: 2, power: 0, all: 2 })
    const away = await get(IDS.tech, '', { pageSize: 50, q: S })
    expect(mine(away.body.data.rows)).toEqual([])
    expect(away.body.data.counts.open.all).toBe(0)
  })

  it('an area head sees alerts in any of their zones', async () => {
    const res = await get(IDS.head, '', { pageSize: 50, q: S })
    expect(mine(res.body.data.rows).map((r) => r.externalId)).toEqual([n(2), n(1)])
  })

  it('an alert outside their zones answers 404; inside, 200', async () => {
    expect((await get(IDS.tech, `/${fx.cut.id}`)).status).toBe(404)
    expect((await get(IDS.techIn, `/${fx.cut.id}`)).status).toBe(200)
  })

  it('/count counts only their alerts', async () => {
    const inZone = await get(IDS.techIn, '/count')
    const away = await get(IDS.tech, '/count')
    expect(inZone.status).toBe(200)
    // fx.cut: fibre, open 30 min, pushed → a cut now, in techIn's zone only.
    // The zones are this file's own, so the counts are exact: only fx.cut (fx.fresh is 5 min old).
    expect(inZone.body.data.fiberCutsNow).toBe(1)
    expect(away.body.data.fiberCutsNow).toBe(0)
    // The Menu badge (spec 2026-12-15-network-alerts-push-all): every open alert they can see — fx.cut and fx.fresh.
    expect(inZone.body.data.open).toBe(2)
    expect(away.body.data.open).toBe(0)
  })

  it('lists open ones, newest first, counted by cause, with POP, zones and top buildings', async () => {
    const res = await get(IDS.admin, '', { pageSize: 50, q: S })
    expect(res.status).toBe(200)
    const d = res.body.data
    const rows = mine(d.rows)
    expect(rows.map((r) => r.externalId)).toEqual([n(2), n(1), n(3)])
    const cut = rows.find((r) => r.externalId === n(1))
    expect(cut).toMatchObject({ cause: 'fiber', customerCount: 34, matchedCustomers: 3, pop: { id: fx.pop.id, name: fx.pop.name }, zones: [fx.zone.name] })
    expect(cut.topBuildings).toEqual([
      { id: fx.sargam.id, name: fx.sargam.buildingName, count: 2 },
      { id: fx.pancham.id, name: fx.pancham.buildingName, count: 1 },
    ])
    expect(cut.minutesOpen).toBeGreaterThanOrEqual(29)
    expect(d.counts.open.fiber).toBeGreaterThanOrEqual(2)
    expect(d.counts.open.power).toBeGreaterThanOrEqual(1)
    expect(typeof d.counts.open.oltDown).toBe('number')
    expect(d.counts.fiberCutsNow).toBeGreaterThanOrEqual(1)
    expect(typeof d.connected).toBe('boolean')
  })

  it('counts OLTs down apart (kind olt_outage)', async () => {
    const before = (await get(IDS.admin)).body.data.counts.open.oltDown
    await prisma.oltIncident.update({ where: { id: fx.power.id }, data: { kind: 'olt_outage' } })
    expect((await get(IDS.admin)).body.data.counts.open.oltDown).toBe(before + 1)
    await prisma.oltIncident.update({ where: { id: fx.power.id }, data: { kind: 'area_power' } })
  })

  it('cause and zone filters; q finds by OLT name and by customer username', async () => {
    expect(mine((await get(IDS.admin, '', { cause: 'power', q: S })).body.data.rows).map((r) => r.externalId)).toEqual([n(3)])
    expect(mine((await get(IDS.admin, '', { zone: fx.zone.name })).body.data.rows).map((r) => r.externalId).sort()).toEqual([n(1), n(2)].sort())
    expect(mine((await get(IDS.admin, '', { q: `${S}-c4` })).body.data.rows).map((r) => r.externalId)).toEqual([n(3)])
  })

  it('cleared today, with blips (< 10 min) marked short', async () => {
    const rows = mine((await get(IDS.admin, '', { state: 'resolved', pageSize: 50, q: S })).body.data.rows)
    expect(rows.map((r) => [r.externalId, r.short])).toEqual([
      [n(5), false],
      [n(4), true],
    ])
  })

  it('ambiguous IP links no POP; zones then come from the customers', async () => {
    const power = mine((await get(IDS.admin, '', { cause: 'power', q: S })).body.data.rows)[0]
    expect(power.pop).toBeNull()
    expect(power.zones).toEqual(['SYN-ZONE'])
  })

  it('count = fibre, open, ≥ 10 min', async () => {
    const before = (await get(IDS.admin, '/count')).body.data.fiberCutsNow
    await prisma.oltIncident.update({ where: { id: fx.fresh.id }, data: { openedAt: min(11) } })
    expect((await get(IDS.admin, '/count')).body.data.fiberCutsNow).toBe(before + 1)
    await prisma.oltIncident.update({ where: { id: fx.fresh.id }, data: { openedAt: min(5) } })
    // Open for two days: listed, but not a cut "now" (same rule as the push).
    await prisma.oltIncident.update({ where: { id: fx.fresh.id }, data: { openedAt: min(2 * 24 * 60) } })
    expect((await get(IDS.admin, '/count')).body.data.fiberCutsNow).toBe(before)
    await prisma.oltIncident.update({ where: { id: fx.fresh.id }, data: { openedAt: min(5) } })
  })

  it('a cut already pushed still counts while open, even after 24 h', async () => {
    const before = (await get(IDS.admin, '/count')).body.data.fiberCutsNow
    await prisma.oltIncident.update({ where: { id: fx.cut.id }, data: { openedAt: min(30 * 60) } })
    try {
      expect((await get(IDS.admin, '/count')).body.data.fiberCutsNow).toBe(before)
    } finally {
      await prisma.oltIncident.update({ where: { id: fx.cut.id }, data: { openedAt: min(30) } })
    }
  })

  it('fibre cuts come first across pages, and a page may hold 200', async () => {
    // fx.power (opened 40 min ago) is older than fx.cut, but the cut must sort ahead of every non-fibre row.
    const res = await get(IDS.admin, '', { pageSize: 200 })
    expect(res.status).toBe(200)
    const causes = res.body.data.rows.map((r) => r.cause)
    const lastFiber = causes.lastIndexOf('fiber')
    const firstOther = causes.findIndex((c) => c !== 'fiber')
    if (firstOther !== -1) expect(lastFiber).toBeLessThan(firstOther)
  })
})

describe('GET /network-alerts/:id', () => {
  it('links customers, buildings with counts and the map points, POP by IP, unmatched usernames, a timeline', async () => {
    const res = await get(IDS.admin, `/${fx.cut.id}`)
    expect(res.status).toBe(200)
    const d = res.body.data
    expect(d.pop).toEqual({ id: fx.pop.id, name: fx.pop.name, lat: 18.51, lng: 73.81 })
    expect(d.olt).toEqual({ id: fx.olt.id, name: fx.olt.name })
    expect(d.buildings[0]).toMatchObject({ id: fx.sargam.id, name: fx.sargam.buildingName, count: 2, lat: 18.52, lng: 73.82, zone: fx.zone.name })
    expect(d.customers.map((c) => c.username).sort()).toEqual([`${S}-c1`, `${S}-c2`, `${S}-c3`])
    expect(d.customers.find((c) => c.username === `${S}-c1`)).toMatchObject({ id: fx.c1.id, mobile: '9000000101', building: { id: fx.sargam.id, name: fx.sargam.buildingName }, zone: fx.zone.name })
    expect(d.unmatched).toEqual(['ghost-user'])
    expect(d.timeline.map((t) => t.what)).toEqual(['Opened', 'Fibre-cut alert sent'])
  })

  it('zero matched customers still opens', async () => {
    const d = (await get(IDS.admin, `/${fx.fresh.id}`)).body.data
    expect(d.customers).toEqual([])
    expect(d.buildings).toEqual([])
    expect(d.unmatched).toEqual([])
  })

  it('unknown id → 404', async () => {
    expect((await get(IDS.admin, '/nope')).status).toBe(404)
  })
})
