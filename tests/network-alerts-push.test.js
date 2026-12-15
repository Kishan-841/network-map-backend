import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { prisma } from '../src/lib/prisma.js'
import { createFibreCutPush, dueNotifications, durationText, CUT_AFTER_MS } from '../src/modules/network-alerts/fibre-cut-push.js'

// Fibre-cut pushes (spec 2026-12-04): fibre, open ≥ 10 min, once; restored only after a cut push. ADMIN only.
const S = `nap-${Date.now()}`
const IDS = { admin: `${S}-admin`, admin2: `${S}-admin2`, tech: `${S}-tech`, techIn: `${S}-tech-in`, head: `${S}-head`, gone: `${S}-gone` }
const BASE = 9_300_000 + (Date.now() % 1000) * 50
const SCOPE = { externalId: { gte: BASE, lt: BASE + 50 } }
const NOW = new Date('2026-12-04T10:00:00Z')
const ago = (min) => new Date(NOW.getTime() - min * 60_000)
const tok = (x) => `ExponentPushToken[${S}-${x}]`

const okPush = () => {
  const sent = []
  return { sent, send: async (msgs) => (sent.push(...msgs), msgs.map(() => ({ status: 'ok' }))) }
}
const run = (push) => createFibreCutPush({ push, now: () => NOW, only: Object.values(IDS) }).run(SCOPE)
const fx = {}
let n = 0
const incident = (data) =>
  prisma.oltIncident.create({
    data: { externalId: BASE + n++, kind: 'pon_outage', cause: 'fiber', state: 'open', customerCount: 34, oltName: 'OLT-A', pon: 'GPON0/8', firstSeenAt: ago(30), lastSeenAt: NOW, openedAt: ago(30), ...data },
  })
const clear = () => prisma.oltIncident.deleteMany({ where: SCOPE })

beforeAll(async () => {
  const user = (id, role, isActive = true) => prisma.user.create({ data: { id, name: id, email: `${id}@t.local`, passwordHash: 'x', role, isActive } })
  await user(IDS.admin, 'ADMIN')
  await user(IDS.admin2, 'ADMIN')
  await user(IDS.tech, 'TECHNICIAN')
  await prisma.staffPushToken.createMany({
    data: [
      { userId: IDS.admin, token: tok('a1'), platform: 'android' },
      { userId: IDS.admin, token: tok('a2'), platform: 'ios' },
      { userId: IDS.admin2, token: tok('b'), platform: 'android' },
      { userId: IDS.tech, token: tok('t'), platform: 'android' },
    ],
  })
  // Zone-wise pushes (spec 2026-12-14-network-alerts-technicians): a zone, a building in it, a customer there.
  fx.zone = await prisma.zone.create({ data: { name: `${S}-zone`, city: 'Test' } })
  fx.building = await prisma.building.create({
    data: { buildingName: `${S} Sargam`, formattedAddress: 'x', latitude: 18.52, longitude: 73.82, zoneId: fx.zone.id, createdById: IDS.admin },
  })
  await prisma.customer.create({ data: { buildingId: fx.building.id, name: `${S} c1`, mobile: '9000000201', username: `${S}-c1` } })
  const zoned = (id, role, isActive = true) =>
    prisma.user.create({ data: { id, name: id, email: `${id}@t.local`, passwordHash: 'x', role, isActive, assignedZones: { connect: { id: fx.zone.id } } } })
  await zoned(IDS.techIn, 'TECHNICIAN')
  await zoned(IDS.head, 'AREA_HEAD')
  await zoned(IDS.gone, 'TECHNICIAN', false)
  await prisma.staffPushToken.createMany({
    data: [
      { userId: IDS.techIn, token: tok('ti'), platform: 'android' },
      { userId: IDS.head, token: tok('h'), platform: 'android' },
      { userId: IDS.gone, token: tok('g'), platform: 'android' },
    ],
  })
})
afterAll(async () => {
  await clear()
  await prisma.customer.deleteMany({ where: { username: { startsWith: S } } })
  await prisma.building.deleteMany({ where: { buildingName: { startsWith: S } } })
  await prisma.staffPushToken.deleteMany({ where: { userId: { in: Object.values(IDS) } } })
  await prisma.user.deleteMany({ where: { id: { in: Object.values(IDS) } } })
  await prisma.zone.deleteMany({ where: { name: { startsWith: S } } })
})

describe('dueNotifications / durationText', () => {
  const base = { cause: 'fiber', state: 'open', notifiedAt: null, restoredNotifiedAt: null }
  it('fibre open 9 min → not due; 10 min → due', () => {
    expect(dueNotifications([{ ...base, openedAt: ago(9) }], NOW).cuts).toHaveLength(0)
    expect(dueNotifications([{ ...base, openedAt: new Date(NOW.getTime() - CUT_AFTER_MS) }], NOW).cuts).toHaveLength(1)
  })
  it('an incident opened more than a day ago is old news, not a new cut (the portal keeps some open for weeks)', () => {
    expect(dueNotifications([{ ...base, openedAt: ago(24 * 60 + 1) }], NOW).cuts).toHaveLength(0)
    expect(dueNotifications([{ ...base, openedAt: ago(24 * 60 - 1) }], NOW).cuts).toHaveLength(1)
  })
  it('power never due; already notified not again', () => {
    expect(dueNotifications([{ ...base, cause: 'power', openedAt: ago(60) }], NOW).cuts).toHaveLength(0)
    expect(dueNotifications([{ ...base, openedAt: ago(60), notifiedAt: ago(40) }], NOW).cuts).toHaveLength(0)
  })
  it('resolved without a cut push → no restored; with one → restored once', () => {
    const r = { ...base, state: 'resolved', openedAt: ago(30), resolvedAt: ago(25) }
    expect(dueNotifications([r], NOW)).toEqual({ fresh: [], cuts: [], restored: [] })
    expect(dueNotifications([{ ...r, notifiedAt: ago(20) }], NOW).restored).toHaveLength(1)
    expect(dueNotifications([{ ...r, notifiedAt: ago(20), restoredNotifiedAt: ago(1) }], NOW).restored).toHaveLength(0)
  })
  it('durations read as people say them', () => {
    expect(durationText(130 * 60_000)).toBe('2 h 10 m')
    expect(durationText(45 * 60_000)).toBe('45 m')
    expect(durationText(20_000)).toBe('<1 m')
    expect(durationText(120 * 60_000)).toBe('2 h')
  })
})

describe('createFibreCutPush', () => {
  // Every new alert, at once, to the zone's technicians and area heads (spec 2026-12-15-network-alerts-push-all).
  const zoneTokens = [tok('ti'), tok('h')].sort()
  const to = (push) => push.sent.map((m) => m.to).sort()
  it('a new power alert in a zone → its technicians and area head at once, not admins; once', async () => {
    await clear()
    const i = await incident({ cause: 'power', kind: 'area_power', openedAt: ago(2), firstSeenAt: ago(2), customerUsernames: [`${S}-c1`] })
    const push = okPush()
    expect(await run(push)).toMatchObject({ fresh: 1, cuts: 0 })
    expect(to(push)).toEqual(zoneTokens)
    expect(push.sent[0]).toMatchObject({ title: 'Power outage · 34 customers down', data: { kind: 'network-alert', id: i.id } })
    expect(push.sent[0].body).toContain(`Zone ${S}-zone`)
    expect((await prisma.oltIncident.findUnique({ where: { id: i.id } })).techNotifiedAt).toEqual(NOW)
    const again = okPush()
    await run(again)
    expect(again.sent).toHaveLength(0)
  })

  it('an alert first seen more than 30 min ago (open before this) is not news', async () => {
    await clear()
    await incident({ cause: 'power', openedAt: ago(120), firstSeenAt: ago(120), customerUsernames: [`${S}-c1`] })
    const push = okPush()
    await run(push)
    expect(push.sent).toHaveLength(0)
  })

  it('a new fibre alert: technicians at once; at 10 min the cut push goes to admins only', async () => {
    await clear()
    const i = await incident({ openedAt: ago(2), firstSeenAt: ago(2), customerUsernames: [`${S}-c1`] })
    const first = okPush()
    await run(first)
    expect(to(first)).toEqual(zoneTokens)
    expect(first.sent[0].title).toBe('Fibre alert · 34 customers down')
    const cut = okPush()
    await createFibreCutPush({ push: cut, now: () => new Date(NOW.getTime() + 10 * 60_000), only: Object.values(IDS) }).run(SCOPE)
    expect(to(cut)).toEqual([tok('a1'), tok('a2'), tok('b')].sort())
    expect((await prisma.oltIncident.findUnique({ where: { id: i.id } })).notifiedAt).not.toBeNull()
  })

  it('an alert the technicians were told about clears → "Alert cleared" to them', async () => {
    await clear()
    const i = await incident({ cause: 'power', kind: 'area_power', openedAt: ago(2), firstSeenAt: ago(2), customerUsernames: [`${S}-c1`] })
    await run(okPush())
    await prisma.oltIncident.update({ where: { id: i.id }, data: { state: 'resolved', resolvedAt: NOW } })
    const back = okPush()
    expect(await run(back)).toMatchObject({ restored: 1 })
    expect(to(back)).toEqual(zoneTokens)
    expect(back.sent[0].title).toBe('Alert cleared')
  })

  it('a new alert with no zone has nobody to tell: marked, nothing sent', async () => {
    await clear()
    const i = await incident({ cause: 'unknown', openedAt: ago(2), firstSeenAt: ago(2) })
    const push = okPush()
    await run(push)
    expect(push.sent).toHaveLength(0)
    expect((await prisma.oltIncident.findUnique({ where: { id: i.id } })).techNotifiedAt).toEqual(NOW)
  })

  it('a cut in a zone also reaches the active technicians and area heads of that zone, once per device', async () => {
    await clear()
    const i = await incident({ openedAt: ago(12), customerUsernames: [`${S}-c1`] })
    const push = okPush()
    expect(await run(push)).toMatchObject({ cuts: 1 })
    // Admins + the zone's technician and area head; not the technician without the zone, not the inactive one.
    expect(push.sent.map((m) => m.to).sort()).toEqual([tok('a1'), tok('a2'), tok('b'), tok('ti'), tok('h')].sort())
    expect(push.sent.find((m) => m.to === tok('ti'))).toMatchObject({ data: { kind: 'network-alert', id: i.id } })
    // Restored goes to the same people.
    await prisma.oltIncident.update({ where: { id: i.id }, data: { state: 'resolved', resolvedAt: NOW } })
    const back = okPush()
    expect(await run(back)).toMatchObject({ restored: 1 })
    expect(back.sent.map((m) => m.to).sort()).toEqual([tok('a1'), tok('a2'), tok('b'), tok('ti'), tok('h')].sort())
  })

  it('fibre open ≥ 10 min → one push per ADMIN device, none to others, marked notified', async () => {
    await clear()
    const i = await incident({ openedAt: ago(12) })
    await incident({ openedAt: ago(9) })
    await incident({ cause: 'power', openedAt: ago(60) })
    const push = okPush()
    const r = await run(push)
    expect(r).toMatchObject({ cuts: 1, restored: 0 })
    expect(push.sent.map((m) => m.to).sort()).toEqual([tok('a1'), tok('a2'), tok('b')].sort())
    expect(push.sent[0]).toMatchObject({ title: 'Fibre cut · 34 customers down', channelId: 'alerts', data: { kind: 'network-alert', id: i.id } })
    expect(push.sent[0].body).toContain('OLT-A GPON0/8')
    expect((await prisma.oltIncident.findUnique({ where: { id: i.id } })).notifiedAt).toEqual(NOW)
    // A second run does not push again.
    const again = okPush()
    await run(again)
    expect(again.sent).toHaveLength(0)
  })

  it('a refused push leaves notifiedAt null (next pass retries)', async () => {
    await clear()
    const i = await incident({ openedAt: ago(15) })
    const refused = { send: async (msgs) => msgs.map(() => ({ status: 'error', message: 'no FCM key', details: { error: 'InvalidCredentials' } })) }
    await run(refused)
    expect((await prisma.oltIncident.findUnique({ where: { id: i.id } })).notifiedAt).toBeNull()
  })

  it('resolved after 5 min → nothing; resolved after a cut push → one restored push', async () => {
    await clear()
    await incident({ state: 'resolved', openedAt: ago(20), resolvedAt: ago(15) })
    const r = await incident({ state: 'resolved', openedAt: ago(140), resolvedAt: ago(10), notifiedAt: ago(125) })
    const push = okPush()
    const out = await run(push)
    expect(out).toMatchObject({ cuts: 0, restored: 1 })
    expect(push.sent[0]).toMatchObject({ title: 'Fibre restored', data: { kind: 'network-alert', id: r.id } })
    expect(push.sent[0].body).toContain('back after 2 h 10 m')
    expect((await prisma.oltIncident.findUnique({ where: { id: r.id } })).restoredNotifiedAt).toEqual(NOW)
  })

  it('a DeviceNotRegistered token is deleted', async () => {
    await clear()
    await incident({ openedAt: ago(15) })
    const gone = { send: async (msgs) => msgs.map((m) => (m.to === tok('b') ? { status: 'error', details: { error: 'DeviceNotRegistered' } } : { status: 'ok' })) }
    await run(gone)
    expect(await prisma.staffPushToken.findUnique({ where: { token: tok('b') } })).toBeNull()
  })
})
