import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import request from 'supertest'
import jwt from 'jsonwebtoken'
import { createApp } from '../src/app.js'
import { env } from '../src/config/env.js'
import { prisma } from '../src/lib/prisma.js'

// Employee IDs for every user (spec docs/superpowers/specs/2026-12-21-employee-ids-design.md).
// Names and IDs carry a stamp so rows other test files make can never match them.
const app = createApp()
const S = `emp${Date.now()}`
const as = (id) => ['Authorization', `Bearer ${jwt.sign({ sub: id }, env.jwtSecret, { audience: 'staff', expiresIn: '1h' })}`]
const IDS = {
  admin: `${S}-admin`, ro: `${S}-ro`, mgr: `${S}-mgr`,
  yogA: `${S}-yoga`, yogB: `${S}-yogb`, bee: `${S}-bee`, cee: `${S}-cee`, dee: `${S}-dee`,
  head: `${S}-head`, tech: `${S}-tech`,
}
const NAME = { yog: `${S} Yogesh Joshi`, bee: `${S} Bee`, cee: `${S} Cee`, dee: `${S} Dee` }
const EID = (k) => `${S}-${k}`
const made = []
const post = (body, who = IDS.admin) => request(app).post('/api/v1/users/employee-ids').set(...as(who)).send(body)

beforeAll(async () => {
  const user = (id, name, role, extra = {}) => prisma.user.create({ data: { id, name, email: `${id}@t.local`, passwordHash: 'x', role, ...extra } })
  await user(IDS.admin, `${S} admin`, 'ADMIN')
  await user(IDS.ro, `${S} viewer`, 'READ_ONLY')
  await user(IDS.mgr, `${S} manager`, 'MANAGER')
  await user(IDS.yogA, NAME.yog, 'SURVEYOR')
  await user(IDS.yogB, `  ${NAME.yog.toUpperCase()} `, 'AREA_HEAD', { isActive: false })
  await user(IDS.bee, NAME.bee, 'SURVEYOR', { employeeId: EID('bee') })
  await user(IDS.cee, NAME.cee, 'SURVEYOR')
  await user(IDS.dee, NAME.dee, 'SURVEYOR')
  await user(IDS.head, `${S} head`, 'AREA_HEAD', { employeeId: EID('head') })
  await user(IDS.tech, `${S} tech`, 'TECHNICIAN', { managerId: IDS.head, employeeId: EID('tech') })
})

afterAll(async () => {
  const ids = [...Object.values(IDS), ...made]
  await prisma.systemLog.deleteMany({ where: { userId: { in: ids } } })
  await prisma.user.deleteMany({ where: { id: { in: [IDS.tech] } } })
  await prisma.user.deleteMany({ where: { id: { in: ids } } })
  await prisma.$disconnect()
})

describe('employeeId on create / edit / list', () => {
  it('create stores a trimmed ID and returns it', async () => {
    const res = await request(app).post('/api/v1/users').set(...as(IDS.admin))
      .send({ name: `${S} New`, email: `${S}-new@t.local`, password: 'secret123', role: 'SURVEYOR', employeeId: `  ${EID('new')} ` })
    expect(res.status).toBe(201)
    made.push(res.body.data.id)
    expect(res.body.data.employeeId).toBe(EID('new'))
  })
  it('create with a blank ID stores null', async () => {
    const res = await request(app).post('/api/v1/users').set(...as(IDS.admin))
      .send({ name: `${S} Blank`, email: `${S}-blank@t.local`, password: 'secret123', role: 'SURVEYOR', employeeId: '  ' })
    expect(res.status).toBe(201)
    made.push(res.body.data.id)
    expect(res.body.data.employeeId).toBeNull()
  })
  it('an ID over 40 characters is refused', async () => {
    const res = await request(app).post('/api/v1/users').set(...as(IDS.admin))
      .send({ name: `${S} Long`, email: `${S}-long@t.local`, password: 'secret123', role: 'SURVEYOR', employeeId: 'x'.repeat(41) })
    expect(res.status).toBe(400)
  })
  it('an ID a different-name login holds → 409 EMPLOYEE_ID_TAKEN naming the holder', async () => {
    const res = await request(app).post('/api/v1/users').set(...as(IDS.admin))
      .send({ name: `${S} Other`, email: `${S}-other@t.local`, password: 'secret123', role: 'SURVEYOR', employeeId: EID('bee') })
    expect(res.status).toBe(409)
    expect(res.body.error.code).toBe('EMPLOYEE_ID_TAKEN')
    expect(res.body.error.details.holder).toBe(NAME.bee)
  })
  it('a same-name login may share the ID', async () => {
    const res = await request(app).post('/api/v1/users').set(...as(IDS.admin))
      .send({ name: ` ${NAME.bee.toLowerCase()}`, email: `${S}-bee2@t.local`, password: 'secret123', role: 'AREA_HEAD', employeeId: EID('bee') })
    expect(res.status).toBe(201)
    made.push(res.body.data.id)
  })
  it('edit sets, refuses a taken ID, and clears with null', async () => {
    const ok = await request(app).patch(`/api/v1/users/${IDS.dee}`).set(...as(IDS.admin)).send({ employeeId: EID('dee') })
    expect(ok.status).toBe(200)
    expect(ok.body.data.employeeId).toBe(EID('dee'))
    const taken = await request(app).patch(`/api/v1/users/${IDS.dee}`).set(...as(IDS.admin)).send({ employeeId: EID('bee') })
    expect(taken.status).toBe(409)
    expect(taken.body.error.code).toBe('EMPLOYEE_ID_TAKEN')
    const cleared = await request(app).patch(`/api/v1/users/${IDS.dee}`).set(...as(IDS.admin)).send({ employeeId: null })
    expect(cleared.status).toBe(200)
    expect(cleared.body.data.employeeId).toBeNull()
  })
  it('renaming a login away from others who share its ID is refused', async () => {
    const res = await request(app).patch(`/api/v1/users/${IDS.bee}`).set(...as(IDS.admin)).send({ name: `${S} Renamed` })
    expect(res.status).toBe(409)
    expect(res.body.error.code).toBe('EMPLOYEE_ID_TAKEN')
  })
  it('the list carries employeeId, and search finds people by it', async () => {
    const all = await request(app).get('/api/v1/users').set(...as(IDS.admin))
    expect(all.body.data.find((u) => u.id === IDS.bee).employeeId).toBe(EID('bee'))
    const paged = await request(app).get('/api/v1/users').query({ page: 1, search: EID('bee') }).set(...as(IDS.admin))
    expect(paged.body.data.items.map((u) => u.id)).toContain(IDS.bee)
  })
  it('Team attendance rows carry employeeId', async () => {
    const res = await request(app).get('/api/v1/attendance/team').set(...as(IDS.head))
    expect(res.status).toBe(200)
    expect(res.body.data.rows.find((r) => r.user.id === IDS.tech).user.employeeId).toBe(EID('tech'))
  })
})

describe('POST /users/employee-ids', () => {
  it('ADMIN only: READ_ONLY and other roles get 403', async () => {
    const body = { rows: [{ name: NAME.cee, employeeId: EID('x') }], apply: true }
    expect((await post(body, IDS.ro)).status).toBe(403)
    expect((await post(body, IDS.mgr)).status).toBe(403)
    expect((await post(body, IDS.tech)).status).toBe(403)
  })
  it('validates the body', async () => {
    expect((await post({ rows: [] , apply: false })).status).toBe(400)
    expect((await post({ rows: [{ name: 'a', employeeId: 'b' }] })).status).toBe(400)
    const many = Array.from({ length: 2001 }, () => ({ name: 'a', employeeId: 'b' }))
    expect((await post({ rows: many, apply: false })).status).toBe(400)
  })

  const sheet = () => [
    { name: NAME.yog.toLowerCase(), employeeId: EID('yog') }, // 1 set (two logins)
    { name: NAME.cee, employeeId: EID('bee') }, // 2 taken (Bee holds it)
    { name: `${S} Nobody`, employeeId: EID('nobody') }, // 3 not_found
    { name: NAME.dee, employeeId: EID('d1') }, // 4 conflict
    { name: NAME.dee, employeeId: EID('d2') }, // 5 conflict
    { name: NAME.bee, employeeId: EID('bee') }, // 6 unchanged
    { name: '', employeeId: EID('blank') }, // 7 invalid
  ]

  it('preview reports each row and writes nothing', async () => {
    const res = await post({ rows: sheet(), apply: false })
    expect(res.status).toBe(200)
    const { rows, summary, applied } = res.body.data
    expect(rows.map((r) => r.outcome)).toEqual(['set', 'taken', 'not_found', 'conflict', 'conflict', 'unchanged', 'invalid'])
    expect(rows.map((r) => r.row)).toEqual([1, 2, 3, 4, 5, 6, 7])
    expect(rows[0].users.map((u) => u.id).sort()).toEqual([IDS.yogA, IDS.yogB].sort())
    expect(rows[0].users.find((u) => u.id === IDS.yogB)).toMatchObject({ role: 'AREA_HEAD', isActive: false, previous: null, email: `${IDS.yogB}@t.local` })
    expect(rows[1].holder).toBe(NAME.bee)
    expect(summary).toEqual({ set: 1, unchanged: 1, not_found: 1, taken: 1, conflict: 2, invalid: 1 })
    expect(applied).toBeUndefined()
    const stored = await prisma.user.findMany({ where: { id: { in: [IDS.yogA, IDS.yogB, IDS.cee, IDS.dee] } } })
    expect(stored.every((u) => u.employeeId === null)).toBe(true)
  })

  it('apply writes only the set rows, to every same-name login', async () => {
    const res = await post({ rows: sheet(), apply: true })
    expect(res.status).toBe(200)
    expect(res.body.data.applied).toBe(2)
    expect(res.body.data.summary.set).toBe(1)
    const byId = new Map((await prisma.user.findMany({ where: { id: { in: Object.values(IDS) } } })).map((u) => [u.id, u.employeeId]))
    expect(byId.get(IDS.yogA)).toBe(EID('yog'))
    expect(byId.get(IDS.yogB)).toBe(EID('yog'))
    expect(byId.get(IDS.cee)).toBeNull()
    expect(byId.get(IDS.dee)).toBeNull()
    expect(byId.get(IDS.bee)).toBe(EID('bee'))
    const log = await prisma.systemLog.findFirst({ where: { userId: IDS.admin, action: 'EmployeeIdImport' }, orderBy: { createdAt: 'desc' } })
    expect(log).toBeTruthy()
  })

  it('a second run of the same sheet is unchanged', async () => {
    const res = await post({ rows: [{ name: NAME.yog, employeeId: EID('yog') }], apply: true })
    expect(res.body.data.rows[0].outcome).toBe('unchanged')
    expect(res.body.data.applied).toBe(0)
  })
})
