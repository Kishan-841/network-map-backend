import { cachedFor } from '../../lib/ttl-cache.js'
import { prisma } from '../../lib/prisma.js'
import { NO_CONNECTION } from '../../lib/olt-optical.js'

const SCOPE_CACHE_MS = Number(process.env.SCOPE_CACHE_MS ?? 30_000)

/**
 * After a write that can change which buildings have customers, forget the 30-s scoped-buildings list (final review
 * #6): a customer put under a building that had none would otherwise vanish from every list until it expired.
 */
async function forgetScopeAfter(write) {
  const out = await write
  customerRepository.listBuildingsWithCustomers.invalidate()
  return out
}

export const customerRepository = {
  listByBuilding: (buildingId) =>
    prisma.customer.findMany({
      where: { buildingId },
      orderBy: { createdAt: 'asc' },
      include: { wing: { select: { id: true, name: true } } },
    }),

  findById: (id) =>
    prisma.customer.findUnique({ where: { id }, include: { wing: { select: { id: true, name: true } } } }),

  /** One customer with the building fields its page shows and its read rule needs — no full building load. */
  findWithBuilding: (id) =>
    prisma.customer.findUnique({
      where: { id },
      include: {
        wing: { select: { id: true, name: true } },
        building: {
          select: { id: true, buildingName: true, latitude: true, longitude: true, zoneId: true, createdById: true, source: true, permissionApproval: true },
        },
      },
    }),

  /** Customers by Synnefo username, with the building fields the read rule needs (sales-dashboard links). */
  findManyWithBuilding: (usernames) =>
    prisma.customer.findMany({
      where: { username: { in: usernames } },
      select: {
        id: true,
        username: true,
        buildingId: true,
        networkZone: true,
        building: { select: { id: true, buildingName: true, zoneId: true, createdById: true, source: true, permissionApproval: true } },
      },
    }),

  /** A building's read-rule fields only (for "put this customer under it"). */
  findBuildingForScope: (id) =>
    prisma.building.findUnique({
      where: { id },
      select: { id: true, buildingName: true, zoneId: true, createdById: true, source: true, permissionApproval: true },
    }),

  /** The building's located wings, for the wing picker and the list's grouping. */
  listWings: (buildingId) =>
    prisma.buildingWing.findMany({
      where: { buildingId },
      select: { id: true, name: true },
      orderBy: { name: 'asc' },
    }),

  findWing: (id) =>
    prisma.buildingWing.findUnique({ where: { id }, select: { id: true, name: true, buildingId: true } }),

  findByUsername: (username) => prisma.customer.findFirst({ where: { username } }),

  findByBuildingAndMobile: (buildingId, mobile) =>
    prisma.customer.findFirst({ where: { buildingId, mobile } }),

  create: (data) => forgetScopeAfter(prisma.customer.create({ data })),

  // Only a building change alters which buildings have customers (status refreshes write here all day).
  update: (id, data) => {
    const write = prisma.customer.update({ where: { id }, data })
    return 'buildingId' in data ? forgetScopeAfter(write) : write
  },

  /** entries: [{ id, snapshot }] — one transaction, stamps connCheckedAt. */
  saveConnectionSnapshots: (entries) => {
    if (!entries.length) return Promise.resolve([])
    const connCheckedAt = new Date()
    return prisma.$transaction(
      entries.map(({ id, snapshot }) =>
        prisma.customer.updateMany({ where: { id }, data: { ...snapshot, connCheckedAt } }),
      ),
    )
  },

  /** Customers with a Username, least recently checked first (never checked first),
   *  skipping excludeIds (rows the refresher is backing off from). */
  listForRefresh: (limit, excludeIds = []) =>
    prisma.customer.findMany({
      where: { username: { not: null }, NOT: { username: '' }, ...(excludeIds.length ? { id: { notIn: excludeIds } } : {}) },
      orderBy: [{ connCheckedAt: { sort: 'asc', nulls: 'first' } }, { id: 'asc' }],
      take: limit,
      select: { id: true, username: true },
    }),

  /**
   * Blank-username rows never reach the OLT API: mark up to `limit` of them
   * `no_username` (those not already so) in one write. No token spent.
   */
  markNoUsername: async (limit = 200) => {
    const rows = await prisma.customer.findMany({
      where: {
        AND: [
          { OR: [{ username: null }, { username: '' }] },
          { OR: [{ connState: null }, { connState: { not: 'no_username' } }] },
        ],
      },
      select: { id: true },
      take: limit,
    })
    if (!rows.length) return 0
    const { count } = await prisma.customer.updateMany({
      where: { id: { in: rows.map((r) => r.id) } },
      data: { ...NO_CONNECTION, connState: 'no_username', connCheckedAt: new Date() },
    })
    return count
  },

  remove: (id) => forgetScopeAfter(prisma.customer.delete({ where: { id } })),

  /** Forget the kept scoped-buildings list (after the Synnefo pull writes or deletes customers). */
  forgetScopeCache: () => customerRepository.listBuildingsWithCustomers.invalidate(),

  // ── The all-customers list (spec 2026-10-21) ──

  /**
   * Every building that has a customer, lean: just the fields the building
   * read rule needs (readScope + isVisibleBuilding) and the names the list's
   * pickers show. One query; the scope is applied in memory by the service.
   */
  // Read on every complaints/customers request and the badge (every minute per user): shared for
  // SCOPE_CACHE_MS (30 s; 0 in tests). Each caller still filters it by their own read rule.
  listBuildingsWithCustomers: cachedFor(() =>
    prisma.building.findMany({
      where: { customers: { some: {} } },
      select: {
        id: true,
        buildingName: true,
        zoneId: true,
        createdById: true,
        source: true,
        permissionApproval: true,
        zone: { select: { id: true, name: true } },
      },
      orderBy: [{ buildingName: 'asc' }, { id: 'asc' }],
    }),
    SCOPE_CACHE_MS,
    Date.now,
    // Re-read the moment any building changes (zone, approval, owner, added, deleted).
    async () => {
      const r = await prisma.building.aggregate({ _max: { updatedAt: true }, _count: { _all: true } })
      return `${r._max.updatedAt?.getTime() ?? 0}:${r._count._all}`
    },
  ),

  /** One page (or the export's first `take`) of the filtered list. */
  listPage: ({ where, orderBy, skip, take }) =>
    prisma.customer.findMany({
      where,
      orderBy,
      skip,
      take,
      include: {
        building: { select: { id: true, buildingName: true, zone: { select: { id: true, name: true } } } },
        wing: { select: { id: true, name: true } },
      },
    }),

  count: (where) => prisma.customer.count({ where }),

  /** `{ [connState]: n }` for the filtered list — one grouped query. */
  countByConnState: async (where) => {
    const groups = await prisma.customer.groupBy({ by: ['connState'], where, _count: { _all: true } })
    return Object.fromEntries(groups.map((g) => [g.connState, g._count._all]))
  },

  /** `{ [connState]: n }` of the customers stored on one OLT + PON inside the reader's scope — one grouped query. */
  countSamePon: async ({ olt, pon, scopeWhere }) => {
    const groups = await prisma.customer.groupBy({
      by: ['connState'],
      where: { AND: [scopeWhere, { connOlt: olt, connPon: pon }] },
      _count: { _all: true },
    })
    return Object.fromEntries(groups.map((g) => [g.connState, g._count._all]))
  },

  /** Distinct non-empty values of one text column, sorted. */
  distinctValues: async (field, where) => {
    const groups = await prisma.customer.groupBy({
      by: [field],
      where: { AND: [where, { [field]: { not: null } }, { NOT: { [field]: '' } }] },
      orderBy: { [field]: 'asc' },
    })
    return groups.map((g) => g[field])
  },

  /** Located wings of many buildings, as `Map<buildingId, wings[]>`, for the import. */
  listWingsForBuildings: async (buildingIds) => {
    const rows = await prisma.buildingWing.findMany({
      where: { buildingId: { in: buildingIds } },
      select: { id: true, name: true, buildingId: true },
      orderBy: { name: 'asc' },
    })
    const byBuilding = new Map(buildingIds.map((id) => [id, []]))
    for (const row of rows) byBuilding.get(row.buildingId)?.push({ id: row.id, name: row.name })
    return byBuilding
  },

  /** Every customer, for the ADMIN backup workbook (building + wing names, the upload's columns). */
  listForExport: () =>
    prisma.customer.findMany({
      orderBy: [{ building: { buildingName: 'asc' } }, { name: 'asc' }],
      include: { wing: { select: { name: true } }, building: { select: { buildingName: true } } },
    }),

  /** Every stored customer of these buildings, with the names the import report shows. */
  listForImport: (buildingIds) =>
    prisma.customer.findMany({
      where: { buildingId: { in: buildingIds } },
      orderBy: { createdAt: 'asc' },
      include: {
        wing: { select: { id: true, name: true } },
        building: { select: { buildingName: true } },
      },
    }),

  /** Stored customers holding any of these Usernames, in any building. */
  listByUsernames: (usernames) =>
    usernames.length
      ? prisma.customer.findMany({
          where: { username: { in: usernames } },
          orderBy: { createdAt: 'asc' },
          include: {
            wing: { select: { id: true, name: true } },
            building: { select: { buildingName: true } },
          },
        })
      : Promise.resolve([]),

  /**
   * The import's writes, all or nothing: one `createMany` (explicit
   * `updatedAt`, as above) and one `update` per changed customer.
   */
  applyImport: ({ creates, updates }) => {
    const now = new Date()
    const ops = []
    if (creates.length) {
      ops.push(prisma.customer.createMany({ data: creates.map((row) => ({ ...row, updatedAt: now })) }))
    }
    for (const { id, data } of updates) ops.push(prisma.customer.update({ where: { id }, data }))
    return ops.length ? forgetScopeAfter(prisma.$transaction(ops)) : Promise.resolve([])
  },

  /** Lean existence lookups — a building row carries a lot we do not need. */
  findBuildingIds: async (ids) => {
    const rows = await prisma.building.findMany({ where: { id: { in: ids } }, select: { id: true } })
    return rows.map((row) => row.id)
  },

  /**
   * Every building, lean, for the import's name matching. The matching folds
   * punctuation away ("Vardhaman Vatika, Phase 1" == "vardhaman vatika phase1"),
   * which SQL cannot express, so the comparison happens in
   * `src/lib/customers.js` — ~1.7k small rows, one query.
   */
  listBuildingsForLookup: () =>
    prisma.building.findMany({
      select: {
        id: true,
        buildingName: true,
        formattedAddress: true,
        zone: { select: { name: true } },
      },
      orderBy: { buildingName: 'asc' },
    }),
}
