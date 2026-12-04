import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { prisma } from '../src/lib/prisma.js'
import { createFibreCutPush, dueNotifications, durationText, CUT_AFTER_MS } from '../src/modules/network-alerts/fibre-cut-push.js'

// Fibre-cut pushes (spec 2026-12-04): fibre, open ≥ 10 min, once; restored only after a cut push. ADMIN only.
const S = `nap-${Date.now()}`
const IDS = { admin: `${S}-admin`, admin2: `${S}-admin2`, tech: `${S}-tech` }
const BASE = 9_300_000 + (Date.now() % 1000) * 50
const SCOPE = { externalId: { gte: BASE, lt: BASE + 50 } }
const NOW = new Date('2026-12-04T10:00:00Z')
const ago = (min) => new Date(NOW.getTime() - min * 60_000)
const tok = (x) => `ExponentPushToken[${S}-${x}]`

const okPush = () => {
  const sent = []
  return { sent, send: async (msgs) => (sent.push(...msgs), msgs.map(() => ({ status: 'ok' }))) }
}
const run = (push) => createFibreCutPush({ push, now: () => NOW, only: [IDS.admin, IDS.admin2, IDS.tech] }).run(SCOPE)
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
})
afterAll(async () => {
  await clear()
  await prisma.staffPushToken.deleteMany({ where: { userId: { in: Object.values(IDS) } } })
  await prisma.user.deleteMany({ where: { id: { in: Object.values(IDS) } } })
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
    expect(dueNotifications([r], NOW)).toEqual({ cuts: [], restored: [] })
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
