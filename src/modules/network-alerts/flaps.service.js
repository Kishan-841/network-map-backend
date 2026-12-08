import { ApiError } from '../../lib/api-error.js'
import { groupFlaps } from '../../lib/network-alerts/group-flaps.js'
import { linker } from './network-alerts.service.js'

/**
 * Flapping ONUs / MACs for ADMINs (spec docs/superpowers/specs/2026-12-08-olt-flapping-design.md): read live from the OLT
 * portal (nothing stored), kept 60 s per type, grouped per ONU / MAC and linked on the way out with the incidents' rules:
 * the username → our customer → building, zone; the OLT name → the portal's mgmt ip (only when ONE portal OLT has that
 * name) → our OLT (only when ONE of ours has that ip) → POP. A portal failure is a fixed 503 — never the portal's text.
 */
export const FLAPS_TTL_MS = 60_000

export function createFlapsService({ client, now = () => new Date(), ttlMs = FLAPS_TTL_MS } = {}) {
  const cache = new Map() // type → { at, promise }

  async function fromPortal(type) {
    const [rows, olts] = await Promise.all([client.listFlaps(type), client.listOlts()])
    const ipsByName = new Map()
    for (const o of olts) {
      const name = String(o.name ?? '').trim()
      if (name) ipsByName.set(name, [...(ipsByName.get(name) ?? []), o.mgmtIp])
    }
    const ipOf = (name) => {
      const ips = ipsByName.get(String(name ?? '').trim()) ?? []
      return ips.length === 1 ? (ips[0] ?? null) : null
    }
    return { fetchedAt: now().toISOString(), groups: groupFlaps(type, rows).map((g) => ({ ...g, oltIp: ipOf(g.oltName) })) }
  }

  function portal(type) {
    const t = now().getTime()
    const hit = cache.get(type)
    if (hit && t - hit.at < ttlMs) return hit.promise
    const promise = fromPortal(type)
    cache.set(type, { at: t, promise })
    promise.catch(() => cache.delete(type)) // a failure is not kept: the next open asks again
    return promise
  }

  return {
    async list(actor, { type = 'onu' } = {}) {
      if (actor?.role !== 'ADMIN') throw ApiError.forbidden('Network alerts are for admins')
      let data
      try {
        data = await portal(type)
      } catch {
        throw ApiError.serviceUnavailable('OLT portal not reachable — try again')
      }
      const link = await linker(data.groups.map((g) => ({ customerUsernames: g.username ? [g.username] : [], oltIp: g.oltIp })))
      const rows = data.groups.map((g) => {
        const { oltIp, ...group } = g
        const l = link({ customerUsernames: g.username ? [g.username] : [], oltIp })
        const c = l.matched[0] ?? null
        const b = c?.building ?? null
        return {
          ...group,
          customer: c ? { id: c.id, name: c.name, username: c.username, mobile: c.mobile } : null,
          building: b ? { id: b.id, name: b.buildingName, zone: b.zone?.name ?? null } : null,
          wing: c?.wing?.name ?? null,
          olt: l.olt ? { id: l.olt.id, name: l.olt.name } : null,
          pop: l.pop ? { id: l.pop.id, name: l.pop.name } : null,
          zones: l.zones,
        }
      })
      return { type, fetchedAt: data.fetchedAt, rows }
    },
  }
}
