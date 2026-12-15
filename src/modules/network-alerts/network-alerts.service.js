import { ApiError } from '../../lib/api-error.js'
import { prisma } from '../../lib/prisma.js'
import { CUT_AFTER_MS, STALE_AFTER_MS } from './fibre-cut-push.js'
import { NETWORK_ALERTS_SYNC_ID } from './network-alerts-sync.js'
import { linker } from './incident-link.js'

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

export { linker }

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
  /**
   * Who sees which alert (spec 2026-12-14-network-alerts-technicians): ADMIN every one → null; a TECHNICIAN or AREA_HEAD
   * those with one of their zones → the set of their zone names (empty = none); anyone else 403.
   */
  async function zonesOf(actor) {
    if (actor?.role === 'ADMIN') return null
    if (actor?.role !== 'TECHNICIAN' && actor?.role !== 'AREA_HEAD') throw ApiError.forbidden('Network alerts are for admins, area heads and technicians')
    const ids = actor.zoneIds ?? []
    const zones = ids.length ? await prisma.zone.findMany({ where: { id: { in: ids } }, select: { name: true } }) : []
    return new Set(zones.map((z) => z.name))
  }
  const sees = (mine, link) => mine == null || link.zones.some((z) => mine.has(z))

  /** Open counts over what this viewer sees; the fibre-cut rule is the push's (open ≥ 10 min, pushed or under a day old). */
  async function scopedCounts(mine, t) {
    const open = await prisma.oltIncident.findMany({ where: { state: 'open' } })
    const link = await linker(open)
    const rows = open.filter((r) => sees(mine, link(r)))
    const of = (cause) => rows.filter((r) => r.cause === cause).length
    const cut = (r) =>
      r.cause === 'fiber' &&
      r.openedAt.getTime() <= t.getTime() - CUT_AFTER_MS &&
      (r.notifiedAt != null || r.openedAt.getTime() >= t.getTime() - STALE_AFTER_MS)
    return {
      open: { fiber: of('fiber'), power: of('power'), unknown: of('unknown'), oltDown: rows.filter((r) => r.kind === 'olt_outage').length, all: rows.length },
      fiberCutsNow: rows.filter(cut).length,
    }
  }

  // ADMIN: counted in the database, as before.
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
      const mine = await zonesOf(actor)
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
        if (!sees(mine, l)) continue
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
        counts: mine == null ? await counts(t) : await scopedCounts(mine, t),
        total: kept.length,
        page,
        pageSize,
        rows: kept.slice((page - 1) * pageSize, page * pageSize),
      }
    },

    async get(actor, id) {
      const mine = await zonesOf(actor)
      const r = await prisma.oltIncident.findUnique({ where: { id } })
      if (!r) throw ApiError.notFound('Alert not found')
      const t = now()
      const l = (await linker([r]))(r)
      // Outside their zones reads as not there (house rule: out of scope = 404).
      if (!sees(mine, l)) throw ApiError.notFound('Alert not found')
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
      const mine = await zonesOf(actor)
      const t = now()
      const c = mine == null ? await counts(t) : await scopedCounts(mine, t)
      // `open`: every open alert they can see — the Menu badge (spec 2026-12-15-network-alerts-push-all).
      return { fiberCutsNow: c.fiberCutsNow, open: c.open.all }
    },
  }
}
