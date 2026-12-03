import { prisma } from '../../lib/prisma.js'
import { foldBuildingName } from '../../lib/customers.js'
import { readsByZone } from '../../lib/zone-scope-roles.js'
import { userRepository } from '../users/user.repository.js'

/** Roles that read the whole registry, so every building-less customer too. */
const WIDE_READERS = ['ADMIN', 'SUPERVISOR']

const defaultRepo = {
  /** Distinct Synnefo zone names of customers with no building (a few dozen). */
  noBuildingZoneNames: async () => {
    const groups = await prisma.customer.groupBy({ by: ['networkZone'], where: { buildingId: null, networkZone: { not: null } } })
    return groups.map((g) => g.networkZone)
  },
  zonesByIds: (ids) => prisma.zone.findMany({ where: { id: { in: ids } }, select: { id: true, name: true } }),
  assignedZoneIds: (userId) => userRepository.assignedZoneIds(userId),
}

/**
 * Who may read which customer (spec 2026-12-03-synnefo-all-customers) — the ONE rule for customers and complaints.
 *
 * - A customer with a building: that building's read rule (`buildingService.readScope`), as before.
 * - A customer with no building: by its Synnefo zone name (`networkZone`), compared FOLDED (case, spaces, punctuation) with our
 *   Zone names — ADMIN / SUPERVISOR read all of them; zone-scoped roles (SURVEYOR, MANAGER, AREA_HEAD, TECHNICIAN) those in
 *   their assigned zones; everyone else none.
 *
 * `of(actor)` → `{ buildings, where(filter), canRead(customer) }`. `where` is always an explicit allow-list (building ids, exact
 * zone names), never "everything", so a scope check does not rely on anything else.
 */
export function createCustomerScope({ buildingService, customerRepository, repo = defaultRepo }) {
  async function of(actor) {
    const role = actor?.role
    const wide = WIDE_READERS.includes(role)
    const byZone = readsByZone(role)
    const [canReadBuilding, allBuildings, lessNames, zoneIds] = await Promise.all([
      buildingService.readScope(actor),
      customerRepository.listBuildingsWithCustomers(),
      wide || byZone ? repo.noBuildingZoneNames() : [],
      byZone ? (actor.zoneIds ?? repo.assignedZoneIds(actor.id)) : [],
    ])
    const buildings = allBuildings.filter((b) => canReadBuilding(b))
    const myZones = byZone && zoneIds.length ? await repo.zonesByIds(zoneIds) : []
    const myFolded = new Set(myZones.map((z) => foldBuildingName(z.name)).filter(Boolean))

    /** Exact stored zone names whose fold is in `folds`. */
    const namesFor = (folds) => lessNames.filter((n) => folds.has(foldBuildingName(n)))

    /**
     * @param {{ zoneId?: string, buildingId?: string, noBuilding?: boolean }} [filter] narrows, never widens
     * @returns {Promise<object>} Prisma `Customer` where
     */
    async function where({ zoneId, buildingId, noBuilding } = {}) {
      const ids = buildings.filter((b) => (!zoneId || b.zoneId === zoneId) && (!buildingId || b.id === buildingId)).map((b) => b.id)
      const withBuilding = { buildingId: { in: ids } }
      let less = null
      if (!buildingId && (wide || byZone)) {
        if (zoneId) {
          const [zone] = await repo.zonesByIds([zoneId])
          const fold = foldBuildingName(zone?.name)
          if (fold && (wide || myFolded.has(fold))) less = { buildingId: null, networkZone: { in: namesFor(new Set([fold])) } }
        } else if (wide) less = { buildingId: null }
        else if (myFolded.size) less = { buildingId: null, networkZone: { in: namesFor(myFolded) } }
      }
      if (noBuilding) return less ?? { id: { in: [] } }
      return less ? { OR: [withBuilding, less] } : withBuilding
    }

    /** One loaded customer (with `building` when it has one, and `networkZone`). */
    function canRead(customer) {
      if (!customer) return false
      if (customer.buildingId) return Boolean(customer.building) && canReadBuilding(customer.building)
      if (wide) return true
      return byZone && myFolded.has(foldBuildingName(customer.networkZone))
    }

    return { buildings, where, canRead }
  }

  return { of }
}
