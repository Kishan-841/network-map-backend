import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import request from 'supertest'
import jwt from 'jsonwebtoken'
import { createApp } from '../src/app.js'
import { env } from '../src/config/env.js'
import { prisma } from '../src/lib/prisma.js'
import { istDay } from '../src/lib/visit-plan.js'

// /api/v1/sales-dashboard (spec 2026-12-09-sales-activation-dashboard §6.4). Users @sa-route.local.
const app = createApp()
const S = `sar${Date.now()}`
const EMAIL = { endsWith: '@sa-route.local' }
const as = (id) => ['Authorization', `Bearer ${jwt.sign({ sub: id }, env.jwtSecret, { audience: 'staff', expiresIn: '1h' })}`]
const MONTH = istDay(new Date()).slice(0, 7)
let u = {}

async function clean() {
  const ids = (await prisma.user.findMany({ where: { email: EMAIL }, select: { id: true } })).map((x) => x.id)
  await prisma.salesTarget.deleteMany({ where: { userId: { in: ids } } })
  await prisma.synnefoNameClaim.deleteMany({ where: { userId: { in: ids } } })
  await prisma.user.updateMany({ where: { email: EMAIL }, data: { teamLeaderId: null, managerId: null } })
  await prisma.user.deleteMany({ where: { email: EMAIL } })
}
const mk = (key, role, extra = {}) => prisma.user.create({ data: { email: `${S}-${key}@sa-route.local`, name: `${S} ${key}`, role, passwordHash: 'x', ...extra } })

beforeAll(async () => {
  await clean()
  u.admin = await mk('admin', 'ADMIN')
  u.sm = await mk('sm', 'SALES_MANAGER')
  u.tl = await mk('tl', 'TEAM_LEADER', { managerId: u.sm.id })
  u.se = await mk('se', 'SALES_EXECUTIVE', { managerId: u.sm.id, teamLeaderId: u.tl.id })
  u.se2 = await mk('se2', 'SALES_EXECUTIVE', { managerId: u.sm.id, teamLeaderId: u.tl.id })
  u.tl2 = await mk('tl2', 'TEAM_LEADER')
  u.surveyor = await mk('surv', 'SURVEYOR')
})
afterAll(clean)

const get = (who, path, q = {}) => request(app).get(`/api/v1/sales-dashboard${path}`).query(q).set(...as(who.id))

describe('sales dashboard routes', () => {
  it('needs a sign-in', async () => {
    expect((await request(app).get('/api/v1/sales-dashboard')).status).toBe(401)
  })
  it('is refused to non-sales roles', async () => {
    expect((await get(u.surveyor, '')).status).toBe(403)
  })
  it('an executive sees their own month', async () => {
    const res = await get(u.se, '')
    expect(res.status).toBe(200)
    expect(res.body.data).toMatchObject({ user: { id: u.se.id }, month: MONTH, achieved: 0, target: null })
  })
  it("someone else's dashboard out of scope → 404", async () => {
    expect((await get(u.se, '', { userId: u.se2.id })).status).toBe(404)
    expect((await get(u.tl2, '', { userId: u.se.id })).status).toBe(404)
    expect((await get(u.sm, '', { userId: u.se.id })).status).toBe(200)
  })
  it('team view: TL yes, executive no', async () => {
    const res = await get(u.tl, '/team')
    expect(res.status).toBe(200)
    expect(res.body.data.groups[0].members[0].id).toBe(u.tl.id)
    expect((await get(u.se, '/team')).status).toBe(403)
  })
  it('targets: admin only, then shown on the dashboard', async () => {
    const put = (who, body) => request(app).put('/api/v1/sales-dashboard/targets').set(...as(who.id)).send(body)
    expect((await put(u.se, { userId: u.se.id, month: MONTH, activations: 9 })).status).toBe(403)
    expect((await put(u.admin, { userId: u.se.id, month: MONTH, activations: -1 })).status).toBe(400)
    const ok = await put(u.admin, { userId: u.se.id, month: MONTH, activations: 9 })
    expect(ok.status).toBe(200)
    expect((await get(u.se, '')).body.data.target).toBe(9)
  })
  it('Synnefo name: admin only; 409 when someone else holds it unless handed over', async () => {
    const patch = (who, id, body) => request(app).patch(`/api/v1/sales-dashboard/users/${id}/synnefo-name`).set(...as(who.id)).send(body)
    expect((await patch(u.tl, u.se.id, { synnefoName: `${S} name` })).status).toBe(403)
    expect((await patch(u.admin, u.se.id, { synnefoName: `${S} name` })).status).toBe(200)
    expect((await patch(u.admin, u.se2.id, { synnefoName: `${S} NAME` })).status).toBe(409)
    expect((await patch(u.admin, u.se2.id, { synnefoName: `${S} NAME`, handOver: true })).status).toBe(200)
    const names = await get(u.admin, '/synnefo-names', { userId: u.se2.id })
    expect(names.body.data.current).toBe(`${S} NAME`)
  })
  it('unassigned and names are admin only', async () => {
    expect((await get(u.tl, '/unassigned')).status).toBe(403)
    expect((await get(u.admin, '/unassigned')).status).toBe(200)
    expect((await get(u.tl, '/synnefo-names', { userId: u.se.id })).status).toBe(403)
  })
  it('a malformed month → 400', async () => {
    expect((await get(u.se, '', { month: '2026-13' })).status).toBe(400)
    expect((await get(u.se, '', { month: 'nope' })).status).toBe(400)
  })
  it('backfill is admin only', async () => {
    expect((await request(app).post('/api/v1/sales-dashboard/backfill').set(...as(u.tl.id))).status).toBe(403)
  })
})
