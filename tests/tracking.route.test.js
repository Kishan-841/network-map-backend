import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import request from 'supertest'
import jwt from 'jsonwebtoken'
import { createApp } from '../src/app.js'
import { env } from '../src/config/env.js'
import { prisma } from '../src/lib/prisma.js'
import { sweepOldTracking } from '../src/modules/tracking/tracking.service.js'

// Part 7 (spec docs/superpowers/specs/2026-11-30-technicians-07-tracking-design.md).
const app = createApp()
const S = `trk-${Date.now()}`
const IDS = {
  admin: `${S}-admin`, head: `${S}-head`, head2: `${S}-head2`, tech: `${S}-tech`, tech2: `${S}-tech2`, techLone: `${S}-techlone`,
  sm: `${S}-sm`, sm2: `${S}-sm2`, tl: `${S}-tl`, tl2: `${S}-tl2`, se: `${S}-se`, se2: `${S}-se2`, seLone: `${S}-selone`,
}
const as = (id) => ['Authorization', `Bearer ${jwt.sign({ sub: id }, env.jwtSecret, { audience: 'staff', expiresIn: '1h' })}`]
const ago = (min) => new Date(Date.now() - min * 60_000).toISOString()
const istDay = (d) => new Date(new Date(d).getTime() + 5.5 * 3600_000).toISOString().slice(0, 10)
const post = (who, body) => request(app).post('/api/v1/tracking/points').set(...as(who)).send(body)
const get = (who, p) => request(app).get(`/api/v1/tracking${p}`).set(...as(who))

beforeAll(async () => {
  const user = (id, role, extra = {}) => prisma.user.create({ data: { id, name: id, email: `${id}@t.local`, passwordHash: 'x', role, ...extra } })
  await user(IDS.admin, 'ADMIN')
  await user(IDS.head, 'AREA_HEAD')
  await user(IDS.head2, 'AREA_HEAD')
  await user(IDS.tech, 'TECHNICIAN', { managerId: IDS.head })
  await user(IDS.tech2, 'TECHNICIAN', { managerId: IDS.head2 })
  await user(IDS.techLone, 'TECHNICIAN')
  await user(IDS.sm, 'SALES_MANAGER')
  await user(IDS.sm2, 'SALES_MANAGER')
  await user(IDS.tl, 'TEAM_LEADER', { managerId: IDS.sm })
  await user(IDS.tl2, 'TEAM_LEADER', { managerId: IDS.sm2 })
  await user(IDS.se, 'SALES_EXECUTIVE', { managerId: IDS.sm, teamLeaderId: IDS.tl })
  await user(IDS.se2, 'SALES_EXECUTIVE', { managerId: IDS.sm2, teamLeaderId: IDS.tl2 })
  await user(IDS.seLone, 'SALES_EXECUTIVE')
})
afterAll(async () => {
  await prisma.user.deleteMany({ where: { id: { in: [IDS.tech, IDS.tech2, IDS.techLone, IDS.se, IDS.se2, IDS.seLone] } } })
  await prisma.user.deleteMany({ where: { id: { in: [IDS.tl, IDS.tl2] } } })
  await prisma.user.deleteMany({ where: { id: { in: Object.values(IDS) } } })
  await prisma.$disconnect()
})

// Three readings at one place, then 1.1 km away.
const P = [
  { at: ago(60), latitude: 18.5, longitude: 73.8, accuracy: 12 },
  { at: ago(45), latitude: 18.5002, longitude: 73.8, accuracy: 15 },
  { at: ago(30), latitude: 18.4999, longitude: 73.8, accuracy: 9 },
  { at: ago(15), latitude: 18.51, longitude: 73.8, accuracy: 20 },
]

describe('POST /tracking/points', () => {
  it('technicians, sales executives, team leaders and area heads only', async () => {
    expect((await post(IDS.sm, { points: P })).status).toBe(403)
    expect((await post(IDS.admin, { points: P })).status).toBe(403)
  })
  it('a team leader and an area head send their own location (addendum 19 Dec)', async () => {
    for (const who of [IDS.tl, IDS.head]) {
      const r = await post(who, { points: P })
      expect(r.status).toBe(201)
      expect(r.body.data.saved).toBe(4)
      expect((await prisma.trackingDay.findUnique({ where: { userId_day: { userId: who, day: istDay(P[0].at) } } })).pointCount).toBe(4)
    }
  })
  it('a sales executive sends their location like a technician', async () => {
    const r = await post(IDS.se, { points: P })
    expect(r.status).toBe(201)
    expect(r.body.data.saved).toBe(4)
    expect((await prisma.trackingDay.findUnique({ where: { userId_day: { userId: IDS.se, day: istDay(P[0].at) } } })).pointCount).toBe(4)
  })
  it('skips points in the future or older than 3 days, keeps the rest (one bad item must not block the queue)', async () => {
    const good = { at: ago(200), latitude: 18.6, longitude: 73.9, accuracy: 10 }
    const r = await post(IDS.tech2, { points: [{ ...P[0], at: new Date(Date.now() + 3600_000).toISOString() }, { ...P[0], at: ago(5 * 24 * 60) }, good], events: [{ at: ago(6 * 24 * 60), kind: 'GPS_OFF' }] })
    expect(r.status).toBe(201)
    expect(r.body.data).toMatchObject({ saved: 1, skipped: 3 })
    expect(await prisma.locationPoint.count({ where: { userId: IDS.tech2, at: new Date(good.at) } })).toBe(1)
    expect(await prisma.trackingEvent.count({ where: { userId: IDS.tech2 } })).toBe(0)
    await prisma.locationPoint.deleteMany({ where: { userId: IDS.tech2 } })
    await prisma.trackingDay.deleteMany({ where: { userId: IDS.tech2 } })
  })
  it("corrects a phone clock that is wrong by the gap between the phone's sentAt and the server", async () => {
    // Phone clock 20 minutes fast: its "now" and its point times are 20 min ahead.
    const fast = (min) => new Date(Date.now() + 20 * 60_000 - min * 60_000).toISOString()
    const r = await post(IDS.tech2, { sentAt: fast(0), points: [{ at: fast(10), latitude: 18.6, longitude: 73.9, accuracy: 10 }], events: [{ at: fast(5), kind: 'GPS_OFF' }] })
    expect(r.body.data).toMatchObject({ saved: 1, skipped: 0 })
    const [pt] = await prisma.locationPoint.findMany({ where: { userId: IDS.tech2 } })
    expect(Math.abs(pt.at.getTime() - (Date.now() - 10 * 60_000))).toBeLessThan(15_000)
    expect(await prisma.trackingEvent.count({ where: { userId: IDS.tech2 } })).toBe(1)
    await prisma.locationPoint.deleteMany({ where: { userId: IDS.tech2 } })
    await prisma.trackingEvent.deleteMany({ where: { userId: IDS.tech2 } })
    await prisma.trackingDay.deleteMany({ where: { userId: IDS.tech2 } })
  })
  it('saves, and a re-send of the same points is harmless', async () => {
    const r = await post(IDS.tech, { points: P })
    expect(r.status).toBe(201)
    expect(r.body.data.saved).toBe(4)
    const again = await post(IDS.tech, { points: P, events: [] })
    expect(again.body.data.saved).toBe(0)
    expect(await prisma.locationPoint.count({ where: { userId: IDS.tech } })).toBe(4)
  })
  it("keeps the day's summary: one place for the repeated readings, distance between places", async () => {
    const day = await prisma.trackingDay.findUnique({ where: { userId_day: { userId: IDS.tech, day: istDay(P[0].at) } } })
    expect(day.pointCount).toBe(4)
    expect(day.places).toHaveLength(2)
    expect(day.places[0].count).toBe(3)
    expect(day.distanceMeters).toBeGreaterThan(1000)
  })
})

describe('reading it back', () => {
  it('area head: their technicians, each with the last point', async () => {
    const r = await get(IDS.head, '/team')
    expect(r.status).toBe(200)
    expect(r.body.data.rows.map((x) => x.user.id)).toEqual([IDS.tech])
    expect(r.body.data.rows[0].last).toMatchObject({ latitude: 18.51 })
    expect(r.body.data.rows[0].today.distanceMeters).toBeGreaterThan(1000)
    expect((await get(IDS.head2, '/team')).body.data.rows.map((x) => x.user.id)).toEqual([IDS.tech2])
  })
  it('admin sees every technician, sales executive, team leader and area head, never sales managers; technicians and sales executives have no team', async () => {
    const ids = (await get(IDS.admin, '/team')).body.data.rows.map((x) => x.user.id)
    expect(ids).toEqual(expect.arrayContaining([IDS.tech, IDS.tech2, IDS.techLone, IDS.se, IDS.se2, IDS.seLone, IDS.tl, IDS.tl2, IDS.head, IDS.head2]))
    expect(ids).not.toContain(IDS.sm)
    expect(ids).not.toContain(IDS.admin)
    expect((await get(IDS.se, '/team')).status).toBe(403)
    expect((await get(IDS.tech, '/team')).status).toBe(403)
  })
  it('team leader: their sales executives; sales manager: theirs', async () => {
    const tl = await get(IDS.tl, '/team')
    expect(tl.status).toBe(200)
    expect(tl.body.data.rows.map((x) => x.user.id)).toEqual([IDS.se])
    expect(tl.body.data.rows[0].last).toMatchObject({ latitude: 18.51 })
    expect((await get(IDS.tl2, '/team')).body.data.rows.map((x) => x.user.id)).toEqual([IDS.se2])
    expect((await get(IDS.sm, '/team')).body.data.rows.map((x) => x.user.id)).toEqual([IDS.se])
    expect((await get(IDS.sm2, '/team')).body.data.rows.map((x) => x.user.id)).toEqual([IDS.se2])
  })
  it('each row carries the role and the team (area head or team leader), null when there is none', async () => {
    const rows = (await get(IDS.admin, '/team')).body.data.rows
    const row = (id) => rows.find((x) => x.user.id === id)
    expect(row(IDS.tech).user).toEqual({ id: IDS.tech, name: IDS.tech, role: 'TECHNICIAN' })
    expect(row(IDS.tech).team).toEqual({ id: IDS.head, name: IDS.head, kind: 'AREA_HEAD' })
    expect(row(IDS.se).user).toEqual({ id: IDS.se, name: IDS.se, role: 'SALES_EXECUTIVE' })
    expect(row(IDS.se).team).toEqual({ id: IDS.tl, name: IDS.tl, kind: 'TEAM_LEADER' })
    expect(row(IDS.techLone).team).toBeNull()
    expect(row(IDS.seLone).team).toBeNull()
    const head = (await get(IDS.head, '/team')).body.data.rows
    expect(head[0].team).toEqual({ id: IDS.head, name: IDS.head, kind: 'AREA_HEAD' })
  })
  it("a leader's own row (admin's view): their own team — TL as TEAM_LEADER, area head as AREA_HEAD", async () => {
    const rows = (await get(IDS.admin, '/team')).body.data.rows
    const row = (id) => rows.find((x) => x.user.id === id)
    expect(row(IDS.tl).user).toEqual({ id: IDS.tl, name: IDS.tl, role: 'TEAM_LEADER' })
    expect(row(IDS.tl).team).toEqual({ id: IDS.tl, name: IDS.tl, kind: 'TEAM_LEADER' })
    expect(row(IDS.tl).last).toMatchObject({ latitude: 18.51 })
    expect(row(IDS.head).user).toEqual({ id: IDS.head, name: IDS.head, role: 'AREA_HEAD' })
    expect(row(IDS.head).team).toEqual({ id: IDS.head, name: IDS.head, kind: 'AREA_HEAD' })
    expect(row(IDS.head2).team).toEqual({ id: IDS.head2, name: IDS.head2, kind: 'AREA_HEAD' })
  })
  it('leaders keep their team and never see themselves or another leader in it', async () => {
    expect((await get(IDS.head, '/team')).body.data.rows.map((x) => x.user.id)).toEqual([IDS.tech])
    expect((await get(IDS.tl, '/team')).body.data.rows.map((x) => x.user.id)).toEqual([IDS.se])
    // A sales manager still follows their sales executives only, not team leaders.
    expect((await get(IDS.sm, '/team')).body.data.rows.map((x) => x.user.id)).toEqual([IDS.se])
  })
  it("a leader's day: their own and the admin's; nobody else's", async () => {
    const date = istDay(P[0].at)
    for (const [leader, others] of [
      [IDS.tl, [IDS.tl2, IDS.sm, IDS.se, IDS.head, IDS.tech]],
      [IDS.head, [IDS.head2, IDS.tl, IDS.tech, IDS.sm]],
    ]) {
      const q = `/day?userId=${leader}&date=${date}`
      const own = await get(leader, q)
      expect(own.status).toBe(200)
      expect(own.body.data.places).toHaveLength(2)
      expect((await get(IDS.admin, q)).status).toBe(200)
      for (const who of others) expect((await get(who, q)).status).toBe(404)
    }
  })
  it("a sales executive's day: their own, their team leader's and manager's, the admin's; never another team's", async () => {
    const date = istDay(P[0].at)
    const q = `/day?userId=${IDS.se}&date=${date}`
    for (const who of [IDS.se, IDS.tl, IDS.sm, IDS.admin]) expect((await get(who, q)).status).toBe(200)
    expect((await get(IDS.se, q)).body.data.places).toHaveLength(2)
    for (const who of [IDS.tl2, IDS.sm2, IDS.se2, IDS.head, IDS.tech]) expect((await get(who, q)).status).toBe(404)
    // A team leader cannot read a technician, an area head cannot read a sales executive.
    expect((await get(IDS.tl, `/day?userId=${IDS.tech}&date=${date}`)).status).toBe(404)
  })
  it("one day: the technician's own, their area head's, never another team's", async () => {
    const date = istDay(P[0].at)
    const mine = await get(IDS.tech, `/day?userId=${IDS.tech}&date=${date}`)
    expect(mine.status).toBe(200)
    expect(mine.body.data).toMatchObject({ date, distanceMeters: expect.any(Number) })
    expect(mine.body.data.places).toHaveLength(2)
    expect((await get(IDS.head, `/day?userId=${IDS.tech}&date=${date}`)).status).toBe(200)
    expect((await get(IDS.head2, `/day?userId=${IDS.tech}&date=${date}`)).status).toBe(404)
    expect((await get(IDS.tech2, `/day?userId=${IDS.tech}&date=${date}`)).status).toBe(404)
  })
  it('a day with nothing is an empty day, not an error', async () => {
    const r = await get(IDS.admin, `/day?userId=${IDS.tech2}&date=2026-01-01`)
    expect(r.body.data).toMatchObject({ pointCount: 0, distanceMeters: 0, places: [], gaps: [] })
  })
})

describe('90-day sweep', () => {
  it('deletes old points and events, keeps the day summary', async () => {
    await prisma.locationPoint.create({ data: { userId: IDS.tech2, at: new Date(Date.now() - 91 * 86400_000), latitude: 1, longitude: 1 } })
    await prisma.trackingDay.create({ data: { userId: IDS.tech2, day: '2020-01-01', pointCount: 1, distanceMeters: 0 } })
    const r = await sweepOldTracking(new Date())
    expect(r.points).toBeGreaterThanOrEqual(1)
    expect(await prisma.locationPoint.count({ where: { userId: IDS.tech2 } })).toBe(0)
    expect(await prisma.trackingDay.count({ where: { userId: IDS.tech2 } })).toBe(1)
  })
})

describe('the phone is told when the day is over (HRMS, 29 Dec 2026)', () => {
  const EMP = `${S}-emp`
  const upload = async () => (await request(app).post('/api/v1/tracking/points').set(...as(IDS.tech)).send({ points: [] })).body.data.dayOpen
  const today = () => new Date(new Date(Date.now() + 5.5 * 3600_000).toISOString().slice(0, 10))
  afterAll(async () => {
    await prisma.user.updateMany({ where: { id: IDS.tech }, data: { employeeId: null } })
    await prisma.hrmsDay.deleteMany({ where: { employeeId: EMP } })
  })
  it('unknown without an employee ID or a punch; open at work; closed after punching out', async () => {
    expect(await upload()).toBe(null)
    await prisma.user.update({ where: { id: IDS.tech }, data: { employeeId: EMP } })
    expect(await upload()).toBe(null)
    await prisma.hrmsDay.create({ data: { employeeId: EMP, date: today(), items: [], inAt: new Date() } })
    expect(await upload()).toBe(true)
    await prisma.hrmsDay.updateMany({ where: { employeeId: EMP }, data: { outAt: new Date() } })
    expect(await upload()).toBe(false)
  })
})
