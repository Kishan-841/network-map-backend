import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import request from 'supertest'
import jwt from 'jsonwebtoken'
import { createApp } from '../src/app.js'
import { env } from '../src/config/env.js'
import { prisma } from '../src/lib/prisma.js'
import { createTrackingAlerts, silentTechnicians } from '../src/modules/tracking/tracking-alerts.service.js'

// GPS-off / silent-technician notifications (owner, 30 Nov 2026).
const app = createApp()
const S = `tal-${Date.now()}`
const IDS = { head: `${S}-head`, tech: `${S}-tech`, other: `${S}-other`, sm: `${S}-sm`, tl: `${S}-tl`, se: `${S}-se` }
const as = (id) => ['Authorization', `Bearer ${jwt.sign({ sub: id }, env.jwtSecret, { audience: 'staff', expiresIn: '1h' })}`]
// A fixed working-day clock: 30 Nov 2026, IST.
const T = (h, m) => new Date(Date.UTC(2026, 10, 30, h, m) - 5.5 * 3600_000)
// Their day is open: punched in at 9:40 in the HRMS, not out (since 29 Dec 2026).
const punchIn = async (userId) => {
  await prisma.user.update({ where: { id: userId }, data: { employeeId: userId } })
  await prisma.hrmsPerson.create({ data: { employeeId: userId, found: true, syncedAt: T(13, 0) } })
  await prisma.hrmsDay.create({ data: { employeeId: userId, date: new Date('2026-11-30'), items: [], inAt: T(9, 40) } })
}
const tok = (n) => `ExponentPushToken[${S}-${n}]`

beforeAll(async () => {
  const user = (id, role, extra = {}) => prisma.user.create({ data: { id, name: id, email: `${id}@t.local`, passwordHash: 'x', role, ...extra } })
  await user(IDS.head, 'AREA_HEAD')
  await user(IDS.tech, 'TECHNICIAN', { managerId: IDS.head })
  await user(IDS.other, 'TECHNICIAN', { managerId: IDS.head })
  await punchIn(IDS.tech)
  await punchIn(IDS.other)
  await prisma.locationPoint.create({ data: { userId: IDS.tech, at: T(11, 0), latitude: 18.5, longitude: 73.8 } })
  await prisma.locationPoint.create({ data: { userId: IDS.other, at: T(11, 20), latitude: 18.5, longitude: 73.8 } })
  // A sales executive: managerId is their sales manager, teamLeaderId their team leader.
  await user(IDS.sm, 'SALES_MANAGER')
  await user(IDS.tl, 'TEAM_LEADER', { managerId: IDS.sm })
  await user(IDS.se, 'SALES_EXECUTIVE', { managerId: IDS.sm, teamLeaderId: IDS.tl })
  await punchIn(IDS.se)
  await prisma.locationPoint.create({ data: { userId: IDS.se, at: T(11, 0), latitude: 18.5, longitude: 73.8 } })
})
afterAll(async () => {
  await prisma.hrmsDay.deleteMany({ where: { employeeId: { startsWith: S } } })
  await prisma.hrmsPerson.deleteMany({ where: { employeeId: { startsWith: S } } })
  await prisma.user.deleteMany({ where: { id: { in: [IDS.tech, IDS.other, IDS.se] } } })
  await prisma.user.deleteMany({ where: { id: IDS.tl } })
  await prisma.user.deleteMany({ where: { id: { in: Object.values(IDS) } } })
  await prisma.$disconnect()
})

describe('staff phones register for notifications', () => {
  it('any signed-in staff member; a bad token is refused', async () => {
    expect((await request(app).post('/api/v1/staff-push-tokens').set(...as(IDS.tech)).send({ token: 'nope', platform: 'android' })).status).toBe(400)
    for (const [who, n] of [[IDS.tech, 't'], [IDS.head, 'h']]) {
      const r = await request(app).post('/api/v1/staff-push-tokens').set(...as(who)).send({ token: tok(n), platform: 'android' })
      expect(r.status).toBe(200)
    }
    expect(await prisma.staffPushToken.count({ where: { userId: { in: [IDS.tech, IDS.head] } } })).toBe(2)
  })
  it('a phone that changes hands moves to the new person; delete removes it', async () => {
    await request(app).post('/api/v1/staff-push-tokens').set(...as(IDS.other)).send({ token: tok('x'), platform: 'android' })
    await request(app).post('/api/v1/staff-push-tokens').set(...as(IDS.tech)).send({ token: tok('x'), platform: 'android' })
    expect((await prisma.staffPushToken.findUnique({ where: { token: tok('x') } })).userId).toBe(IDS.tech)
    await request(app).delete('/api/v1/staff-push-tokens').set(...as(IDS.tech)).send({ token: tok('x') })
    expect(await prisma.staffPushToken.count({ where: { token: tok('x') } })).toBe(0)
  })
})

describe('a signed-out phone can still be forgotten', () => {
  it('POST /staff-push-tokens/forget needs no sign-in, only the token itself', async () => {
    await prisma.staffPushToken.create({ data: { userId: IDS.head, token: tok('f'), platform: 'android' } })
    const r = await request(app).post('/api/v1/staff-push-tokens/forget').send({ token: tok('f') })
    expect(r.status).toBe(200)
    expect(await prisma.staffPushToken.count({ where: { token: tok('f') } })).toBe(0)
    expect((await request(app).post('/api/v1/staff-push-tokens/forget').send({ token: 'nope' })).status).toBe(400)
  })
})

describe('the silent-technician check', () => {
  const sent = []
  const push = { send: async (msgs) => (sent.push(...msgs), msgs.map(() => ({ status: 'ok' }))) }
  const at = (now) => createTrackingAlerts({ push, now: () => now })
  const to = (n) => sent.filter((m) => m.to === tok(n))

  it('30 minutes without a point: the technician and their area head are told', async () => {
    const r = await at(T(11, 35)).run({ only: [IDS.tech, IDS.other] })
    expect(r.alerted).toBe(1)
    expect(to('t')).toHaveLength(1)
    expect(to('t')[0]).toMatchObject({ title: 'Your location isn’t reaching Gazon', data: { kind: 'tracking-silent', userId: IDS.tech } })
    expect(to('h')).toHaveLength(1)
    expect(to('h')[0].title).toBe(`No location from ${IDS.tech}`)
  })
  it('ten minutes later: nobody is told again', async () => {
    await at(T(11, 45)).run({ only: [IDS.tech, IDS.other] })
    expect(to('t')).toHaveLength(1)
    expect(to('h')).toHaveLength(1)
  })
  it('half an hour later: the technician is reminded, the area head is not', async () => {
    await at(T(12, 6)).run({ only: [IDS.tech, IDS.other] })
    expect(to('t')).toHaveLength(2)
    expect(to('h').filter((m) => m.data.userId === IDS.tech)).toHaveLength(1)
  })
  it('GPS off reported by the phone changes the words', async () => {
    await prisma.locationPoint.create({ data: { userId: IDS.other, at: T(12, 0), latitude: 18.5, longitude: 73.8 } })
    await prisma.trackingEvent.create({ data: { userId: IDS.other, at: T(12, 5), kind: 'GPS_OFF' } })
    await at(T(12, 40)).run({ only: [IDS.other] })
    expect(to('h').filter((m) => m.data.userId === IDS.other).at(-1).title).toBe(`${IDS.other}’s GPS is off`)
  })
  it('a push Expo refuses (e.g. no FCM key yet) is not counted as sent — the next check tries again', async () => {
    await prisma.trackingAlert.deleteMany({ where: { userId: IDS.tech } })
    const refused = { send: async (msgs) => msgs.map(() => ({ status: 'error', message: 'no FCM key', details: { error: 'InvalidCredentials' } })) }
    await createTrackingAlerts({ push: refused, now: () => T(13, 0) }).run({ only: [IDS.tech] })
    expect(await prisma.trackingAlert.count({ where: { userId: IDS.tech } })).toBe(0)
    const before = sent.length
    await at(T(13, 5)).run({ only: [IDS.tech] })
    expect(sent.length).toBeGreaterThan(before)
    expect(await prisma.trackingAlert.count({ where: { userId: IDS.tech } })).toBe(1)
  })
  it('a phone the service says is gone is forgotten', async () => {
    const gone = { send: async (msgs) => msgs.map(() => ({ status: 'error', details: { error: 'DeviceNotRegistered' } })) }
    await prisma.trackingAlert.deleteMany({ where: { userId: IDS.tech } })
    await createTrackingAlerts({ push: gone, now: () => T(13, 0) }).run({ only: [IDS.tech] })
    expect(await prisma.staffPushToken.count({ where: { token: tok('t') } })).toBe(0)
  })
})

describe('a silent sales executive', () => {
  const sent = []
  const push = { send: async (msgs) => (sent.push(...msgs), msgs.map(() => ({ status: 'ok' }))) }
  const at = (now) => createTrackingAlerts({ push, now: () => now })
  const to = (n) => sent.filter((m) => m.to === tok(n))

  beforeAll(async () => {
    for (const [who, n] of [[IDS.se, 'se'], [IDS.tl, 'tl'], [IDS.sm, 'sm']]) {
      await prisma.staffPushToken.create({ data: { userId: who, token: tok(n), platform: 'android' } })
    }
  })

  it('is told like a technician; their team leader is told once (not the sales manager)', async () => {
    const r = await at(T(11, 35)).run({ only: [IDS.se] })
    expect(r).toEqual({ checked: 1, alerted: 1 })
    expect(to('se')).toHaveLength(1)
    expect(to('se')[0]).toMatchObject({ title: 'Your location isn’t reaching Gazon', data: { kind: 'tracking-silent', userId: IDS.se } })
    expect(to('tl')).toHaveLength(1)
    expect(to('tl')[0].title).toBe(`No location from ${IDS.se}`)
    expect(to('sm')).toHaveLength(0)
    await at(T(12, 6)).run({ only: [IDS.se] })
    expect(to('se')).toHaveLength(2)
    expect(to('tl')).toHaveLength(1)
  })
  it("the web Today page's silent list stays technicians only", async () => {
    expect(await silentTechnicians(T(11, 35), { id: { in: [IDS.se, IDS.tech] } })).toEqual([{ user: { id: IDS.tech, name: IDS.tech }, since: expect.any(Date) }])
  })
  it('no wording calls them a technician', () => {
    expect(JSON.stringify(sent).toLowerCase()).not.toContain('technician')
  })
})

describe('a silent team leader or area head (addendum 19 Dec)', () => {
  const sent = []
  const push = { send: async (msgs) => (sent.push(...msgs), msgs.map(() => ({ status: 'ok' }))) }
  const at = (now) => createTrackingAlerts({ push, now: () => now })
  const about = (id) => sent.filter((m) => m.data.userId === id)

  beforeAll(async () => {
    await prisma.staffPushToken.deleteMany({ where: { token: { startsWith: `ExponentPushToken[${S}` } } })
    for (const [who, n] of [[IDS.head, 'h2'], [IDS.tech, 't2'], [IDS.tl, 'tl2'], [IDS.sm, 'sm2'], [IDS.se, 'se2']]) {
      await prisma.staffPushToken.create({ data: { userId: who, token: tok(n), platform: 'android' } })
    }
    for (const who of [IDS.tl, IDS.head]) {
      await punchIn(who)
      await prisma.locationPoint.create({ data: { userId: who, at: T(11, 0), latitude: 18.5, longitude: 73.8 } })
    }
  })

  it('only they are told — never their sales manager, never anyone for an area head', async () => {
    const r = await at(T(11, 35)).run({ only: [IDS.tl, IDS.head] })
    expect(r).toEqual({ checked: 2, alerted: 2 })
    expect(about(IDS.tl).map((m) => m.to)).toEqual([tok('tl2')])
    expect(about(IDS.head).map((m) => m.to)).toEqual([tok('h2')])
    expect(about(IDS.tl)[0].title).toBe('Your location isn’t reaching Gazon')
  })
  it('they are reminded up to three times; still nobody else', async () => {
    await at(T(12, 6)).run({ only: [IDS.tl, IDS.head] })
    await at(T(12, 37)).run({ only: [IDS.tl, IDS.head] })
    await at(T(13, 8)).run({ only: [IDS.tl, IDS.head] })
    expect(about(IDS.tl).map((m) => m.to)).toEqual([tok('tl2'), tok('tl2'), tok('tl2')])
    expect(about(IDS.head).map((m) => m.to)).toEqual([tok('h2'), tok('h2'), tok('h2')])
  })
  it("the web Today page's silent list still leaves area heads out", async () => {
    expect(await silentTechnicians(T(11, 35), { id: { in: [IDS.head, IDS.tl] } })).toEqual([])
  })
})

describe('the day comes from the HRMS (29 Dec 2026)', () => {
  const run = async (now, only = [IDS.other]) => {
    const sent = []
    const push = { send: async (msgs) => (sent.push(...msgs), msgs.map(() => ({ status: 'ok' }))) }
    await prisma.trackingAlert.deleteMany({ where: { userId: { in: only } } })
    return { ...(await createTrackingAlerts({ push, now: () => now }).run({ only })), sent }
  }
  it('punched in but the app never opened: they are asked to open it', async () => {
    await prisma.locationPoint.deleteMany({ where: { userId: IDS.other } })
    await prisma.trackingEvent.deleteMany({ where: { userId: IDS.other } })
    await prisma.staffPushToken.create({ data: { userId: IDS.other, token: tok('o3'), platform: 'android' } })
    const { sent } = await run(T(10, 15))
    expect(sent.find((m) => m.to === tok('o3'))).toMatchObject({ title: 'Open Gazon Staff to record your route', body: 'You punched in at 09:40, but no location has arrived yet.' })
  })
  it('nobody is called silent on an old copy, or after punching out', async () => {
    await prisma.hrmsPerson.update({ where: { employeeId: IDS.other }, data: { syncedAt: T(10, 0) } })
    expect((await run(T(11, 0))).checked).toBe(0)
    await prisma.hrmsPerson.update({ where: { employeeId: IDS.other }, data: { syncedAt: T(11, 0) } })
    expect((await run(T(11, 0))).checked).toBe(1)
    await prisma.hrmsDay.updateMany({ where: { employeeId: IDS.other }, data: { outAt: T(10, 50) } })
    expect((await run(T(11, 0))).checked).toBe(0)
  })
})
