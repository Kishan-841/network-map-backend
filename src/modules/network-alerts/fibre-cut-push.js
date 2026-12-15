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
/** A "new alert" push only for alerts we first saw this recently — so the deploy never pushes everything already open. */
export const FRESH_FOR_MS = 30 * 60_000

export function durationText(ms) {
  const min = Math.floor(ms / 60_000)
  if (min < 1) return '<1 m'
  const h = Math.floor(min / 60)
  const m = min % 60
  if (!h) return `${m} m`
  return m ? `${h} h ${m} m` : `${h} h`
}

/**
 * Which incidents need which push now (pure):
 * - fresh: any alert, open, first seen within FRESH_FOR_MS, not yet told to its zone's technicians (spec
 *   2026-12-15-network-alerts-push-all);
 * - cuts: fibre, open ≥ CUT_AFTER_MS, opened within STALE_AFTER_MS, not yet pushed (admins; spec 2026-12-04);
 * - restored: resolved, and someone was told it opened (a cut push or a fresh push), not yet told it cleared.
 */
export function dueNotifications(rows, now) {
  const t = now.getTime()
  const ms = (d) => new Date(d).getTime()
  return {
    fresh: rows.filter(
      (r) => r.state === 'open' && !r.techNotifiedAt && t - ms(r.firstSeenAt) <= FRESH_FOR_MS && t - ms(r.openedAt) <= STALE_AFTER_MS,
    ),
    cuts: rows.filter((r) => {
      const age = t - ms(r.openedAt)
      return r.cause === 'fiber' && r.state === 'open' && !r.notifiedAt && age >= CUT_AFTER_MS && age <= STALE_AFTER_MS
    }),
    restored: rows.filter((r) => r.state === 'resolved' && (r.notifiedAt || r.techNotifiedAt) && !r.restoredNotifiedAt),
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

/** What a new alert is called on a phone. */
export function alertLabel(i) {
  if (i.kind === 'olt_outage') return 'OLT down'
  if (i.cause === 'fiber') return 'Fibre alert'
  if (i.cause === 'power') return 'Power outage'
  return 'Network alert'
}

export function freshMessage(i, zone) {
  return {
    title: i.customerCount ? `${alertLabel(i)} · ${i.customerCount} customers down` : alertLabel(i),
    body: [where(i), zone ? `Zone ${zone}` : null].filter(Boolean).join(' · '),
    data: { kind: 'network-alert', id: i.id },
  }
}

export function restoredMessage(i) {
  const ms = new Date(i.resolvedAt ?? i.lastSeenAt).getTime() - new Date(i.openedAt).getTime()
  const title = i.cause === 'fiber' && i.notifiedAt ? 'Fibre restored' : 'Alert cleared'
  return { title, body: `${where(i)} · back after ${durationText(ms)}`, data: { kind: 'network-alert', id: i.id } }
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
  /**
   * `admins`: every active ADMIN; `techs`: active TECHNICIAN / AREA_HEAD users holding one of `zones` (names).
   * Returns true when Expo took at least one, false when all were refused (retry next pass), 'none' when nobody is
   * on the list (nothing to retry).
   */
  async function send(msg, zones, { admins = true, techs = true } = {}) {
    const who = [
      ...(admins ? [{ role: 'ADMIN' }] : []),
      ...(techs && zones.length ? [{ role: { in: ['TECHNICIAN', 'AREA_HEAD'] }, assignedZones: { some: { name: { in: zones } } } }] : []),
    ]
    if (!who.length) return 'none'
    const tokens = await prisma.staffPushToken.findMany({
      where: { user: { isActive: true, ...(only ? { id: { in: only } } : {}), OR: who } },
      select: { token: true },
    })
    // One message per device, even if a token were listed twice.
    const unique = [...new Set(tokens.map((t) => t.token))]
    if (!unique.length) return 'none'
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
            {
              OR: [
                { state: 'open', cause: 'fiber', notifiedAt: null },
                { state: 'open', techNotifiedAt: null, firstSeenAt: { gte: new Date(t.getTime() - FRESH_FOR_MS) } },
                { state: 'resolved', restoredNotifiedAt: null, OR: [{ notifiedAt: { not: null } }, { techNotifiedAt: { not: null } }] },
              ],
            },
          ],
        },
      })
      const due = dueNotifications(rows, t)
      const link = await linker([...due.fresh, ...due.cuts, ...due.restored])
      let fresh = 0
      let cuts = 0
      let restored = 0
      // New alerts first: the zone's technicians and area heads hear at once (admins keep the 10-min cut rule).
      for (const i of due.fresh) {
        const sent = await send(freshMessage(i, await zoneOf(i)), link(i).zones, { admins: false })
        if (sent) {
          await prisma.oltIncident.update({ where: { id: i.id }, data: { techNotifiedAt: t } })
          i.techNotifiedAt = t
          if (sent === true) fresh++
        }
      }
      for (const i of due.cuts) {
        // Technicians already told by the "new alert" push are not told again.
        if ((await send(cutMessage(i, await zoneOf(i)), link(i).zones, { techs: !i.techNotifiedAt })) === true) {
          await prisma.oltIncident.update({ where: { id: i.id }, data: { notifiedAt: t } })
          cuts++
        }
      }
      for (const i of due.restored) {
        // Admins heard only of fibre cuts; technicians of anything they were told about.
        const sent = await send(restoredMessage(i), link(i).zones, { admins: !!i.notifiedAt })
        if (sent) {
          await prisma.oltIncident.update({ where: { id: i.id }, data: { restoredNotifiedAt: t } })
          if (sent === true) restored++
        }
      }
      return { fresh, cuts, restored }
    },
  }
}
