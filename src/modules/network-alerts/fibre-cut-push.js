import { prisma } from '../../lib/prisma.js'
import { getPush } from '../../lib/push/index.js'
import { CHANNEL } from '../tracking/tracking-alerts.service.js'
import { linker } from './incident-link.js'

/**
 * Fibre-cut pushes to every ADMIN phone (spec 2026-12-04-olt-network-alerts-design), and since 14 Dec 2026 to the active
 * technicians and area heads holding one of the alert's zones — the zones the list shows, so a push never opens an alert
 * its reader can't see (spec 2026-12-14-network-alerts-technicians). Half the portal's fibre incidents
 * clear within ~16 min (blips, 1–3 Dec 2026), so only one still open after CUT_AFTER_MS is a cut worth a push — once.
 * "Restored" goes only to incidents that got the cut push. Power / unknown never push. A push Expo refuses is NOT
 * marked, so the next pass retries; an accepted one is never sent again.
 */
export const CUT_AFTER_MS = 10 * 60_000
/** Opened longer ago than this = old news (the portal keeps some incidents open for weeks, 4 Dec 2026): no cut push. */
export const STALE_AFTER_MS = 24 * 60 * 60_000

export function durationText(ms) {
  const min = Math.floor(ms / 60_000)
  if (min < 1) return '<1 m'
  const h = Math.floor(min / 60)
  const m = min % 60
  if (!h) return `${m} m`
  return m ? `${h} h ${m} m` : `${h} h`
}

/** Which incidents need a cut push and which a restored push now (pure). */
export function dueNotifications(rows, now) {
  const t = now.getTime()
  const fibre = rows.filter((r) => r.cause === 'fiber')
  return {
    cuts: fibre.filter((r) => {
      const age = t - new Date(r.openedAt).getTime()
      return r.state === 'open' && !r.notifiedAt && age >= CUT_AFTER_MS && age <= STALE_AFTER_MS
    }),
    restored: fibre.filter((r) => r.state === 'resolved' && r.notifiedAt && !r.restoredNotifiedAt),
  }
}

const where = (i) => [i.oltName, i.pon].filter(Boolean).join(' ') || 'OLT'

export function cutMessage(i, zone) {
  return {
    title: `Fibre cut · ${i.customerCount} customers down`,
    body: [where(i), zone ? `Zone ${zone}` : null].filter(Boolean).join(' · '),
    data: { kind: 'network-alert', id: i.id },
  }
}

export function restoredMessage(i) {
  const ms = new Date(i.resolvedAt ?? i.lastSeenAt).getTime() - new Date(i.openedAt).getTime()
  return { title: 'Fibre restored', body: `${where(i)} · back after ${durationText(ms)}`, data: { kind: 'network-alert', id: i.id } }
}

/** The zone most of the incident's customers are in (their building's zone, else Synnefo's), or null. */
async function zoneOf(i) {
  if (!i.customerUsernames?.length) return null
  const customers = await prisma.customer.findMany({
    where: { username: { in: i.customerUsernames, mode: 'insensitive' } },
    select: { networkZone: true, building: { select: { zone: { select: { name: true } } } } },
  })
  const tally = new Map()
  for (const c of customers) {
    const z = c.building?.zone?.name ?? c.networkZone
    if (z) tally.set(z, (tally.get(z) ?? 0) + 1)
  }
  return [...tally.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null
}

/** `only`: limit the people to these user ids (tests). */
export function createFibreCutPush({ push = getPush(), now = () => new Date(), only } = {}) {
  /** Every active ADMIN, plus active TECHNICIAN / AREA_HEAD users holding one of `zones` (names). */
  async function send(msg, zones) {
    const tokens = await prisma.staffPushToken.findMany({
      where: {
        user: {
          isActive: true,
          ...(only ? { id: { in: only } } : {}),
          OR: [
            { role: 'ADMIN' },
            ...(zones.length ? [{ role: { in: ['TECHNICIAN', 'AREA_HEAD'] }, assignedZones: { some: { name: { in: zones } } } }] : []),
          ],
        },
      },
      select: { token: true },
    })
    // One message per device, even if a token were listed twice.
    const unique = [...new Set(tokens.map((t) => t.token))]
    if (!unique.length) return false
    const messages = unique.map((to) => ({ to, channelId: CHANNEL, sound: 'default', priority: 'high', ...msg }))
    const tickets = await push.send(messages)
    const gone = tickets.flatMap((t, i) => (t?.status === 'error' && t.details?.error === 'DeviceNotRegistered' ? [messages[i].to] : []))
    if (gone.length) await prisma.staffPushToken.deleteMany({ where: { token: { in: gone } } })
    const refused = tickets.find((t) => t?.status === 'error' && t.details?.error !== 'DeviceNotRegistered')
    if (refused) console.error('Fibre-cut push refused:', refused.details?.error, refused.message)
    return tickets.some((t) => t?.status === 'ok')
  }

  return {
    /** Sends what is due among incidents matching `scope`; returns { cuts, restored } sent. */
    async run(scope = {}) {
      const t = now()
      const rows = await prisma.oltIncident.findMany({
        where: {
          AND: [
            scope,
            { cause: 'fiber' },
            { OR: [{ state: 'open', notifiedAt: null }, { state: 'resolved', notifiedAt: { not: null }, restoredNotifiedAt: null }] },
          ],
        },
      })
      const due = dueNotifications(rows, t)
      const link = await linker([...due.cuts, ...due.restored])
      let cuts = 0
      let restored = 0
      for (const i of due.cuts) {
        if (await send(cutMessage(i, await zoneOf(i)), link(i).zones)) {
          await prisma.oltIncident.update({ where: { id: i.id }, data: { notifiedAt: t } })
          cuts++
        }
      }
      for (const i of due.restored) {
        if (await send(restoredMessage(i), link(i).zones)) {
          await prisma.oltIncident.update({ where: { id: i.id }, data: { restoredNotifiedAt: t } })
          restored++
        }
      }
      return { cuts, restored }
    },
  }
}
