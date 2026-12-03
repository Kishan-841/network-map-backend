import { prisma } from '../../lib/prisma.js'
import { foldBuildingName } from '../../lib/customers.js'
import { customerRepository } from '../customers/customer.repository.js'

const ci = (value) => ({ equals: value, mode: 'insensitive' })

export const customerSyncRepository = {
  createRun: ({ zoneName, dryRun, startedById }) =>
    prisma.customerSyncRun.create({
      data: { zoneName, dryRun: Boolean(dryRun), status: 'QUEUED', startedById: startedById ?? null },
    }),

  /** A QUEUED or RUNNING run for the same zone (case-insensitive) and dryRun. */
  findOpenRun: (zoneName, dryRun) =>
    prisma.customerSyncRun.findFirst({
      where: { zoneName: ci(zoneName), dryRun: Boolean(dryRun), status: { in: ['QUEUED', 'RUNNING'] } },
      orderBy: { createdAt: 'asc' },
    }),

  nextQueued: () =>
    prisma.customerSyncRun.findFirst({ where: { status: 'QUEUED' }, orderBy: { createdAt: 'asc' } }),

  updateRun: (id, data) => prisma.customerSyncRun.update({ where: { id }, data }),

  findRun: (id) => prisma.customerSyncRun.findUnique({ where: { id } }),

  /** Newest first; the (large) report is left out of the list. */
  listRuns: (limit = 50) =>
    prisma.customerSyncRun.findMany({
      orderBy: { createdAt: 'desc' },
      take: limit,
      omit: { report: true },
    }),

  /** Server start: nothing is really running, so RUNNING rows are marked FAILED. */
  /** Queued runs that will not start (e.g. Synnefo login failed). */
  failQueued: async (message) => {
    const res = await prisma.customerSyncRun.updateMany({
      where: { status: 'QUEUED' },
      data: { status: 'FAILED', error: message, finishedAt: new Date() },
    })
    return res.count
  },

  failRunning: async (message) => {
    const res = await prisma.customerSyncRun.updateMany({
      where: { status: 'RUNNING' },
      data: { status: 'FAILED', error: message, finishedAt: new Date() },
    })
    return res.count
  },

  /**
   * Zone choices for the fetch screen: our Zone rows (with building counts)
   * plus every distinct Customer.networkZone (with customer counts), merged by
   * folded name. The Zone's spelling wins when both exist.
   */
  zonePicker: async () => {
    const [zones, grouped] = await Promise.all([
      prisma.zone.findMany({ select: { name: true, _count: { select: { buildings: true } } } }),
      prisma.customer.groupBy({ by: ['networkZone'], _count: { _all: true }, where: { networkZone: { not: null } } }),
    ])
    const byKey = new Map()
    for (const z of zones) {
      const key = foldBuildingName(z.name)
      if (!key) continue
      byKey.set(key, { name: z.name, buildingCount: z._count.buildings, customerCount: 0 })
    }
    for (const g of grouped) {
      const key = foldBuildingName(g.networkZone)
      if (!key) continue
      const entry = byKey.get(key)
      if (entry) entry.customerCount += g._count._all
      else byKey.set(key, { name: g.networkZone.trim(), buildingCount: 0, customerCount: g._count._all })
    }
    return [...byKey.values()].sort((a, b) => a.name.toLowerCase().localeCompare(b.name.toLowerCase()))
  },

  /** Latest finished (DONE or FAILED) run per folded zone name, either dryRun. */
  lastRunsByZone: async () => {
    const rows = await prisma.customerSyncRun.findMany({
      where: { status: { in: ['DONE', 'FAILED'] } },
      orderBy: [{ finishedAt: { sort: 'desc', nulls: 'last' } }, { createdAt: 'desc' }],
      omit: { report: true },
    })
    const out = new Map()
    for (const run of rows) {
      const key = foldBuildingName(run.zoneName)
      if (!out.has(key)) out.set(key, run)
    }
    return out
  },

  listUsernames: (usernames) =>
    prisma.customer.findMany({
      where: { username: { in: usernames } },
      select: { username: true, buildingId: true, building: { select: { buildingName: true } } },
    }),

  /** Customers in a Synnefo zone that are not deactivated (status null or Active). */
  listActiveInZone: (zoneName) =>
    prisma.customer.findMany({
      where: {
        networkZone: ci(zoneName),
        OR: [{ status: null }, { status: ci('Active') }],
      },
      select: { id: true, name: true, mobile: true, username: true, building: { select: { buildingName: true } } },
    }),

  listBuildingsForLookup: () => customerRepository.listBuildingsForLookup(),
}
