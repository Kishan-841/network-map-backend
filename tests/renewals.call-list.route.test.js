import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import request from 'supertest'
import jwt from 'jsonwebtoken'
import { createApp } from '../src/app.js'
import { env } from '../src/config/env.js'
import { prisma } from '../src/lib/prisma.js'
import { createRenewalsService } from '../src/modules/renewals/renewals.service.js'

// Spec 2026-12-21-deactivation-calls-report-design, Addendum: GET /renewals/calls-report/calls — which customers one
// person called. Events sit in April 2021, away from other tests' rows.
const app = createApp()
const S = `calllist-${Date.now()}`
const auth = (id, role) => ({
  Authorization: `Bearer ${jwt.sign({ sub: id, role }, env.jwtSecret, { audience: 'staff', expiresIn: '1h' })}`,
})
const IDS = {
  admin: `${S}-admin`, headA: `${S}-heada`, headB: `${S}-headb`, techA: `${S}-techa`, techA2: `${S}-techa2`,
  techB: `${S}-techb`, ro: `${S}-ro`, sales: `${S}-sales`,
}
const H = {
  admin: auth(IDS.admin, 'ADMIN'), headA: auth(IDS.headA, 'AREA_HEAD'), headB: auth(IDS.headB, 'AREA_HEAD'),
  techA: auth(IDS.techA, 'TECHNICIAN'), techA2: auth(IDS.techA2, 'TECHNICIAN'), techB: auth(IDS.techB, 'TECHNICIAN'),
  ro: auth(IDS.ro, 'READ_ONLY'), sales: auth(IDS.sales, 'SALES_EXECUTIVE'),
}
const ist = (s) => new Date(`${s}+05:30`)
let lead1, lead2

beforeAll(async () => {
  const user = (id, role, over = {}) =>
    prisma.user.create({ data: { id, name: `Name ${id}`, email: `${id}@t.local`, passwordHash: 'x', role, ...over } })
  await user(IDS.admin, 'ADMIN')
  await user(IDS.headA, 'AREA_HEAD')
  await user(IDS.headB, 'AREA_HEAD')
  await user(IDS.techA, 'TECHNICIAN', { managerId: IDS.headA })
  await user(IDS.techA2, 'TECHNICIAN', { managerId: IDS.headA })
  await user(IDS.techB, 'TECHNICIAN', { managerId: IDS.headB })
  await user(IDS.ro, 'READ_ONLY')
  await user(IDS.sales, 'SALES_EXECUTIVE')
  const mk = (n) => prisma.renewalLead.create({
    data: {
      username: `${S}-u${n}`, name: `${S} cust ${n}`, mobile: '9822000000', zoneName: `Zone ${n}`,
      planExpiresAt: new Date(`2021-03-0${n}T00:00:00Z`), synnefoStatus: 'Deactive', lastSyncedAt: new Date(),
    },
  })
  lead1 = await mk(1)
  lead2 = await mk(2)
  const ev = (leadId, userId, kind, at, callStatus = null, extra = {}) => ({ leadId, userId, kind, at, callStatus, ...extra })
  await prisma.renewalLeadEvent.createMany({
    data: [
      ev(lead1.id, IDS.techA, 'CLAIMED', ist('2021-04-10T09:59:00')),
      ev(lead1.id, IDS.techA, 'STATUS', ist('2021-04-10T10:00:00'), 'NOT_REACHABLE', { note: 'no answer' }),
      ev(lead1.id, IDS.techA, 'STATUS', ist('2021-04-10T23:59:00'), 'CALL_LATER', { callbackAt: ist('2021-04-12T10:00:00') }),
      ev(lead2.id, IDS.techA, 'STATUS', ist('2021-04-11T00:01:00'), 'READY_TO_RENEW'),
      ev(lead2.id, IDS.headA, 'RELEASED', ist('2021-04-11T12:00:00')),
      ev(lead2.id, IDS.techA, 'STATUS', ist('2021-04-13T00:00:00'), 'NOT_RENEWING'), // just past `to`
      ev(lead2.id, IDS.techA, 'STATUS', ist('2021-04-09T23:59:59'), 'NOT_RENEWING'), // just before `from`
      ev(lead2.id, IDS.techB, 'STATUS', ist('2021-04-10T15:00:00'), 'NOT_REACHABLE'),
    ],
  })
})

afterAll(async () => {
  await prisma.renewalLead.deleteMany({ where: { username: { startsWith: S } } })
  await prisma.systemLog.deleteMany({ where: { userId: { in: Object.values(IDS) } } })
  await prisma.user.deleteMany({ where: { id: { in: Object.values(IDS) } } })
})

const RANGE = 'from=2021-04-10&to=2021-04-12'
const calls = (who, query) => request(app).get(`/api/v1/renewals/calls-report/calls?${query}`).set(H[who])

describe('GET /renewals/calls-report/calls', () => {
  it('admin: a person’s STATUS events, newest first, exact shape, IST days at midnight, no phone', async () => {
    const res = await calls('admin', `${RANGE}&userId=${IDS.techA}`)
    expect(res.status).toBe(200)
    const d = res.body.data
    const lead = (l, n) => ({ id: l.id, name: `${S} cust ${n}`, username: `${S}-u${n}`, zoneName: `Zone ${n}`, expiryDate: `2021-03-0${n}T00:00:00.000Z` })
    expect(d).toEqual({
      user: { id: IDS.techA, name: `Name ${IDS.techA}`, role: 'TECHNICIAN' },
      from: '2021-04-10',
      to: '2021-04-12',
      total: 3,
      truncated: false,
      calls: [
        { id: expect.any(String), at: ist('2021-04-11T00:01:00').toISOString(), day: '2021-04-11', callStatus: 'READY_TO_RENEW', note: null, callbackAt: null, lead: lead(lead2, 2) },
        { id: expect.any(String), at: ist('2021-04-10T23:59:00').toISOString(), day: '2021-04-10', callStatus: 'CALL_LATER', note: null, callbackAt: ist('2021-04-12T10:00:00').toISOString(), lead: lead(lead1, 1) },
        { id: expect.any(String), at: ist('2021-04-10T10:00:00').toISOString(), day: '2021-04-10', callStatus: 'NOT_REACHABLE', note: 'no answer', callbackAt: null, lead: lead(lead1, 1) },
      ],
    })
    expect(JSON.stringify(d)).not.toMatch(/9822000000/)
    const b = await calls('admin', `${RANGE}&userId=${IDS.techB}`)
    expect(b.status).toBe(200)
    expect(b.body.data.calls.map((c) => c.callStatus)).toEqual(['NOT_REACHABLE'])
  })

  it('area head: own technician and self; another area head’s technician → 404', async () => {
    const a = await calls('headA', `${RANGE}&userId=${IDS.techA}`)
    expect(a.status).toBe(200)
    expect(a.body.data.total).toBe(3)
    const self = await calls('headA', `${RANGE}&userId=${IDS.headA}`)
    expect(self.status).toBe(200)
    expect(self.body.data).toMatchObject({ total: 0, truncated: false, calls: [] }) // RELEASED is not a call
    expect((await calls('headA', `${RANGE}&userId=${IDS.techB}`)).status).toBe(404)
    expect((await calls('headA', `${RANGE}&userId=${IDS.headB}`)).status).toBe(404)
  })

  it('security review: a customer outside the viewer’s zones keeps the call but hides who and the note', async () => {
    // headA holds no zones, so none of these leads (no zone) is theirs; the admin sees everything.
    const a = await calls('headA', `${RANGE}&userId=${IDS.techA}`)
    expect(a.body.data.calls).toHaveLength(3)
    for (const c of a.body.data.calls) {
      expect(c.lead).toEqual({ id: null, name: null, username: null, zoneName: null, expiryDate: null, hidden: true })
      expect(c.note).toBeNull()
      expect(c.callStatus).toBeTruthy()
    }
    const admin = await calls('admin', `${RANGE}&userId=${IDS.techA}`)
    expect(admin.body.data.calls.every((c) => c.lead.id && c.lead.hidden === undefined)).toBe(true)
  })

  it('technician: own only; someone else → 404; unknown → 404', async () => {
    expect((await calls('techA', `${RANGE}&userId=${IDS.techA}`)).status).toBe(200)
    expect((await calls('techA2', `${RANGE}&userId=${IDS.techA}`)).status).toBe(404)
    expect((await calls('techB', `${RANGE}&userId=${IDS.techA}`)).status).toBe(404)
    expect((await calls('admin', `${RANGE}&userId=${S}-nobody`)).status).toBe(404)
  })

  it('400: userId missing, from after to, over 92 days, bad dates', async () => {
    expect((await calls('admin', RANGE)).status).toBe(400)
    const u = `&userId=${IDS.techA}`
    expect((await calls('admin', `from=2021-04-12&to=2021-04-10${u}`)).status).toBe(400)
    expect((await calls('admin', `from=2021-01-01&to=2021-04-03${u}`)).status).toBe(400)
    expect((await calls('admin', `from=2021-01-11&to=2021-04-12${u}`)).status).toBe(200) // 92 days
    expect((await calls('admin', `from=2021-02-30&to=2021-04-12${u}`)).status).toBe(400)
  })

  it('defaults to today..today', async () => {
    const res = await calls('techA', `userId=${IDS.techA}`)
    expect(res.status).toBe(200)
    const today = new Date(Date.now() + 330 * 60_000).toISOString().slice(0, 10)
    expect(res.body.data).toMatchObject({ from: today, to: today, total: 0, calls: [] })
  })

  it('403 for READ_ONLY and other roles', async () => {
    expect((await calls('ro', `${RANGE}&userId=${IDS.techA}`)).status).toBe(403)
    expect((await calls('sales', `${RANGE}&userId=${IDS.techA}`)).status).toBe(403)
  })

  it('caps the list (500 in production) and says so', async () => {
    const service = createRenewalsService({ callListMax: 2 })
    const d = await service.callList({ id: IDS.admin, role: 'ADMIN' }, { from: '2021-04-10', to: '2021-04-12', userId: IDS.techA })
    expect(d.total).toBe(3)
    expect(d.truncated).toBe(true)
    expect(d.calls.map((c) => c.callStatus)).toEqual(['READY_TO_RENEW', 'CALL_LATER'])
    const full = await createRenewalsService({ callListMax: 3 }).callList({ id: IDS.admin, role: 'ADMIN' }, { from: '2021-04-10', to: '2021-04-12', userId: IDS.techA })
    expect(full.truncated).toBe(false)
  })
})
