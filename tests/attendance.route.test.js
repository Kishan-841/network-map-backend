import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import request from 'supertest'
import jwt from 'jsonwebtoken'
import { createApp } from '../src/app.js'
import { env } from '../src/config/env.js'
import { prisma } from '../src/lib/prisma.js'
import { istDay } from '../src/lib/attendance.js'
import { attendanceRepository } from '../src/modules/attendance/attendance.repository.js'
import { createAttendanceService } from '../src/modules/attendance/attendance.service.js'

// Attendance as the HRMS has it (spec docs/superpowers/specs/2026-12-29-hrms-attendance-design.md).
const app = createApp()
const S = `att-${Date.now()}`
const IDS = {
  admin: `${S}-admin`, head: `${S}-head`, tech: `${S}-tech`, otherTech: `${S}-tech2`, otherHead: `${S}-head2`,
  sm: `${S}-sm`, tl: `${S}-tl`, se: `${S}-se`, otherSe: `${S}-se2`,
}
const EMP = { tech: `${S}E1`, se: `${S}E2`, tl: `${S}E3`, otherSe: `${S}E4` }
const as = (id) => ['Authorization', `Bearer ${jwt.sign({ sub: id }, env.jwtSecret, { audience: 'staff', expiresIn: '1h' })}`]
const get = (path, who, query = {}) => request(app).get(`/api/v1/attendance/${path}`).query(query).set(...as(who))
const TODAY = istDay(new Date())
const PAST = '2026-11-02'
const MONTH = '2026-11'

beforeAll(async () => {
  const user = (id, role, extra = {}) => prisma.user.create({ data: { id, name: id, email: `${id}@t.local`, passwordHash: 'x', role, ...extra } })
  await user(IDS.admin, 'ADMIN')
  await user(IDS.head, 'AREA_HEAD')
  await user(IDS.otherHead, 'AREA_HEAD')
  await user(IDS.tech, 'TECHNICIAN', { managerId: IDS.head, employeeId: EMP.tech })
  await user(IDS.otherTech, 'TECHNICIAN', { managerId: IDS.otherHead })
  await user(IDS.sm, 'SALES_MANAGER')
  await user(IDS.tl, 'TEAM_LEADER', { managerId: IDS.sm, employeeId: EMP.tl })
  await user(IDS.se, 'SALES_EXECUTIVE', { managerId: IDS.sm, teamLeaderId: IDS.tl, employeeId: EMP.se })
  await user(IDS.otherSe, 'SALES_EXECUTIVE', { employeeId: EMP.otherSe })
  const at = (d, t) => new Date(`${d}T${t}:00+05:30`)
  const hrmsDay = (employeeId, date, items, inAt = null, outAt = null) => prisma.hrmsDay.create({ data: { employeeId, date: new Date(date), items, inAt, outAt } })
  await hrmsDay(EMP.tech, PAST, ['In:10:20 AM', 'Out:06:05 PM', 'InOut:P', 'l_t_m_k:Late Mark'], at(PAST, '10:20'), at(PAST, '18:05'))
  await hrmsDay(EMP.tech, '2026-11-03', ['InOut:A'])
  await hrmsDay(EMP.tech, '2026-11-04', ['Leave:PL [SUBMIT]', 'InOut:A'])
  await hrmsDay(EMP.tech, TODAY, ['In:12:01 AM', 'InOut:ABSHD'], at(TODAY, '00:01'))
  await prisma.hrmsPerson.create({ data: { employeeId: EMP.tech, found: true, name: 'Name In Hrms', syncedAt: new Date() } })
  await prisma.hrmsPerson.create({ data: { employeeId: EMP.tl, found: false, syncedAt: new Date() } })
  await prisma.hrmsPerson.create({ data: { employeeId: EMP.otherSe, found: true, name: 'Gone', leftOn: new Date('2025-12-31'), syncedAt: new Date() } })
})

afterAll(async () => {
  const ids = Object.values(IDS)
  await prisma.hrmsDay.deleteMany({ where: { employeeId: { startsWith: S } } })
  await prisma.hrmsPerson.deleteMany({ where: { employeeId: { startsWith: S } } })
  await prisma.systemLog.deleteMany({ where: { userId: { in: ids } } })
  await prisma.user.deleteMany({ where: { id: { in: [IDS.tech, IDS.otherTech, IDS.se] } } })
  await prisma.user.deleteMany({ where: { id: { in: ids } } })
  await prisma.$disconnect()
})

describe('my day', () => {
  it('comes from the HRMS, in the shape older app versions read', async () => {
    const res = await get('today', IDS.tech)
    expect(res.status).toBe(200)
    expect(res.body.data).toMatchObject({ state: 'WORKING', problem: null, attendanceRole: true, needsStart: false, endedAt: null, record: { endedAt: null } })
    expect(res.body.data.record.startedAt).toBe(res.body.data.startedAt)
    expect(res.body.data.syncedAt).toBeTruthy()
  })
  it('says why when it cannot be shown, and never blocks the app', async () => {
    for (const [who, state] of [[IDS.otherTech, 'NO_ID'], [IDS.se, 'NOT_SYNCED'], [IDS.tl, 'NOT_IN_HRMS'], [IDS.otherSe, 'LEFT']]) {
      expect((await get('today', who)).body.data, state).toMatchObject({ state, problem: state, record: null, needsStart: false })
    }
  })
  it('a role without attendance gets an empty day', async () => {
    expect((await get('today', IDS.admin)).body.data).toMatchObject({ attendanceRole: false, problem: null, record: null, needsStart: false })
  })
})

describe('calendars: who sees whom', () => {
  const cal = (who, userId, month = MONTH) => get('calendar', who, { userId, month })
  it('everyone sees their own month, each day as the HRMS has it', async () => {
    const { status, body } = await cal(IDS.tech, IDS.tech)
    expect(status).toBe(200)
    const day = (d) => body.data.days.find((x) => x.date === d)
    expect(body.data).toMatchObject({ problem: null, copied: true, user: { employeeId: EMP.tech } })
    expect(body.data.days).toHaveLength(30)
    expect(day(PAST)).toMatchObject({ state: 'LATE', late: true, leftEarly: false })
    expect(day('2026-11-03').state).toBe('ABSENT')
    expect(day('2026-11-04')).toMatchObject({ state: 'LEAVE_REQUESTED', notes: ['Leave (PL) requested'] })
    expect(day('2026-11-05').state).toBe('NONE')
  })
  it('a month that was never copied says so', async () => {
    expect((await cal(IDS.tech, IDS.tech, '2026-05')).body.data.copied).toBe(false)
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
    expect((await cal(IDS.admin, IDS.otherTech)).body.data.problem).toBe('NO_ID')
  })
  it("a technician can't see someone else's calendar", async () => {
    expect((await cal(IDS.tech, IDS.otherTech)).status).toBe(404)
  })
})

describe('the team', () => {
  it('lists the people I may see for one day; only the admin sees the HRMS name', async () => {
    const res = await get('team', IDS.head, { date: PAST })
    expect(res.body.data.rows).toHaveLength(1)
    expect(res.body.data.rows[0]).toMatchObject({ user: { id: IDS.tech, employeeId: EMP.tech }, state: 'LATE', problem: null })
    expect(res.body.data.rows[0].user).not.toHaveProperty('hrmsName')
    const all = (await get('team', IDS.admin, { date: PAST })).body.data.rows
    expect(all.find((r) => r.user.id === IDS.tech).user.hrmsName).toBe('Name In Hrms')
    expect(all.find((r) => r.user.id === IDS.otherTech).state).toBe('NO_ID')
  })
  it('a technician has no team', async () => {
    expect((await get('team', IDS.tech)).status).toBe(403)
  })
})

describe('nothing is recorded or marked here any more', () => {
  it('the old calls answer 410 with where to go', async () => {
    for (const [method, path] of [['post', 'start'], ['post', 'end'], ['post', 'selfie'], ['put', 'override'], ['put', 'settings'], ['post', 'holidays']]) {
      const res = await request(app)[method](`/api/v1/attendance/${path}`).set(...as(IDS.admin)).send({})
      expect(res.status, path).toBe(410)
      expect(res.body.error.message).toContain('HRMS')
    }
  })
})

describe('the copy, for the admin', () => {
  it('only the admin sees it or starts it', async () => {
    expect((await get('sync', IDS.head)).status).toBe(403)
    expect((await request(app).post('/api/v1/attendance/sync').set(...as(IDS.sm))).status).toBe(403)
    expect((await get('sync', IDS.admin)).status).toBe(200)
  })
  it('is off in tests: a test run can never sign in to the real HRMS', async () => {
    expect((await get('sync', IDS.admin)).body.data.enabled).toBe(false)
    expect((await request(app).post('/api/v1/attendance/sync').set(...as(IDS.admin))).status).toBe(503)
  })
  it('starts and answers at once', async () => {
    let ran = 0
    const sync = { enabled: true, isRunning: () => true, state: async () => null, run: async () => (ran += 1) }
    expect(await createAttendanceService({ sync }).syncNow()).toEqual({ enabled: true, running: true, lastRunAt: null, lastOkAt: null, lastError: null })
    expect(ran).toBe(1)
  })
  it('the repository has what the service calls', () => {
    for (const m of ['findUser', 'people', 'hrmsDays', 'hrmsPeople']) expect(typeof attendanceRepository[m]).toBe('function')
  })
})
