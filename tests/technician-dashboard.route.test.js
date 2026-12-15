import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import request from 'supertest'
import jwt from 'jsonwebtoken'
import { createApp } from '../src/app.js'
import { env } from '../src/config/env.js'
import { prisma } from '../src/lib/prisma.js'
import { istDay } from '../src/lib/visit-plan.js'

// /api/v1/technician-dashboard (spec 2026-12-15-technician-activations-design): the sales engine, technician side.
// Credit by Synnefo "Added by" ↔ Name in Synnefo. Users @td-route.local; activations username prefix S.
const app = createApp()
const S = `tdr${Date.now()}`
const EMAIL = { endsWith: '@td-route.local' }
const as = (id) => ['Authorization', `Bearer ${jwt.sign({ sub: id }, env.jwtSecret, { audience: 'staff', expiresIn: '1h' })}`]
const MONTH = istDay(new Date()).slice(0, 7)
const NAME = { tech: `${S} RAMESH TECH`, tech2: `${S} SURAJ TECH`, head: `${S} AMAR HEAD`, se: `${S} VIJAY SALES` }
let u = {}

async function clean() {
  const ids = (await prisma.user.findMany({ where: { email: EMAIL }, select: { id: true } })).map((x) => x.id)
  await prisma.synnefoActivation.deleteMany({ where: { username: { startsWith: S } } })
  await prisma.salesTarget.deleteMany({ where: { userId: { in: ids } } })
  await prisma.synnefoNameClaim.deleteMany({ where: { userId: { in: ids } } })
  await prisma.user.updateMany({ where: { email: EMAIL }, data: { teamLeaderId: null, managerId: null } })
  await prisma.user.deleteMany({ where: { email: EMAIL } })
}
const mk = (key, role, extra = {}) => prisma.user.create({ data: { email: `${S}-${key}@td-route.local`, name: `${S} ${key}`, role, passwordHash: 'x', ...extra } })
const claim = (user, name) =>
  prisma.synnefoNameClaim.create({ data: { userId: user.id, synnefoName: name, nameKey: name.toLowerCase(), validFrom: new Date(0), setById: u.admin.id } })
let n = 0
const activation = (data) =>
  prisma.synnefoActivation.create({
    data: { username: `${S}-c${n++}`, activatedAt: new Date(), syncedAt: new Date(), planPrice: '1000.50', zone: 'Z', ...data },
  })

beforeAll(async () => {
  await clean()
  u.admin = await mk('admin', 'ADMIN')
  u.head = await mk('head', 'AREA_HEAD')
  u.tech = await mk('tech', 'TECHNICIAN', { managerId: u.head.id })
  u.tech2 = await mk('tech2', 'TECHNICIAN', { managerId: u.head.id })
  u.head2 = await mk('head2', 'AREA_HEAD')
  u.loner = await mk('loner', 'TECHNICIAN')
  u.se = await mk('se', 'SALES_EXECUTIVE')
  u.surveyor = await mk('surv', 'SURVEYOR')
  await claim(u.tech, NAME.tech)
  await claim(u.tech2, NAME.tech2)
  await claim(u.head, NAME.head)
  await claim(u.se, NAME.se)
  // Two by tech (one also sold by the SE), one by the area head. "Sales person" = a technician's name must NOT credit them.
  await activation({ addedBy: NAME.tech, salesPerson: NAME.se, salesPersonKey: NAME.se.toLowerCase() })
  await activation({ addedBy: `  ${NAME.tech.toLowerCase()} ` })
  await activation({ addedBy: NAME.head })
  await activation({ addedBy: 'someone else', salesPerson: NAME.tech2, salesPersonKey: NAME.tech2.toLowerCase() })
})
afterAll(clean)

const get = (who, path, q = {}) => request(app).get(`/api/v1/technician-dashboard${path}`).query(q).set(...as(who.id))
const put = (who, body) => request(app).put('/api/v1/technician-dashboard/targets').set(...as(who.id)).send(body)

describe('technician dashboard', () => {
  it('needs a sign-in; sales and other roles are refused', async () => {
    expect((await request(app).get('/api/v1/technician-dashboard')).status).toBe(401)
    expect((await get(u.se, '')).status).toBe(403)
    expect((await get(u.surveyor, '')).status).toBe(403)
  })

  it('a technician is credited by "Added by", spacing and case aside; never by "Sales person"', async () => {
    const res = await get(u.tech, '')
    expect(res.status).toBe(200)
    expect(res.body.data).toMatchObject({ user: { id: u.tech.id }, month: MONTH, achieved: 2, revenue: '2001.00', target: null })
    expect((await get(u.tech2, '')).body.data.achieved).toBe(0)
  })

  it('the same activation still counts for its sales person on the sales dashboard', async () => {
    const res = await request(app).get('/api/v1/sales-dashboard').set(...as(u.se.id))
    expect(res.body.data.achieved).toBe(1)
  })

  it('who sees whom: a technician only themselves; an area head their technicians; others 404', async () => {
    expect((await get(u.tech, '', { userId: u.tech2.id })).status).toBe(404)
    expect((await get(u.head, '', { userId: u.tech.id })).status).toBe(200)
    expect((await get(u.head2, '', { userId: u.tech.id })).status).toBe(404)
    expect((await get(u.admin, '', { userId: u.loner.id })).status).toBe(200)
  })

  it("team: an area head's group is themselves + their technicians; an admin sees every area head", async () => {
    const res = await get(u.head, '/team')
    expect(res.status).toBe(200)
    expect(res.body.data.groups).toHaveLength(1)
    const g = res.body.data.groups[0]
    expect(g.leaderId).toBe(u.head.id)
    expect(g.members.map((m) => m.id).sort()).toEqual([u.head.id, u.tech.id, u.tech2.id].sort())
    expect(g.totals).toMatchObject({ achieved: 3, revenue: '3001.50' })
    expect((await get(u.tech, '/team')).status).toBe(403)
    const all = await get(u.admin, '/team')
    const mine = all.body.data.groups.filter((x) => [u.head.id, u.head2.id].includes(x.leaderId) || x.members.some((m) => m.id === u.loner.id))
    expect(mine.map((x) => x.leaderId)).toContain(u.head.id)
    expect(all.body.data.groups.some((x) => x.leaderId === null && x.members.some((m) => m.id === u.loner.id))).toBe(true)
  })

  it('summary: an area head sums their team; a technician gets themselves', async () => {
    const team = await get(u.head, '/summary')
    expect(team.body.data).toMatchObject({ scope: 'team', achieved: 3, people: 3 })
    const me = await get(u.tech, '/summary')
    expect(me.body.data).toMatchObject({ scope: 'person', achieved: 2 })
  })

  it('targets: an area head sets their technicians (not themselves, not others); admin anyone; technicians never', async () => {
    expect((await put(u.tech, { userId: u.tech2.id, month: MONTH, activations: 5 })).status).toBe(403)
    expect((await put(u.head, { userId: u.head.id, month: MONTH, activations: 5 })).status).toBe(403)
    expect((await put(u.head2, { userId: u.tech.id, month: MONTH, activations: 5 })).status).toBe(404)
    // A sales user is not on this side.
    expect((await put(u.admin, { userId: u.se.id, month: MONTH, activations: 5 })).status).toBe(404)
    const ok = await put(u.head, { userId: u.tech.id, month: MONTH, activations: 6, revenue: 25000 })
    expect(ok.status).toBe(200)
    expect((await get(u.tech, '')).body.data).toMatchObject({ target: 6, revenueTarget: '25000.00' })
    expect((await put(u.admin, { userId: u.head.id, month: MONTH, activations: 10 })).status).toBe(200)
  })

  it('Name in Synnefo: admin sets it for a technician; suggestions come from "Added by"', async () => {
    const names = await get(u.admin, '/synnefo-names', { userId: u.tech2.id })
    expect(names.status).toBe(200)
    // The newest spelling is shown (here the lower-case one), so compare without case.
    const offered = names.body.data.all.map((x) => x.name.toLowerCase())
    expect(offered).toContain(NAME.tech.toLowerCase())
    expect(offered).not.toContain(NAME.se.toLowerCase())
    const patch = (who, id, body) => request(app).patch(`/api/v1/technician-dashboard/users/${id}/synnefo-name`).set(...as(who.id)).send(body)
    expect((await patch(u.head, u.loner.id, { synnefoName: 'X' })).status).toBe(403)
    expect((await patch(u.admin, u.se.id, { synnefoName: 'X' })).status).toBe(400)
    const set = await patch(u.admin, u.loner.id, { synnefoName: `${S} LONER TECH` })
    expect(set.status).toBe(200)
    expect(set.body.data.current).toBe(`${S} LONER TECH`)
  })

  // Review I1: the two sides keep separate Synnefo names — a technician can share a sales person's name.
  it("a technician named like a sales person: both keep their name and their credit", async () => {
    const twin = await mk('twin', 'TECHNICIAN', { managerId: u.head.id })
    const patch = (body) => request(app).patch(`/api/v1/technician-dashboard/users/${twin.id}/synnefo-name`).set(...as(u.admin.id)).send(body)
    // No 409 and no hand-over needed: the sales person's claim is on the other side.
    const set = await patch({ synnefoName: NAME.se })
    expect(set.status).toBe(200)
    const open = await prisma.synnefoNameClaim.findMany({ where: { nameKey: NAME.se.toLowerCase(), validTo: null } })
    expect(open.map((c) => c.userId).sort()).toEqual([u.se.id, twin.id].sort())
    await activation({ addedBy: NAME.se })
    expect((await get(twin, '')).body.data.achieved).toBe(1)
    expect((await request(app).get('/api/v1/sales-dashboard').set(...as(u.se.id))).body.data.achieved).toBe(1)
    // The picker does not say the name is taken.
    const names = await get(u.admin, '/synnefo-names', { userId: u.tech2.id })
    expect(names.body.data.all.find((x) => x.name.toLowerCase() === NAME.se.toLowerCase())?.claimedBy?.id).toBe(twin.id)
  })
})

