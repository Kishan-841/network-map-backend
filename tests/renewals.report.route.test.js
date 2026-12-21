import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import request from 'supertest'
import jwt from 'jsonwebtoken'
import { createApp } from '../src/app.js'
import { env } from '../src/config/env.js'
import { prisma } from '../src/lib/prisma.js'

// Spec 2026-12-21-deactivation-calls-report-design: GET /renewals/calls-report — calls per person and IST day.
// Events sit in March 2021, far from any other test's rows, so the admin's "everyone" view is predictable.
const app = createApp()
const S = `callrep-${Date.now()}`
const auth = (id, role) => ({
  Authorization: `Bearer ${jwt.sign({ sub: id, role }, env.jwtSecret, { audience: 'staff', expiresIn: '1h' })}`,
})
const IDS = {
  admin: `${S}-admin`, headA: `${S}-heada`, headB: `${S}-headb`, techA: `${S}-techa`, techA2: `${S}-techa2`,
  techB: `${S}-techb`, gone: `${S}-gone`, ro: `${S}-ro`, sales: `${S}-sales`,
}
const H = {
  admin: auth(IDS.admin, 'ADMIN'), headA: auth(IDS.headA, 'AREA_HEAD'), headB: auth(IDS.headB, 'AREA_HEAD'),
  techA: auth(IDS.techA, 'TECHNICIAN'), techB: auth(IDS.techB, 'TECHNICIAN'), ro: auth(IDS.ro, 'READ_ONLY'),
  sales: auth(IDS.sales, 'SALES_EXECUTIVE'),
}
// An IST wall-clock time → the instant.
const ist = (s) => new Date(`${s}+05:30`)
const ZERO = { READY_TO_RENEW: 0, CALL_LATER: 0, NOT_REACHABLE: 0, NOT_RENEWING: 0 }
const outcomes = (o) => ({ ...ZERO, ...o })

let leadId

beforeAll(async () => {
  const user = (id, role, over = {}) =>
    prisma.user.create({ data: { id, name: `Name ${id}`, email: `${id}@t.local`, passwordHash: 'x', role, ...over } })
  await user(IDS.admin, 'ADMIN')
  await user(IDS.headA, 'AREA_HEAD')
  await user(IDS.headB, 'AREA_HEAD')
  await user(IDS.techA, 'TECHNICIAN', { managerId: IDS.headA })
  await user(IDS.techA2, 'TECHNICIAN', { managerId: IDS.headA }) // no calls
  await user(IDS.techB, 'TECHNICIAN', { managerId: IDS.headB })
  await user(IDS.gone, 'TECHNICIAN', { managerId: IDS.headA })
  await user(IDS.ro, 'READ_ONLY')
  await user(IDS.sales, 'SALES_EXECUTIVE')
  const lead = await prisma.renewalLead.create({
    data: {
      username: `${S}-lead`, name: `${S} lead`, mobile: '9822000000', zoneName: 'Z', planExpiresAt: new Date('2021-03-01'),
      synnefoStatus: 'Deactive', lastSyncedAt: new Date(),
    },
  })
  leadId = lead.id
  const ev = (userId, kind, at, callStatus = null) => ({ leadId, userId, kind, at, callStatus })
  await prisma.renewalLeadEvent.createMany({
    data: [
      ev(IDS.techA, 'CLAIMED', ist('2021-03-10T09:59:00')),
      ev(IDS.techA, 'STATUS', ist('2021-03-10T10:00:00'), 'READY_TO_RENEW'),
      ev(IDS.techA, 'STATUS', ist('2021-03-10T23:59:00'), 'CALL_LATER'), // still the 10th in IST (18:29 UTC)
      ev(IDS.techA, 'STATUS', ist('2021-03-11T00:01:00'), 'NOT_REACHABLE'), // the 11th in IST (18:31 UTC on the 10th)
      ev(IDS.headA, 'RELEASED', ist('2021-03-11T12:00:00')),
      ev(IDS.headA, 'STATUS', ist('2021-03-12T11:00:00'), 'NOT_RENEWING'),
      ev(IDS.techB, 'STATUS', ist('2021-03-10T15:00:00'), 'NOT_REACHABLE'),
      ev(IDS.techB, 'STATUS', ist('2021-03-13T00:00:00'), 'NOT_REACHABLE'), // just past `to`
      ev(IDS.techB, 'STATUS', ist('2021-03-09T23:59:59'), 'NOT_REACHABLE'), // just before `from`
      ev(IDS.gone, 'STATUS', ist('2021-03-10T12:00:00'), 'READY_TO_RENEW'),
    ],
  })
  await prisma.user.delete({ where: { id: IDS.gone } }) // event's userId → null
})

afterAll(async () => {
  await prisma.renewalLead.deleteMany({ where: { username: { startsWith: S } } })
  await prisma.systemLog.deleteMany({ where: { userId: { in: Object.values(IDS) } } })
  await prisma.user.deleteMany({ where: { id: { in: Object.values(IDS) } } })
})

const report = (who, query) => request(app).get(`/api/v1/renewals/calls-report?${query}`).set(H[who])
const RANGE = 'from=2021-03-10&to=2021-03-12'
const person = (data, id) => data.people.find((p) => p.user.id === id)

describe('GET /renewals/calls-report', () => {
  it('admin: everyone with calls, exact shape, only STATUS events, IST days', async () => {
    const res = await report('admin', RANGE)
    expect(res.status).toBe(200)
    const d = res.body.data
    expect(d).toEqual({
      from: '2021-03-10',
      to: '2021-03-12',
      total: 5,
      byOutcome: outcomes({ READY_TO_RENEW: 1, CALL_LATER: 1, NOT_REACHABLE: 2, NOT_RENEWING: 1 }),
      days: [
        { day: '2021-03-10', total: 3 },
        { day: '2021-03-11', total: 1 },
        { day: '2021-03-12', total: 1 },
      ],
      people: [
        {
          user: { id: IDS.techA, name: `Name ${IDS.techA}`, role: 'TECHNICIAN' },
          total: 3,
          byOutcome: outcomes({ READY_TO_RENEW: 1, CALL_LATER: 1, NOT_REACHABLE: 1 }),
          days: [
            { day: '2021-03-11', total: 1, byOutcome: outcomes({ NOT_REACHABLE: 1 }) },
            { day: '2021-03-10', total: 2, byOutcome: outcomes({ READY_TO_RENEW: 1, CALL_LATER: 1 }) },
          ],
        },
        {
          user: { id: IDS.headA, name: `Name ${IDS.headA}`, role: 'AREA_HEAD' },
          total: 1,
          byOutcome: outcomes({ NOT_RENEWING: 1 }),
          days: [{ day: '2021-03-12', total: 1, byOutcome: outcomes({ NOT_RENEWING: 1 }) }],
        },
        {
          user: { id: IDS.techB, name: `Name ${IDS.techB}`, role: 'TECHNICIAN' },
          total: 1,
          byOutcome: outcomes({ NOT_REACHABLE: 1 }),
          days: [{ day: '2021-03-10', total: 1, byOutcome: outcomes({ NOT_REACHABLE: 1 }) }],
        },
      ],
    })
  })

  it('IST day boundary: 23:59 on the 10th counts on the 10th, 00:01 on the 11th on the 11th', async () => {
    const ten = await report('techA', 'from=2021-03-10&to=2021-03-10')
    expect(ten.body.data.total).toBe(2)
    expect(ten.body.data.byOutcome).toEqual(outcomes({ READY_TO_RENEW: 1, CALL_LATER: 1 }))
    const eleven = await report('techA', 'from=2021-03-11&to=2021-03-11')
    expect(eleven.body.data.total).toBe(1)
    expect(eleven.body.data.byOutcome).toEqual(outcomes({ NOT_REACHABLE: 1 }))
  })

  it('days covers every day of the range, zeros included', async () => {
    const res = await report('techA', 'from=2021-03-08&to=2021-03-14')
    expect(res.body.data.days).toEqual([
      { day: '2021-03-08', total: 0 },
      { day: '2021-03-09', total: 0 },
      { day: '2021-03-10', total: 2 },
      { day: '2021-03-11', total: 1 },
      { day: '2021-03-12', total: 0 },
      { day: '2021-03-13', total: 0 },
      { day: '2021-03-14', total: 0 },
    ])
  })

  it('area head: self + own technicians (zero-call ones too), not another area head’s', async () => {
    const res = await report('headA', RANGE)
    expect(res.status).toBe(200)
    const d = res.body.data
    expect(d.people.map((p) => [p.user.id, p.total])).toEqual([[IDS.techA, 3], [IDS.headA, 1], [IDS.techA2, 0]])
    expect(person(d, IDS.techA2)).toEqual({
      user: { id: IDS.techA2, name: `Name ${IDS.techA2}`, role: 'TECHNICIAN' }, total: 0, byOutcome: ZERO, days: [],
    })
    expect(d.total).toBe(4)
    expect(d.days).toEqual([{ day: '2021-03-10', total: 2 }, { day: '2021-03-11', total: 1 }, { day: '2021-03-12', total: 1 }])
  })

  it('area head: userId narrows to one of their people; a foreign technician → 404', async () => {
    const one = await report('headA', `${RANGE}&userId=${IDS.techA}`)
    expect(one.status).toBe(200)
    expect(one.body.data.people.map((p) => p.user.id)).toEqual([IDS.techA])
    expect(one.body.data.total).toBe(3)
    const zero = await report('headA', `${RANGE}&userId=${IDS.techA2}`)
    expect(zero.status).toBe(200)
    expect(zero.body.data.people.map((p) => [p.user.id, p.total])).toEqual([[IDS.techA2, 0]])
    expect((await report('headA', `${RANGE}&userId=${IDS.techB}`)).status).toBe(404)
    expect((await report('headA', `${RANGE}&userId=${IDS.headB}`)).status).toBe(404)
  })

  it('technician: only themselves; someone else’s userId → 404', async () => {
    const res = await report('techA', RANGE)
    expect(res.status).toBe(200)
    expect(res.body.data.people.map((p) => p.user.id)).toEqual([IDS.techA])
    expect(res.body.data.total).toBe(3)
    expect((await report('techA', `${RANGE}&userId=${IDS.techA}`)).status).toBe(200)
    expect((await report('techA', `${RANGE}&userId=${IDS.techA2}`)).status).toBe(404)
    expect((await report('techB', `${RANGE}&userId=${IDS.techA}`)).status).toBe(404)
  })

  it('admin: userId of anyone works, an unknown one → 404', async () => {
    const res = await report('admin', `${RANGE}&userId=${IDS.techB}`)
    expect(res.body.data.people.map((p) => p.user.id)).toEqual([IDS.techB])
    expect(res.body.data.total).toBe(1)
    expect((await report('admin', `${RANGE}&userId=${S}-nobody`)).status).toBe(404)
  })

  it('defaults to today..today', async () => {
    const res = await report('techA', '')
    expect(res.status).toBe(200)
    const today = new Date(Date.now() + 330 * 60_000).toISOString().slice(0, 10)
    expect(res.body.data).toMatchObject({ from: today, to: today, total: 0 })
    expect(res.body.data.days).toEqual([{ day: today, total: 0 }])
  })

  it('400: from after to, range over 92 days, bad dates', async () => {
    expect((await report('admin', 'from=2021-03-12&to=2021-03-10')).status).toBe(400)
    expect((await report('admin', 'from=2021-01-01&to=2021-04-03')).status).toBe(400) // 93 days
    expect((await report('admin', 'from=2021-01-01&to=2021-04-02')).status).toBe(200) // 92 days
    expect((await report('admin', 'from=2021-02-30&to=2021-03-01')).status).toBe(400)
    expect((await report('admin', 'from=10-03-2021&to=2021-03-12')).status).toBe(400)
  })

  it('403 for READ_ONLY and other roles', async () => {
    const ro = await report('ro', RANGE)
    expect(ro.status).toBe(403)
    expect(ro.body.error.message).toMatch(/view-only/)
    expect((await report('sales', RANGE)).status).toBe(403)
  })
})

describe('dayCount (security review: size the range before building it)', () => {
  it('counts days inclusively with arithmetic only', async () => {
    const { dayCount } = await import('../src/modules/renewals/renewals.service.js')
    expect(dayCount('2021-03-10', '2021-03-10')).toBe(1)
    expect(dayCount('2021-01-01', '2021-04-02')).toBe(92)
    expect(dayCount('0001-01-01', '9999-12-31')).toBeGreaterThan(3_000_000)
    expect(dayCount('2021-03-12', '2021-03-10')).toBe(-1)
  })
})
