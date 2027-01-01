import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest'
import request from 'supertest'
import jwt from 'jsonwebtoken'
import { createApp } from '../src/app.js'
import { env } from '../src/config/env.js'
import { prisma } from '../src/lib/prisma.js'
import { setRenewalSyncForTests } from '../src/modules/renewals/renewal-sync.runtime.js'

// Spec 2026-12-19-renewal-calls-design: lists, scope, one caller per customer, status rules, release rules.
const app = createApp()
const S = `renew-${Date.now()}`
const auth = (id, role) => ({
  Authorization: `Bearer ${jwt.sign({ sub: id, role }, env.jwtSecret, { audience: 'staff', expiresIn: '1h' })}`,
})
const IDS = {
  admin: `${S}-admin`, techA: `${S}-techa`, techA2: `${S}-techa2`, headA: `${S}-heada`, headB: `${S}-headb`,
  techB: `${S}-techb`, ro: `${S}-ro`, sales: `${S}-sales`,
}
const H = {
  admin: auth(IDS.admin, 'ADMIN'), techA: auth(IDS.techA, 'TECHNICIAN'), techA2: auth(IDS.techA2, 'TECHNICIAN'),
  headA: auth(IDS.headA, 'AREA_HEAD'), headB: auth(IDS.headB, 'AREA_HEAD'), techB: auth(IDS.techB, 'TECHNICIAN'),
  ro: auth(IDS.ro, 'READ_ONLY'), sales: auth(IDS.sales, 'SALES_EXECUTIVE'),
}
const DAY = 86_400_000
const now = Date.now()

let zA, zB
const L = {}

const lead = (key, over = {}) =>
  prisma.renewalLead.create({
    data: {
      username: `${S}-${key}`, name: `${S} ${key}`, mobile: '9822000000', address: 'Flat 1', zoneName: zA.name, zoneId: zA.id,
      buildingText: 'Sai Heights', planName: 'X_100MBPS_6M', planExpiresAt: new Date(now - 10 * DAY), synnefoStatus: 'Deactive', category: 'Service Issue',
      lastSyncedAt: new Date(), ...over,
    },
  })

async function freshLeads() {
  await prisma.renewalLead.deleteMany({ where: { username: { startsWith: S } } })
  L.free = await lead('free')
  L.free2 = await lead('free2', { planExpiresAt: new Date(now - 40 * DAY) })
  L.race = await lead('race')
  L.zoneB = await lead('zoneb', { zoneId: zB.id, zoneName: zB.name })
  L.noZone = await lead('nozone', { zoneId: null, zoneName: 'FREE ZONE' })
  L.old = await lead('old', { planExpiresAt: new Date(now - 200 * DAY) })
  L.renewed = await lead('renewed', { renewedAt: new Date(now - DAY), synnefoStatus: 'Active' })
  L.laterFuture = await lead('laterfuture', { ownerId: IDS.techA, claimedAt: new Date(), callStatus: 'CALL_LATER', callbackAt: new Date(now + DAY) })
  L.laterDue = await lead('laterdue', { ownerId: IDS.techA, claimedAt: new Date(), callStatus: 'CALL_LATER', callbackAt: new Date(now - 60_000) })
  L.unreach = await lead('unreach', { ownerId: IDS.techA2, claimedAt: new Date(), callStatus: 'NOT_REACHABLE' })
  L.ready = await lead('ready', { ownerId: IDS.techA, claimedAt: new Date(), callStatus: 'READY_TO_RENEW' })
  L.notRenewing = await lead('notrenewing', { ownerId: IDS.techA, claimedAt: new Date(), callStatus: 'NOT_RENEWING' })
  // Disabled in Synnefo: never listed (owner, 19 Dec 2026); Deactivated spelling still is.
  L.disabled = await lead('disabled', { synnefoStatus: 'Disabled' })
  L.disabledMine = await lead('disabledmine', { synnefoStatus: 'Disabled', ownerId: IDS.techA, callStatus: 'READY_TO_RENEW' })
  // In no category we call (or fetched before categories existed): never listed (owner, 1 Jan 2027).
  L.noCategory = await lead('nocategory', { category: null })
  L.otherCategory = await lead('othercategory', { category: 'Do Not Call', ownerId: IDS.techA })
  L.deactivated = await lead('deactivated', { synnefoStatus: 'DEACTIVATED' }) // the sync stores Synnefo's text trimmed
}

beforeAll(async () => {
  zA = await prisma.zone.create({ data: { name: `${S}-za`, city: 'Nowhere' } })
  zB = await prisma.zone.create({ data: { name: `${S}-zb`, city: 'Nowhere' } })
  const user = (id, role, zoneIds = []) =>
    prisma.user.create({
      data: { id, name: `Name ${id}`, email: `${id}@t.local`, passwordHash: 'x', role, assignedZones: { connect: zoneIds.map((zid) => ({ id: zid })) } },
    })
  await user(IDS.admin, 'ADMIN')
  await user(IDS.techA, 'TECHNICIAN', [zA.id])
  await user(IDS.techA2, 'TECHNICIAN', [zA.id])
  await user(IDS.headA, 'AREA_HEAD', [zA.id])
  await user(IDS.headB, 'AREA_HEAD', [zB.id])
  await user(IDS.techB, 'TECHNICIAN', [zB.id])
  await user(IDS.ro, 'READ_ONLY')
  await user(IDS.sales, 'SALES_EXECUTIVE', [zA.id])
})

beforeEach(freshLeads)

afterAll(async () => {
  setRenewalSyncForTests(null)
  await prisma.renewalLead.deleteMany({ where: { username: { startsWith: S } } })
  await prisma.systemLog.deleteMany({ where: { userId: { in: Object.values(IDS) } } })
  await prisma.user.deleteMany({ where: { id: { in: Object.values(IDS) } } })
  await prisma.zone.deleteMany({ where: { id: { in: [zA.id, zB.id] } } })
})

const names = (rows) => rows.map((r) => r.name.replace(`${S} `, '')).sort()
// Every list carries only this test's rows: search by the run's prefix.
const list = (who, query = '') => request(app).get(`/api/v1/renewals?q=${S}${query}`).set(H[who])

describe('GET /renewals — views, scope, counts', () => {
  it('to-do for a technician: their zones, in the window, not renewed, no status / due call-later / not reachable', async () => {
    const res = await list('techA')
    expect(res.status).toBe(200)
    expect(names(res.body.data.rows)).toEqual(['deactivated', 'free', 'free2', 'laterdue', 'race', 'unreach'])
    expect(res.body.data).toMatchObject({ total: 6, page: 1, pageSize: 30 })
  })

  it('counts every view for the current scope', async () => {
    const res = await list('techA')
    expect(res.body.data.counts).toEqual({
      todo: 6, all: 9, mine: 4, call_later: 2, not_reachable: 1, ready: 1, not_renewing: 1, renewed: 1,
    })
  })

  it('rows have exactly the agreed shape', async () => {
    const res = await list('techA', '&view=mine')
    const row = res.body.data.rows.find((r) => r.id === L.laterFuture.id)
    expect(Object.keys(row).sort()).toEqual(
      [
        'id', 'name', 'mobile', 'address', 'zoneName', 'category', 'buildingText', 'planName', 'planAmount', 'planExpiresAt', 'daysSinceExpiry',
        'callStatus', 'callbackAt', 'note', 'statusUpdatedAt', 'owner', 'canCall', 'canRelease', 'renewedAt',
      ].sort(),
    )
    expect(row).toMatchObject({ callStatus: 'CALL_LATER', owner: { id: IDS.techA, name: `Name ${IDS.techA}` }, canCall: true, canRelease: false, daysSinceExpiry: expect.any(Number) })
  })

  it('other views', async () => {
    expect(names((await list('techA', '&view=call_later')).body.data.rows)).toEqual(['laterdue', 'laterfuture'])
    expect(names((await list('techA', '&view=not_reachable')).body.data.rows)).toEqual(['unreach'])
    expect(names((await list('techA', '&view=ready')).body.data.rows)).toEqual(['ready'])
    expect(names((await list('techA', '&view=not_renewing')).body.data.rows)).toEqual(['notrenewing'])
    expect(names((await list('techA', '&view=renewed')).body.data.rows)).toEqual(['renewed'])
    expect(names((await list('techA', '&view=mine')).body.data.rows)).toEqual(['laterdue', 'laterfuture', 'notrenewing', 'ready'])
  })

  it('someone else’s lead shows the owner and no Call button', async () => {
    const res = await list('techA', '&view=not_reachable')
    expect(res.body.data.rows[0]).toMatchObject({ owner: { id: IDS.techA2 }, canCall: false, canRelease: false })
  })

  it('area head: canRelease on owned leads in their zones', async () => {
    const res = await list('headA', '&view=ready')
    expect(res.body.data.rows[0]).toMatchObject({ canCall: false, canRelease: true })
  })

  it('admin sees every zone and leads with no matched zone; zoneId narrows', async () => {
    const res = await list('admin')
    expect(names(res.body.data.rows)).toEqual(['deactivated', 'free', 'free2', 'laterdue', 'nozone', 'race', 'unreach', 'zoneb'])
    const z = await list('admin', `&zoneId=${zB.id}`)
    expect(names(z.body.data.rows)).toEqual(['zoneb'])
  })

  it('a technician cannot widen scope with zoneId', async () => {
    const res = await list('techA', `&zoneId=${zB.id}`)
    expect(res.body.data.rows).toEqual([])
    expect(res.body.data.counts.todo).toBe(0)
  })

  it('searches name, mobile and username', async () => {
    const res = await request(app).get(`/api/v1/renewals?q=${S}-free2`).set(H.techA)
    expect(names(res.body.data.rows)).toEqual(['free2'])
  })

  it('pages', async () => {
    const res = await list('techA', '&pageSize=2&page=2')
    expect(res.body.data).toMatchObject({ total: 6, page: 2, pageSize: 2 })
    expect(res.body.data.rows).toHaveLength(2)
  })

  it('refuses other roles (403) and READ_ONLY (view-only 403); rejects a bad view (400)', async () => {
    expect((await list('sales')).status).toBe(403)
    const ro = await list('ro')
    expect(ro.status).toBe(403)
    expect(ro.body.error.message).toMatch(/view-only/)
    expect((await list('techA', '&view=bogus')).status).toBe(400)
  })
})

describe('GET /renewals/:id', () => {
  it('returns the row with its history', async () => {
    await request(app).patch(`/api/v1/renewals/${L.free.id}/status`).set(H.techA).send({ callStatus: 'NOT_REACHABLE', note: 'Busy' })
    const res = await request(app).get(`/api/v1/renewals/${L.free.id}`).set(H.techA)
    expect(res.status).toBe(200)
    expect(res.body.data).toMatchObject({ id: L.free.id, callStatus: 'NOT_REACHABLE', note: 'Busy', owner: { id: IDS.techA } })
    expect(res.body.data.events.map((e) => e.kind)).toEqual(['STATUS', 'CLAIMED'])
    expect(res.body.data.events[0]).toMatchObject({ callStatus: 'NOT_REACHABLE', note: 'Busy', user: { id: IDS.techA, name: `Name ${IDS.techA}` } })
  })

  it('out of scope → 404', async () => {
    expect((await request(app).get(`/api/v1/renewals/${L.free.id}`).set(H.techB)).status).toBe(404)
    expect((await request(app).get(`/api/v1/renewals/${L.noZone.id}`).set(H.techA)).status).toBe(404)
    expect((await request(app).get(`/api/v1/renewals/${L.noZone.id}`).set(H.admin)).status).toBe(200)
    expect((await request(app).get('/api/v1/renewals/nope').set(H.admin)).status).toBe(404)
  })
})

describe('POST /renewals/:id/claim — one caller per customer', () => {
  it('two parallel claims: exactly one wins, the other gets 409 with the owner', async () => {
    const [a, b] = await Promise.all([
      request(app).post(`/api/v1/renewals/${L.race.id}/claim`).set(H.techA),
      request(app).post(`/api/v1/renewals/${L.race.id}/claim`).set(H.headA),
    ])
    const statuses = [a.status, b.status].sort()
    expect(statuses).toEqual([200, 409])
    const won = a.status === 200 ? a : b
    const lost = a.status === 200 ? b : a
    const winnerId = a.status === 200 ? IDS.techA : IDS.headA
    expect(won.body.data).toMatchObject({ id: L.race.id, owner: { id: winnerId }, canCall: true })
    expect(lost.body.error).toMatchObject({
      code: 'TAKEN', message: `Name ${winnerId} is handling this customer`, details: { ownerName: [`Name ${winnerId}`] },
    })
    expect(lost.body.error.details.owner).toEqual({ id: winnerId, name: `Name ${winnerId}` })
    const events = await prisma.renewalLeadEvent.findMany({ where: { leadId: L.race.id } })
    expect(events.map((e) => e.kind)).toEqual(['CLAIMED'])
  })

  it('claiming my own lead again is OK and writes no second event', async () => {
    await request(app).post(`/api/v1/renewals/${L.free.id}/claim`).set(H.techA).expect(200)
    const again = await request(app).post(`/api/v1/renewals/${L.free.id}/claim`).set(H.techA)
    expect(again.status).toBe(200)
    expect(await prisma.renewalLeadEvent.count({ where: { leadId: L.free.id } })).toBe(1)
  })

  it('a renewed customer cannot be claimed (409); out of scope → 404', async () => {
    expect((await request(app).post(`/api/v1/renewals/${L.renewed.id}/claim`).set(H.techA)).status).toBe(409)
    expect((await request(app).post(`/api/v1/renewals/${L.free.id}/claim`).set(H.techB)).status).toBe(404)
  })

  it('is audited', async () => {
    await request(app).post(`/api/v1/renewals/${L.free.id}/claim`).set(H.techA).expect(200)
    await new Promise((r) => setTimeout(r, 100))
    const log = await prisma.systemLog.findFirst({ where: { userId: IDS.techA, module: 'RenewalLead', action: 'Claim', recordId: L.free.id } })
    expect(log).toBeTruthy()
  })
})

describe('PATCH /renewals/:id/status', () => {
  const patch = (who, id, body) => request(app).patch(`/api/v1/renewals/${id}/status`).set(H[who]).send(body)

  it('on a free lead claims it first, then sets the status', async () => {
    const res = await patch('techA', L.free.id, { callStatus: 'READY_TO_RENEW', note: 'Pays Monday' })
    expect(res.status).toBe(200)
    expect(res.body.data).toMatchObject({ callStatus: 'READY_TO_RENEW', note: 'Pays Monday', owner: { id: IDS.techA }, callbackAt: null })
    expect(res.body.data.statusUpdatedAt).toBeTruthy()
    const stored = await prisma.renewalLead.findUnique({ where: { id: L.free.id } })
    expect(stored.statusUpdatedById).toBe(IDS.techA)
  })

  it('only the owner may set it (409 for others, even the area head)', async () => {
    const taken = await patch('techA2', L.ready.id, { callStatus: 'NOT_RENEWING' })
    expect(taken.status).toBe(409)
    expect(taken.body).toEqual({
      success: false,
      error: {
        code: 'TAKEN', message: `Name ${IDS.techA} is handling this customer`,
        details: { ownerName: [`Name ${IDS.techA}`], owner: { id: IDS.techA, name: `Name ${IDS.techA}` } },
      },
    })
    expect((await patch('headA', L.ready.id, { callStatus: 'NOT_RENEWING' })).status).toBe(409)
    expect((await prisma.renewalLead.findUnique({ where: { id: L.ready.id } })).callStatus).toBe('READY_TO_RENEW')
  })

  it('CALL_LATER needs a future callbackAt', async () => {
    expect((await patch('techA', L.ready.id, { callStatus: 'CALL_LATER' })).status).toBe(400)
    expect((await patch('techA', L.ready.id, { callStatus: 'CALL_LATER', callbackAt: new Date(now - DAY).toISOString() })).status).toBe(400)
    expect((await patch('techA', L.ready.id, { callStatus: 'CALL_LATER', callbackAt: 'tomorrow' })).status).toBe(400)
    const at = new Date(Date.now() + 2 * DAY)
    const ok = await patch('techA', L.ready.id, { callStatus: 'CALL_LATER', callbackAt: at.toISOString() })
    expect(ok.status).toBe(200)
    expect(ok.body.data.callbackAt).toBe(at.toISOString())
  })

  it('any other status clears callbackAt', async () => {
    const res = await patch('techA', L.laterFuture.id, { callStatus: 'NOT_REACHABLE', callbackAt: new Date(now + DAY).toISOString() })
    expect(res.status).toBe(200)
    expect(res.body.data.callbackAt).toBeNull()
  })

  it('note at most 500 characters; omitted note keeps the old one', async () => {
    expect((await patch('techA', L.ready.id, { callStatus: 'NOT_RENEWING', note: 'x'.repeat(501) })).status).toBe(400)
    await patch('techA', L.ready.id, { callStatus: 'NOT_RENEWING', note: 'Moved out' }).expect(200)
    const res = await patch('techA', L.ready.id, { callStatus: 'NOT_REACHABLE' })
    expect(res.body.data.note).toBe('Moved out')
  })

  it('rejects a bad status, a renewed customer, and out-of-scope ids', async () => {
    expect((await patch('techA', L.free.id, { callStatus: 'MAYBE' })).status).toBe(400)
    expect((await patch('techA', L.renewed.id, { callStatus: 'NOT_REACHABLE' })).status).toBe(409)
    expect((await patch('techB', L.free.id, { callStatus: 'NOT_REACHABLE' })).status).toBe(404)
  })
})

describe('POST /renewals/:id/release', () => {
  const release = (who, id) => request(app).post(`/api/v1/renewals/${id}/release`).set(H[who])

  it('a technician never may (403)', async () => {
    expect((await release('techA', L.ready.id)).status).toBe(403)
  })

  it('the area head of the zone may: owner cleared, status kept, RELEASED event', async () => {
    const res = await release('headA', L.ready.id)
    expect(res.status).toBe(200)
    expect(res.body.data).toMatchObject({ owner: null, callStatus: 'READY_TO_RENEW', canCall: true })
    const ev = await prisma.renewalLeadEvent.findMany({ where: { leadId: L.ready.id } })
    expect(ev.map((e) => [e.kind, e.userId])).toEqual([['RELEASED', IDS.headA]])
    // …and then "overwrite" by calling it themselves
    expect((await request(app).post(`/api/v1/renewals/${L.ready.id}/claim`).set(H.headA)).body.data.owner.id).toBe(IDS.headA)
  })

  it('an area head of another zone gets 404; admin may release any', async () => {
    expect((await release('headB', L.ready.id)).status).toBe(404)
    expect((await release('admin', L.unreach.id)).status).toBe(200)
  })

  it('a free lead cannot be released (409)', async () => {
    expect((await release('admin', L.free.id)).status).toBe(409)
  })
})

describe('POST /renewals/sync', () => {
  it('ADMIN only; starts the sync and answers its summary', async () => {
    let started = 0
    setRenewalSyncForTests({ enabled: true, start: () => { started += 1; return { started: true, running: true, lastRun: null } } })
    expect((await request(app).post('/api/v1/renewals/sync').set(H.techA)).status).toBe(403)
    expect((await request(app).post('/api/v1/renewals/sync').set(H.headA)).status).toBe(403)
    const res = await request(app).post('/api/v1/renewals/sync').set(H.admin)
    expect(res.status).toBe(200)
    expect(res.body.data).toEqual({ started: true, running: true, lastRun: null })
    expect(started).toBe(1)
  })

  it('503 when Synnefo is not configured', async () => {
    setRenewalSyncForTests({ enabled: false, start: () => ({}) })
    expect((await request(app).post('/api/v1/renewals/sync').set(H.admin)).status).toBe(503)
  })
})
