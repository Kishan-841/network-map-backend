import { prisma } from '../../lib/prisma.js'

/**
 * Links OLT incidents to our data when read (spec 2026-12-04-olt-network-alerts-design): customers by username →
 * building, wing, zone; our OLT by ip (exactly one) → its POP; zones = the POP's, else the customers' buildings', else
 * Synnefo's zone on the customer. Its own file so the push (fibre-cut-push.js) uses the same zones as the list
 * (spec 2026-12-14-network-alerts-technicians) without an import cycle.
 */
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
