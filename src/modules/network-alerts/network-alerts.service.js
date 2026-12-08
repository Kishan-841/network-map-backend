import { ApiError } from '../../lib/api-error.js'
import { prisma } from '../../lib/prisma.js'
import { CUT_AFTER_MS, STALE_AFTER_MS } from './fibre-cut-push.js'
import { NETWORK_ALERTS_SYNC_ID } from './network-alerts-sync.js'

/**
 * Network alerts for ADMINs (spec docs/superpowers/specs/2026-12-04-olt-network-alerts-design.md). Every incident
 * is linked when READ, never stored linked:
 * - customers by username (lowercased; the portal's list) → their building, wing, zone;
 * - our OLT by `Olt.ipAddress === oltIp`, only when exactly ONE of ours has that ip (two = ambiguous = none) → its POP;
 * - zones: the POP's zones, else the zones of the customers' buildings, else Synnefo's zone on the customer.
 * Open incidents are few (~25) and a day's resolved ones ~150, so a period is linked whole, then filtered and paged.
 */
const IST_MS = 330 * 60_000
const istDay = (d) => new Date(d.getTime() + IST_MS).toISOString().slice(0, 10)
const istDayStart = (day) => new Date(Date.parse(`${day}T00:00:00Z`) - IST_MS)

const CUSTOMER_SELECT = {
  id: true,
  name: true,
  username: true,
  mobile: true,
  networkZone: true,
  wing: { select: { name: true } },
  building: { select: { id: true, buildingName: true, latitude: true, longitude: true, zone: { select: { name: true } } } },
}

export async function linker(rows) {
  const usernames = [...new Set(rows.flatMap((r) => r.customerUsernames))]
  const ips = [...new Set(rows.map((r) => r.oltIp).filter(Boolean))]
  const [customers, olts] = await Promise.all([
    usernames.length ? prisma.customer.findMany({ where: { username: { in: usernames, mode: 'insensitive' } }, select: CUSTOMER_SELECT }) : [],
    ips.length
      ? prisma.olt.findMany({
          where: { ipAddress: { in: ips } },
          select: { id: true, name: true, ipAddress: true, pop: { select: { id: true, name: true, latitude: true, longitude: true, zones: { select: { name: true } } } } },
        })
      : [],
  ])
  const byUser = new Map(customers.map((c) => [String(c.username).toLowerCase(), c]))
  const byIp = new Map()
  for (const o of olts) byIp.set(o.ipAddress, [...(byIp.get(o.ipAddress) ?? []), o])

  return (r) => {
    const matched = r.customerUsernames.map((u) => byUser.get(u)).filter(Boolean)
    const unmatched = r.customerUsernames.filter((u) => !byUser.has(u))
    const candidates = r.oltIp ? (byIp.get(r.oltIp) ?? []) : []
    const olt = candidates.length === 1 ? candidates[0] : null
    const tally = new Map()
    for (const c of matched) {
      const b = c.building
      if (!b) continue
      const t = tally.get(b.id) ?? { id: b.id, name: b.buildingName, lat: b.latitude, lng: b.longitude, zone: b.zone?.name ?? null, count: 0 }
      t.count++
      tally.set(b.id, t)
    }
    const buildings = [...tally.values()].sort((a, b) => b.count - a.count || a.name.localeCompare(b.name))
    const distinct = (xs) => [...new Set(xs.filter(Boolean))].sort()
    const popZones = distinct(olt?.pop.zones.map((z) => z.name) ?? [])
    const buildingZones = distinct(buildings.map((b) => b.zone))
    const zones = popZones.length ? popZones : buildingZones.length ? buildingZones : distinct(matched.map((c) => c.networkZone))
    return { matched, unmatched, olt, pop: olt?.pop ?? null, buildings, zones }
  }
}

function rowOf(r, link, now) {
  const end = r.resolvedAt ?? now
  return {
    id: r.id,
    externalId: r.externalId,
    kind: r.kind,
    cause: r.cause,
    state: r.state,
    oltName: r.oltName,
    pon: r.pon,
    onuCount: r.onuCount,
    customerCount: r.customerCount,
    matchedCustomers: link.matched.length,
    openedAt: r.openedAt,
    resolvedAt: r.resolvedAt,
    minutesOpen: Math.max(0, Math.floor((end.getTime() - r.openedAt.getTime()) / 60_000)),
    short: r.state === 'resolved' && end.getTime() - r.openedAt.getTime() < CUT_AFTER_MS,
    pop: link.pop ? { id: link.pop.id, name: link.pop.name } : null,
    zones: link.zones,
    topBuildings: link.buildings.slice(0, 3).map((b) => ({ id: b.id, name: b.name, count: b.count })),
    distMinM: r.distMinM,
    distMaxM: r.distMaxM,
    message: r.message,
  }
}

const haystack = (r, link) =>
  [r.oltName, r.pon, r.message, link.pop?.name, ...link.zones, ...link.buildings.map((b) => b.name), ...r.customerUsernames].filter(Boolean).join('\n').toLowerCase()

export function createNetworkAlertsService({ client, now = () => new Date() } = {}) {
  const assertAdmin = (actor) => {
    if (actor?.role !== 'ADMIN') throw ApiError.forbidden('Network alerts are for admins')
  }

  async function counts(t) {
    const open = await prisma.oltIncident.groupBy({ by: ['cause'], where: { state: 'open' }, _count: { _all: true } })
    const by = Object.fromEntries(open.map((g) => [g.cause, g._count._all]))
    const oltDown = await prisma.oltIncident.count({ where: { state: 'open', kind: 'olt_outage' } })
    const fiberCutsNow = await prisma.oltIncident.count({
      // The push rule: open ≥ 10 min, opened within the last day.
      // Open ≥ 10 min and either pushed (stays counted until it ends) or fresh enough to be pushed — same as the push.
      where: {
        state: 'open',
        cause: 'fiber',
        openedAt: { lte: new Date(t.getTime() - CUT_AFTER_MS) },
        OR: [{ notifiedAt: { not: null } }, { openedAt: { gte: new Date(t.getTime() - STALE_AFTER_MS) } }],
      },
    })
    return {
      open: { fiber: by.fiber ?? 0, power: by.power ?? 0, unknown: by.unknown ?? 0, oltDown, all: open.reduce((s, g) => s + g._count._all, 0) },
      fiberCutsNow,
    }
  }

  return {
    async list(actor, { state = 'open', cause, kind, zone, q, day, page = 1, pageSize = 30 } = {}) {
      assertAdmin(actor)
      const t = now()
      let where = { state: 'open' }
      let period = null
      if (state === 'resolved') {
        const d = day ?? istDay(t)
        const from = istDayStart(d)
        where = { state: 'resolved', resolvedAt: { gte: from, lt: new Date(from.getTime() + 86_400_000) } }
        period = d
      }
      const all = await prisma.oltIncident.findMany({
        where,
        orderBy: state === 'resolved' ? [{ resolvedAt: 'desc' }, { externalId: 'desc' }] : [{ openedAt: 'desc' }, { externalId: 'desc' }],
      })
      const link = await linker(all)
      const needle = q?.toLowerCase()
      const kept = []
      for (const r of all) {
        const l = link(r)
        if (cause && r.cause !== cause) continue
        if (kind && r.kind !== kind) continue
        if (zone && !l.zones.includes(zone)) continue
        if (needle && !haystack(r, l).includes(needle)) continue
        kept.push(rowOf(r, l, t))
      }
      // Fibre first on every page (a stable sort keeps the date order within each group).
      kept.sort((a, b) => Number(b.cause === 'fiber') - Number(a.cause === 'fiber'))
      const sync = await prisma.complaintSyncState.findUnique({ where: { id: NETWORK_ALERTS_SYNC_ID } })
      return {
        connected: Boolean(client?.enabled),
        lastOkAt: sync?.lastOkAt ?? null,
        lastError: sync?.lastError ?? null,
        day: period,
        counts: await counts(t),
        total: kept.length,
        page,
        pageSize,
        rows: kept.slice((page - 1) * pageSize, page * pageSize),
      }
    },

    async get(actor, id) {
      assertAdmin(actor)
      const r = await prisma.oltIncident.findUnique({ where: { id } })
      if (!r) throw ApiError.notFound('Alert not found')
      const t = now()
      const l = (await linker([r]))(r)
      const timeline = [{ at: r.openedAt, what: 'Opened' }]
      if (r.notifiedAt) timeline.push({ at: r.notifiedAt, what: 'Fibre-cut alert sent' })
      if (r.resolvedAt) timeline.push({ at: r.resolvedAt, what: 'Resolved' })
      if (r.restoredNotifiedAt) timeline.push({ at: r.restoredNotifiedAt, what: 'Restored alert sent' })
      timeline.sort((a, b) => a.at - b.at)
      return {
        ...rowOf(r, l, t),
        customers: l.matched
          .map((c) => ({
            id: c.id,
            name: c.name,
            username: c.username,
            mobile: c.mobile,
            building: c.building ? { id: c.building.id, name: c.building.buildingName } : null,
            wing: c.wing?.name ?? null,
            zone: c.building?.zone?.name ?? c.networkZone ?? null,
          }))
          .sort((a, b) => (a.building?.name ?? '~').localeCompare(b.building?.name ?? '~') || a.name.localeCompare(b.name)),
        buildings: l.buildings,
        pop: l.pop ? { id: l.pop.id, name: l.pop.name, lat: l.pop.latitude, lng: l.pop.longitude } : null,
        olt: l.olt ? { id: l.olt.id, name: l.olt.name } : null,
        unmatched: l.unmatched,
        timeline,
      }
    },

    async count(actor) {
      assertAdmin(actor)
      return { fiberCutsNow: (await counts(now())).fiberCutsNow }
    },
  }
}
