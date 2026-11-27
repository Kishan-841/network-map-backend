import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import request from 'supertest'
import jwt from 'jsonwebtoken'
import { createApp } from '../src/app.js'
import { env } from '../src/config/env.js'
import { prisma } from '../src/lib/prisma.js'

// Part 2 API (spec docs/superpowers/specs/2026-11-27-technicians-02-attendance-design.md).
const app = createApp()
const S = `att-${Date.now()}`
const IDS = {
  admin: `${S}-admin`, head: `${S}-head`, tech: `${S}-tech`, otherTech: `${S}-tech2`, otherHead: `${S}-head2`,
  sm: `${S}-sm`, tl: `${S}-tl`, se: `${S}-se`, otherSe: `${S}-se2`,
}
const as = (id) => ['Authorization', `Bearer ${jwt.sign({ sub: id }, env.jwtSecret, { audience: 'staff', expiresIn: '1h' })}`]
// A link to one of OUR uploads (whichever storage driver the dev env uses).
const base = () => (env.storageDriver === 'r2' ? env.r2.publicUrl : `${env.appUrl}/uploads`)
const ours = (k, owner = IDS.se) => `${base()}/attendance/${owner}/2026/11/${k}.jpg`
const proof = (k, owner) => ({ latitude: 18.52, longitude: 73.85, photoUrl: ours(k, owner) })
const PAST = '2026-11-02' // a Monday
const MONTH = '2026-11'
// The weekly-off setting is one shared row: keep whatever the dev DB had and put it back.
let savedSetting = null

beforeAll(async () => {
  savedSetting = await prisma.attendanceSetting.findUnique({ where: { id: 'default' } })
  const user = (id, role, extra = {}) => prisma.user.create({ data: { id, name: id, email: `${id}@t.local`, passwordHash: 'x', role, ...extra } })
  await user(IDS.admin, 'ADMIN')
  await user(IDS.head, 'AREA_HEAD')
  await user(IDS.otherHead, 'AREA_HEAD')
  await user(IDS.tech, 'TECHNICIAN', { managerId: IDS.head })
  await user(IDS.otherTech, 'TECHNICIAN', { managerId: IDS.otherHead })
  await user(IDS.sm, 'SALES_MANAGER')
  await user(IDS.tl, 'TEAM_LEADER', { managerId: IDS.sm })
  await user(IDS.se, 'SALES_EXECUTIVE', { managerId: IDS.sm, teamLeaderId: IDS.tl })
  await user(IDS.otherSe, 'SALES_EXECUTIVE')
  // A past day for the technician: started late, ended on time.
  await prisma.attendanceDay.create({
    data: { userId: IDS.tech, date: new Date(`${PAST}T00:00:00Z`), startedAt: new Date(`${PAST}T10:20:00+05:30`), endedAt: new Date(`${PAST}T18:05:00+05:30`), startLat: 1, startLng: 1, endLat: 1, endLng: 1 },
  })
})

afterAll(async () => {
  const ids = Object.values(IDS)
  await prisma.attendanceDay.deleteMany({ where: { userId: { in: ids } } })
  await prisma.attendanceHoliday.deleteMany({ where: { name: { startsWith: S } } })
  if (savedSetting) await prisma.attendanceSetting.update({ where: { id: 'default' }, data: { weeklyOff: savedSetting.weeklyOff } })
  else await prisma.attendanceSetting.deleteMany({ where: { id: 'default' } })
  await prisma.systemLog.deleteMany({ where: { userId: { in: ids } } })
  await prisma.user.deleteMany({ where: { id: { in: [IDS.tech, IDS.otherTech, IDS.se] } } })
  await prisma.user.deleteMany({ where: { id: { in: ids } } })
  await prisma.$disconnect()
})

describe('Start / End day', () => {
  it('needs an attendance role', async () => {
    expect((await request(app).post('/api/v1/attendance/start').set(...as(IDS.admin)).send(proof('a'))).status).toBe(403)
    expect((await request(app).post('/api/v1/attendance/start').set(...as(IDS.sm)).send(proof('a'))).status).toBe(403)
  })
  it('needs a location and one of our own uploaded photos', async () => {
    const t = as(IDS.se)
    expect((await request(app).post('/api/v1/attendance/start').set(...t).send({ photoUrl: ours('x') })).status).toBe(400)
    expect((await request(app).post('/api/v1/attendance/start').set(...t).send({ ...proof('x'), photoUrl: 'https://evil.example/x.jpg' })).status).toBe(400)
  })
  it('a selfie must be YOUR attendance upload — not any file in our storage (security review)', async () => {
    const t = as(IDS.se)
    const someoneElse = proof('x', IDS.tech)
    expect((await request(app).post('/api/v1/attendance/start').set(...t).send(someoneElse)).status).toBe(400)
    const otherUpload = { ...proof('x'), photoUrl: `${base()}/2026/11/cheque.jpg` }
    expect((await request(app).post('/api/v1/attendance/start').set(...t).send(otherUpload)).status).toBe(400)
  })
  it('the selfie upload route needs an attendance role and a file', async () => {
    expect((await request(app).post('/api/v1/attendance/selfie').set(...as(IDS.admin))).status).toBe(403)
    expect((await request(app).post('/api/v1/attendance/selfie').set(...as(IDS.se))).status).toBe(400)
  })
  it("can't end before starting", async () => {
    expect((await request(app).post('/api/v1/attendance/end').set(...as(IDS.se)).send(proof('e'))).status).toBe(400)
  })
  it('starts once, ends once', async () => {
    const t = as(IDS.se)
    const start = await request(app).post('/api/v1/attendance/start').set(...t).send(proof('s1'))
    expect(start.status).toBe(201)
    expect(start.body.data.startedAt).toBeTruthy()
    expect((await request(app).post('/api/v1/attendance/start').set(...t).send(proof('s2'))).status).toBe(409)
    const end = await request(app).post('/api/v1/attendance/end').set(...t).send(proof('e1'))
    expect(end.status).toBe(200)
    expect(end.body.data.endedAt).toBeTruthy()
    expect((await request(app).post('/api/v1/attendance/end').set(...t).send(proof('e2'))).status).toBe(409)
  })
  it('GET today tells the app whether to block and what state the day is in', async () => {
    const res = await request(app).get('/api/v1/attendance/today').set(...as(IDS.tech))
    expect(res.status).toBe(200)
    expect(res.body.data).toHaveProperty('needsStart')
    expect(res.body.data).toHaveProperty('state')
    expect(res.body.data.record).toBe(null)
    const done = await request(app).get('/api/v1/attendance/today').set(...as(IDS.se))
    expect(done.body.data.needsStart).toBe(false)
    expect(done.body.data.record.endedAt).toBeTruthy()
  })
})

describe('calendars: who sees whom', () => {
  const cal = (who, userId) => request(app).get('/api/v1/attendance/calendar').query({ userId, month: MONTH }).set(...as(who))
  it('everyone sees their own month, with each day computed', async () => {
    const res = await cal(IDS.tech, IDS.tech)
    expect(res.status).toBe(200)
    expect(res.body.data.days).toHaveLength(30)
    expect(res.body.data.days.find((d) => d.date === PAST)).toMatchObject({ state: 'LATE', late: true, leftEarly: false })
    expect(res.body.data.days.find((d) => d.date === '2026-11-03').state).toBe('ABSENT')
  })
  it('an area head sees their own technicians only', async () => {
    expect((await cal(IDS.head, IDS.tech)).status).toBe(200)
    expect((await cal(IDS.head, IDS.otherTech)).status).toBe(404)
  })
  it('a team leader sees their executives; a sales manager their TLs and executives; the admin everyone', async () => {
    expect((await cal(IDS.tl, IDS.se)).status).toBe(200)
    expect((await cal(IDS.tl, IDS.otherSe)).status).toBe(404)
    expect((await cal(IDS.sm, IDS.tl)).status).toBe(200)
    expect((await cal(IDS.sm, IDS.se)).status).toBe(200)
    expect((await cal(IDS.admin, IDS.otherTech)).status).toBe(200)
  })
  it("a technician can't see someone else's calendar", async () => {
    expect((await cal(IDS.tech, IDS.otherTech)).status).toBe(404)
  })
  it('the team view lists the people I may see, for one day', async () => {
    const res = await request(app).get('/api/v1/attendance/team').query({ date: PAST }).set(...as(IDS.head))
    expect(res.status).toBe(200)
    expect(res.body.data.rows.map((r) => r.user.id)).toEqual([IDS.tech])
    expect(res.body.data.rows[0]).toMatchObject({ state: 'LATE' })
  })
})

describe('marking a day', () => {
  const mark = (who, body) => request(app).put('/api/v1/attendance/override').set(...as(who)).send(body)
  it('needs a reason, and only the right manager may do it', async () => {
    expect((await mark(IDS.head, { userId: IDS.tech, date: '2026-11-03', status: 'PRESENT' })).status).toBe(400)
    expect((await mark(IDS.head, { userId: IDS.otherTech, date: '2026-11-03', status: 'PRESENT', reason: 'x' })).status).toBe(404)
    expect((await mark(IDS.sm, { userId: IDS.se, date: '2026-11-03', status: 'PRESENT', reason: 'x' })).status).toBe(403)
    expect((await mark(IDS.tech, { userId: IDS.tech, date: '2026-11-03', status: 'PRESENT', reason: 'x' })).status).toBe(403)
  })
  it('an area head marks a forgotten day present; it shows as marked, with who and why', async () => {
    const res = await mark(IDS.head, { userId: IDS.tech, date: '2026-11-03', status: 'PRESENT', reason: 'Was at the POP, phone dead' })
    expect(res.status).toBe(200)
    const day = (await request(app).get('/api/v1/attendance/calendar').query({ userId: IDS.tech, month: MONTH }).set(...as(IDS.tech))).body.data.days.find((d) => d.date === '2026-11-03')
    expect(day).toMatchObject({ state: 'MARKED_PRESENT', overrideReason: 'Was at the POP, phone dead', overrideBy: { id: IDS.head } })
  })
  it('a team leader and the admin may mark too; null clears a mark', async () => {
    expect((await mark(IDS.tl, { userId: IDS.se, date: '2026-11-04', status: 'ABSENT', reason: 'Not on the field' })).status).toBe(200)
    expect((await mark(IDS.admin, { userId: IDS.se, date: '2026-11-04', status: null, reason: 'Cleared' })).status).toBe(200)
  })
})

describe('off days are the admin’s choice', () => {
  it('only the admin changes holidays and the weekly off', async () => {
    expect((await request(app).post('/api/v1/attendance/holidays').set(...as(IDS.head)).send({ date: '2026-11-05', name: `${S} x` })).status).toBe(403)
    expect((await request(app).put('/api/v1/attendance/settings').set(...as(IDS.head)).send({ weeklyOff: [0] })).status).toBe(403)
  })
  it('a holiday and a weekly off change the computed days', async () => {
    const holiday = await request(app).post('/api/v1/attendance/holidays').set(...as(IDS.admin)).send({ date: '2026-11-05', name: `${S} Bhai Dooj` })
    expect(holiday.status).toBe(201)
    expect((await request(app).put('/api/v1/attendance/settings').set(...as(IDS.admin)).send({ weeklyOff: [0] })).status).toBe(200)
    const days = (await request(app).get('/api/v1/attendance/calendar').query({ userId: IDS.tech, month: MONTH }).set(...as(IDS.tech))).body.data.days
    expect(days.find((d) => d.date === '2026-11-05')).toMatchObject({ state: 'HOLIDAY', holidayName: `${S} Bhai Dooj` })
    expect(days.find((d) => d.date === '2026-11-08').state).toBe('OFF') // a Sunday
    expect((await request(app).delete(`/api/v1/attendance/holidays/${holiday.body.data.id}`).set(...as(IDS.admin))).status).toBe(200)
    expect((await request(app).get('/api/v1/attendance/settings').set(...as(IDS.tech))).body.data.weeklyOff).toEqual([0])
  })
})
