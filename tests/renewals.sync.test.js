import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest'
import { prisma } from '../src/lib/prisma.js'
import { CALL_CATEGORIES, windowMonths } from '../src/lib/renewals.js'
import { createRenewalSync } from '../src/modules/renewals/renewal-sync.js'
import { SynnefoLoginError, SynnefoRequestError } from '../src/lib/synnefo/errors.js'

// Spec 2026-12-19-renewal-calls-design, "Sync", and 1 Jan 2027: only our deactivation categories.
const S = `rnsync-${Date.now()}`
const DAY = 86_400_000
const NOW = new Date()
const dmy = (ms) => {
  const d = new Date(ms + 330 * 60_000)
  return `${String(d.getUTCDate()).padStart(2, '0')}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${d.getUTCFullYear()}`
}
let zone
const grid = (u, over = {}) => ({
  'Sr.no': '1', Username: `${S}-${u}`, Name: `Name ${u}`, 'Mobile No': '+91 98220 12345', 'Installation Address': 'Flat 4',
  'Zone Name': zone.name.toUpperCase(), 'Building Name': 'Sai Heights', 'Plan Name': 'P_6M', 'Expiry Date': dmy(NOW.getTime() - 10 * DAY),
  Status: 'Deactive', category: 'Not Contacted', ...over,
})

/** A fake client: everything sits in the newest month of the window; `complete: false` = Synnefo moved during the read. */
function fakeClient(rows, { complete = true, fail } = {}) {
  const calls = []
  return {
    calls,
    reset() { calls.push('reset') },
    async fetchDeactivatedMonth({ month, categories }) {
      calls.push({ month, categories })
      if (fail) throw fail
      return month === windowMonths(NOW).at(-1) ? { rows, complete } : { rows: [], complete: true }
    },
  }
}
const sync = (client, over = {}) =>
  createRenewalSync({ client, now: () => NOW, scope: { username: { startsWith: S } }, recordLog: () => {}, ...over })
const leads = () => prisma.renewalLead.findMany({ where: { username: { startsWith: S } }, orderBy: { username: 'asc' } })
const base = () => ({ mobile: '1', planExpiresAt: new Date(NOW.getTime() - 10 * DAY), synnefoStatus: 'Deactive', category: 'Not Contacted', lastSyncedAt: new Date(0) })

beforeAll(async () => {
  zone = await prisma.zone.create({ data: { name: `${S}-zone`, city: 'Nowhere' } })
  await prisma.user.create({ data: { id: `${S}-tech`, name: 'T', email: `${S}@t.local`, passwordHash: 'x', role: 'TECHNICIAN' } })
})
beforeEach(async () => {
  await prisma.renewalLead.deleteMany({ where: { username: { startsWith: S } } })
  await prisma.customer.deleteMany({ where: { username: { startsWith: S } } })
})
afterAll(async () => {
  await prisma.renewalLead.deleteMany({ where: { username: { startsWith: S } } })
  await prisma.customer.deleteMany({ where: { username: { startsWith: S } } })
  await prisma.user.delete({ where: { id: `${S}-tech` } })
  await prisma.zone.delete({ where: { id: zone.id } })
})

describe('renewal sync', () => {
  it('reads our categories for every month of the window and creates leads only for expiries in the window', async () => {
    const rows = [
      grid('a'),
      grid('old', { 'Expiry Date': dmy(NOW.getTime() - 200 * DAY) }),
      grid('future', { 'Expiry Date': dmy(NOW.getTime() + 30 * DAY) }),
      grid('act', { Status: 'Active' }),
      grid('nozone', { 'Zone Name': 'FREE ZONE' }),
      ...Array.from({ length: 30 }, (_, i) => grid(`bulk${String(i).padStart(2, '0')}`, { 'Zone Name': '' })),
    ]
    const client = fakeClient(rows)
    const out = await sync(client).runOnce()
    expect(client.calls.map((c) => c.month)).toEqual(windowMonths(NOW))
    expect(client.calls.every((c) => c.categories === CALL_CATEGORIES)).toBe(true)
    expect(out).toMatchObject({ status: 'DONE', read: 35, inWindow: 32, created: 32, updated: 0, renewed: 0 })
    const stored = await leads()
    expect(stored).toHaveLength(32)
    const a = stored.find((l) => l.username === `${S}-a`)
    expect(a).toMatchObject({ name: 'Name a', mobile: '9822012345', zoneId: zone.id, buildingText: 'Sai Heights', synnefoStatus: 'Deactive', category: 'Not Contacted', ownerId: null, callStatus: null })
    expect(stored.find((l) => l.username === `${S}-nozone`)).toMatchObject({ zoneName: 'FREE ZONE', zoneId: null })
  })

  it('Disabled rows never become leads and are counted; a stored lead turning Disabled is updated (and so unlisted)', async () => {
    await prisma.renewalLead.create({ data: { ...base(), username: `${S}-was`, name: 'Was' } })
    const out = await sync(fakeClient([grid('dis', { Status: 'Disabled' }), grid('was', { Status: 'Disabled' }), grid('a', { Status: 'Deactivated' })])).runOnce()
    expect(out).toMatchObject({ read: 3, inWindow: 1, disabled: 2, created: 1, updated: 1 })
    const byUser = Object.fromEntries((await leads()).map((l) => [l.username.slice(S.length + 1), l]))
    expect(Object.keys(byUser).sort()).toEqual(['a', 'was'])
    expect(byUser.was.synnefoStatus).toBe('Disabled')
  })

  it('updates Synnefo fields but never the call fields', async () => {
    await prisma.renewalLead.create({
      data: { ...base(), username: `${S}-a`, name: 'Old', ownerId: `${S}-tech`, callStatus: 'READY_TO_RENEW', note: 'keep me', claimedAt: new Date() },
    })
    const out = await sync(fakeClient([grid('a', { Status: 'Disabled' })])).runOnce()
    expect(out).toMatchObject({ created: 0, updated: 1 })
    const [a] = await leads()
    expect(a).toMatchObject({ name: 'Name a', mobile: '9822012345', synnefoStatus: 'Disabled', ownerId: `${S}-tech`, callStatus: 'READY_TO_RENEW', note: 'keep me' })
    expect(a.lastSyncedAt.getTime()).toBe(NOW.getTime())
  })

  it('marks a lead renewed when its customer is Active again (in our Active customers, not in the read)', async () => {
    const r = await prisma.renewalLead.create({ data: { ...base(), username: `${S}-back`, name: 'Back', ownerId: `${S}-tech`, callStatus: 'READY_TO_RENEW' } })
    await prisma.renewalLead.create({ data: { ...base(), username: `${S}-gone`, name: 'Gone' } }) // not Active anywhere
    await prisma.renewalLead.create({ data: { ...base(), username: `${S}-stale`, name: 'Stale' } }) // stale customer row, still non-Active
    await prisma.customer.create({ data: { username: `${S}-back`, name: 'Back', mobile: '1' } })
    await prisma.customer.create({ data: { username: `${S}-stale`, name: 'Stale', mobile: '1' } })
    const out = await sync(fakeClient([grid('stale')])).runOnce()
    expect(out.renewed).toBe(1)
    const byUser = Object.fromEntries((await leads()).map((l) => [l.username.slice(S.length + 1), l]))
    expect(byUser.back.renewedAt.getTime()).toBe(NOW.getTime())
    expect(byUser.back).toMatchObject({ synnefoStatus: 'Active', ownerId: `${S}-tech`, callStatus: 'READY_TO_RENEW' })
    expect(byUser.gone.renewedAt).toBeNull()
    expect(byUser.stale.renewedAt).toBeNull()
    const ev = await prisma.renewalLeadEvent.findMany({ where: { leadId: r.id } })
    expect(ev.map((e) => [e.kind, e.userId])).toEqual([['RENEWED', null]])
    expect((await sync(fakeClient([grid('stale')])).runOnce()).renewed).toBe(0)
  })

  it('a renewed lead seen lapsed again with a later expiry starts fresh (RELAPSED, events kept)', async () => {
    const l = await prisma.renewalLead.create({
      data: {
        ...base(), username: `${S}-a`, name: 'A', planExpiresAt: new Date(NOW.getTime() - 120 * DAY), synnefoStatus: 'Active',
        renewedAt: new Date(NOW.getTime() - 100 * DAY), ownerId: `${S}-tech`, claimedAt: new Date(NOW.getTime() - 130 * DAY),
        callStatus: 'CALL_LATER', callbackAt: new Date(NOW.getTime() + DAY), note: 'old cycle',
        statusUpdatedAt: new Date(NOW.getTime() - 125 * DAY), statusUpdatedById: `${S}-tech`,
      },
    })
    await prisma.renewalLeadEvent.create({ data: { leadId: l.id, kind: 'RENEWED', at: new Date(NOW.getTime() - 100 * DAY) } })
    await sync(fakeClient([grid('a')])).runOnce()
    const [a] = await leads()
    expect(a).toMatchObject({
      renewedAt: null, ownerId: null, claimedAt: null, callStatus: null, callbackAt: null, note: null,
      statusUpdatedAt: null, statusUpdatedById: null, synnefoStatus: 'Deactive',
    })
    const ev = await prisma.renewalLeadEvent.findMany({ where: { leadId: l.id }, orderBy: { at: 'asc' } })
    expect(ev.map((e) => e.kind)).toEqual(['RENEWED', 'RELAPSED'])
  })

  it('a never-renewed lead keeps its call fields when its expiry moves', async () => {
    await prisma.renewalLead.create({
      data: { ...base(), username: `${S}-a`, name: 'A', planExpiresAt: new Date(NOW.getTime() - 40 * DAY), ownerId: `${S}-tech`, callStatus: 'NOT_REACHABLE', note: 'keep' },
    })
    await sync(fakeClient([grid('a')])).runOnce()
    const [a] = await leads()
    expect(a).toMatchObject({ ownerId: `${S}-tech`, callStatus: 'NOT_REACHABLE', note: 'keep', renewedAt: null })
    expect(await prisma.renewalLeadEvent.count({ where: { leadId: a.id } })).toBe(0)
  })

  it('a customer who left our categories goes off the list, keeping call fields; back in one → listed again', async () => {
    await prisma.renewalLead.create({ data: { ...base(), username: `${S}-left`, name: 'L', ownerId: `${S}-tech`, callStatus: 'NOT_REACHABLE' } })
    const of = async () => (await leads()).find((l) => l.username === `${S}-left`)
    expect(await sync(fakeClient([grid('a')])).runOnce()).toMatchObject({ delisted: 1, renewed: 0 })
    expect(await of()).toMatchObject({ category: null, ownerId: `${S}-tech`, callStatus: 'NOT_REACHABLE' })
    expect(await sync(fakeClient([grid('a')])).runOnce()).toMatchObject({ delisted: 0 })
    await sync(fakeClient([grid('a'), grid('left', { category: 'Service Issue' })])).runOnce()
    expect(await of()).toMatchObject({ category: 'Service Issue', callStatus: 'NOT_REACHABLE' })
  })

  it('a moving or empty read takes nobody off the list', async () => {
    await prisma.renewalLead.create({ data: { ...base(), username: `${S}-left`, name: 'L' } })
    expect((await sync(fakeClient([grid('a')], { complete: false })).runOnce()).delistSkipped).toMatch(/changed during/)
    expect((await sync(fakeClient([])).runOnce()).delistSkipped).toMatch(/nobody at all/)
    expect((await leads()).every((l) => l.category === 'Not Contacted')).toBe(true)
  })

  it('an Active customer row with the lapsed plan\'s own expiry is a stale copy, not a renewal', async () => {
    const b = base()
    for (const u of ['same', 'later']) await prisma.renewalLead.create({ data: { ...b, username: `${S}-${u}`, name: u } })
    await prisma.customer.create({ data: { username: `${S}-same`, name: 's', mobile: '1', planExpiresAt: b.planExpiresAt } })
    await prisma.customer.create({ data: { username: `${S}-later`, name: 'l', mobile: '1', planExpiresAt: new Date(NOW.getTime() + 30 * DAY) } })
    expect(await sync(fakeClient([grid('a')])).runOnce()).toMatchObject({ renewed: 1, delisted: 1 })
  })

  it('a moving read still writes but marks nobody renewed', async () => {
    await prisma.renewalLead.create({ data: { ...base(), username: `${S}-back`, name: 'Back' } })
    await prisma.customer.create({ data: { username: `${S}-back`, name: 'Back', mobile: '1' } })
    const rows = Array.from({ length: 30 }, (_, i) => grid(`m${i}`))
    const out = await sync(fakeClient(rows, { complete: false })).runOnce()
    expect(out).toMatchObject({ status: 'DONE', created: 30, renewed: 0 })
    expect(out.renewedSkipped).toMatch(/changed during the read/)
  })

  it('caps how many leads one run may mark renewed', async () => {
    for (const u of ['x1', 'x2', 'x3']) {
      await prisma.renewalLead.create({ data: { ...base(), username: `${S}-${u}`, name: u } })
      await prisma.customer.create({ data: { username: `${S}-${u}`, name: u, mobile: '1' } })
    }
    const out = await sync(fakeClient([]), { maxRenewed: () => 2 }).runOnce()
    expect(out.renewed).toBe(0)
    expect(out.renewedSkipped).toMatch(/3 customers/)
  })

  it('a failed login fails the run, writes nothing and drops the session', async () => {
    const client = fakeClient([grid('a')], { fail: new SynnefoLoginError() })
    const out = await sync(client).runOnce()
    expect(out).toMatchObject({ status: 'FAILED', error: 'Synnefo login failed' })
    expect(client.calls).toContain('reset')
    expect(await leads()).toHaveLength(0)
  })

  it('gives up after three request errors in a row', async () => {
    const client = fakeClient([], { fail: new SynnefoRequestError() })
    const out = await sync(client).runOnce()
    expect(out).toMatchObject({ status: 'FAILED', error: 'Synnefo did not respond' })
    expect(client.calls.filter((c) => c.month)).toHaveLength(3)
  })

  it('start(): one run at a time, answers the last summary', async () => {
    let release
    const gate = new Promise((r) => { release = r })
    const client = { reset() {}, fetchDeactivatedMonth: async () => { await gate; return { rows: [], complete: true } } }
    const s = sync(client, { enabled: true })
    expect(s.start()).toMatchObject({ started: true, running: true, lastRun: null })
    expect(s.start()).toMatchObject({ started: false, running: true })
    release()
    await s.idle()
    expect(s.start()).toMatchObject({ started: true, lastRun: { status: 'DONE', read: 0 } })
    await s.idle()
  })
})
