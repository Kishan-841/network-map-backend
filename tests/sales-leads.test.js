import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import request from 'supertest'
import jwt from 'jsonwebtoken'
import { createApp } from '../src/app.js'
import { env } from '../src/config/env.js'
import { prisma } from '../src/lib/prisma.js'
import { istDay } from '../src/lib/visit-plan.js'

// Cold-call leads (spec 2026-12-11-sales-daily-activities §Backend 3–4). Users @sl-test.local, enquiries TSTSL…; the
// Synnefo names here ("Leadsvc …") appear in no other test file.
const app = createApp()
const EMAIL = { endsWith: '@sl-test.local' }
const ENQ = { externalNo: { startsWith: 'TSTSL' } }
const as = (id) => ['Authorization', `Bearer ${jwt.sign({ sub: id }, env.jwtSecret, { audience: 'staff', expiresIn: '1h' })}`]
const get = (who, path = '', q = {}) => request(app).get(`/api/v1/sales-leads${path}`).query(q).set(...as(who.id))
const TODAY = istDay(new Date())
const DAY_MS = 86_400_000
let u = {}
let n = 0

async function clean() {
  await prisma.synnefoEnquiry.deleteMany({ where: ENQ })
  const ids = (await prisma.user.findMany({ where: { email: EMAIL }, select: { id: true } })).map((x) => x.id)
  await prisma.synnefoNameClaim.deleteMany({ where: { userId: { in: ids } } })
  await prisma.user.updateMany({ where: { email: EMAIL }, data: { teamLeaderId: null, managerId: null } })
  await prisma.user.deleteMany({ where: { email: EMAIL } })
}
const mk = (key, role, extra = {}) => prisma.user.create({ data: { email: `${key}@sl-test.local`, name: `Leadsvc ${key}`, role, passwordHash: 'x', ...extra } })
const claim = (user, name, validFrom = new Date(0), validTo = null) =>
  prisma.synnefoNameClaim.create({ data: { userId: user.id, synnefoName: name, nameKey: name.trim().replace(/\s+/g, ' ').toLowerCase(), validFrom, validTo, setById: user.id } })
const enquiry = (salesExecutive, extra = {}) =>
  prisma.synnefoEnquiry.create({
    data: { externalNo: `TSTSL${++n}`, stageCode: 14, stageText: 'Feasibility - Sales Follow Up', customerName: `Leadsvc cust ${n}`, mobile: '9800000000',
      leadSource: 'Sales Team', createdOnAt: new Date(), salesExecutive, seenAt: new Date(), ...extra },
  })
const nos = (res) => res.body.data.rows.map((r) => r.customerName).sort()

beforeAll(async () => {
  await clean()
  u.admin = await mk('admin', 'ADMIN')
  u.sm = await mk('sm', 'SALES_MANAGER')
  u.tl = await mk('tl', 'TEAM_LEADER', { managerId: u.sm.id })
  u.se = await mk('se', 'SALES_EXECUTIVE', { managerId: u.sm.id, teamLeaderId: u.tl.id })
  u.tl2 = await mk('tl2', 'TEAM_LEADER')
  u.se2 = await mk('se2', 'SALES_EXECUTIVE', { teamLeaderId: u.tl2.id })
  u.old = await mk('old', 'SALES_EXECUTIVE', { teamLeaderId: u.tl2.id })
  u.surveyor = await mk('surv', 'SURVEYOR')
  await claim(u.se, 'Leadsvc Bhosale')
  await claim(u.se2, 'Leadsvc Kadam')
  // A name handed over: the old holder's claim is closed, the TL's is open.
  await claim(u.old, 'Leadsvc Handed', new Date(0), new Date(Date.now() - DAY_MS))
  await claim(u.tl, 'Leadsvc Handed', new Date(Date.now() - DAY_MS))
  await enquiry('LEADSVC  bhosale') // 1 se (spelling differs)
  await enquiry('Leadsvc Bhosale', { leadSource: 'Miss Call' }) // 2 not cold-call
  await enquiry('Leadsvc Bhosale', { closedAt: new Date() }) // 3 closed
  await enquiry('Leadsvc Kadam') // 4 se2 (other team)
  await enquiry('Leadsvc Handed') // 5 tl (open claim)
  await enquiry('Leadsvc Nobody') // 6 unclaimed
  await enquiry('Leadsvc Bhosale', { createdOnAt: null }) // 7 se, no created date
  await enquiry('Leadsvc Bhosale', { createdOnAt: new Date(Date.now() - 3 * DAY_MS) }) // 8 se, 3 days ago
})
afterAll(clean)

describe('cold-call leads', () => {
  it("an executive sees only their own open Sales Team leads", async () => {
    const res = await get(u.se)
    expect(res.status).toBe(200)
    expect(nos(res)).toEqual(['Leadsvc cust 1', 'Leadsvc cust 7', 'Leadsvc cust 8'])
    expect(res.body.data.people).toEqual([])
    expect(res.body.data.rows.find((r) => r.customerName === 'Leadsvc cust 1')).toMatchObject({ ownerId: u.se.id, ownerName: 'Leadsvc se', salesExecutive: 'LEADSVC  bhosale' })
  })
  it('a team leader sees self + their executives, and can pick them', async () => {
    const res = await get(u.tl)
    expect(nos(res)).toEqual(['Leadsvc cust 1', 'Leadsvc cust 5', 'Leadsvc cust 7', 'Leadsvc cust 8'])
    expect(res.body.data.people.map((p) => p.name).sort()).toEqual(['Leadsvc se', 'Leadsvc tl'])
    expect(nos(await get(u.tl, '', { userId: u.se.id }))).toEqual(['Leadsvc cust 1', 'Leadsvc cust 7', 'Leadsvc cust 8'])
    // The picker's counts stay team-wide after picking someone (review, 11 Dec 2026).
    const picked = await get(u.tl, '', { userId: u.se.id })
    expect(Object.fromEntries(picked.body.data.people.map((p) => [p.name, p.open]))).toEqual({ 'Leadsvc se': 3, 'Leadsvc tl': 1 })
  })
  it("another team's executive is a 404", async () => {
    expect((await get(u.tl, '', { userId: u.se2.id })).status).toBe(404)
  })
  it('a handed-over name credits the open claim only', async () => {
    expect(nos(await get(u.old))).toEqual([])
  })
  it('admin sees unclaimed leads too; nobody else does', async () => {
    const all = nos(await get(u.admin))
    expect(all).toEqual(expect.arrayContaining(['Leadsvc cust 1', 'Leadsvc cust 4', 'Leadsvc cust 5', 'Leadsvc cust 6']))
    expect(nos(await get(u.sm))).not.toContain('Leadsvc cust 6')
  })
  it('a day filters on the IST created date; the strip counts 14 days', async () => {
    const res = await get(u.se, '', { day: TODAY })
    expect(nos(res)).toEqual(['Leadsvc cust 1'])
    const days = res.body.data.days
    expect(days).toHaveLength(14)
    expect(days.at(-1)).toEqual({ day: TODAY, count: 1 })
    expect(days.find((d) => d.day === istDay(new Date(Date.now() - 3 * DAY_MS))).count).toBe(1)
    expect(days.reduce((s, d) => s + d.count, 0)).toBe(2)
  })
  it('stages for the chips', async () => {
    expect((await get(u.se)).body.data.stages).toEqual([{ code: 14, text: 'Feasibility - Sales Follow Up', count: 3 }])
  })
  it('summary: open and new that day', async () => {
    expect((await get(u.se, '/summary', { day: TODAY })).body.data).toEqual({ open: 3, newOnDay: 1 })
  })
  it('a bad day is a 400; other roles 403', async () => {
    expect((await get(u.se, '', { day: '11-12-2026' })).status).toBe(400)
    expect((await get(u.se, '', { day: '2026-13-45' })).status).toBe(400)
    expect((await get(u.se, '/summary', { day: '2026-02-30' })).status).toBe(400)
    expect((await get(u.surveyor)).status).toBe(403)
  })
})
