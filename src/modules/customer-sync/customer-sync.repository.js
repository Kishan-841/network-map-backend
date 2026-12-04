import { prisma } from '../../lib/prisma.js'
import { MERGE_FIELDS } from '../../lib/customers.js'
import { customerRepository } from '../customers/customer.repository.js'

const WRITE_CHUNK = 1000
const UPDATE_CHUNK = 200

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

  /**
   * Server start: QUEUED runs of the old kinds (one zone, or a preview) are failed — the job now runs every run as a
   * whole live pull with deletes (spec 2026-12-03; final review #5).
   */
  failLegacyQueued: async (message) => {
    const res = await prisma.customerSyncRun.updateMany({
      where: { status: 'QUEUED', OR: [{ zoneName: { not: '*' } }, { dryRun: true }] },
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

  /** A whole pull is RUNNING now (the 15-minute activations read waits for it). */
  hasRunningPull: async () => (await prisma.customerSyncRun.count({ where: { status: 'RUNNING' } })) > 0,

  listBuildingsForLookup: () => customerRepository.listBuildingsForLookup(),

  /** After the pull's writes and deletes: customers may now sit in buildings the kept scope list doesn't name. */
  forgetScopeCache: () => customerRepository.forgetScopeCache(),

  // ── The whole-Synnefo pull (run-all-fetch.js, spec 2026-12-03) ──

  /** Every customer with a username: what a pull compares against (the merge fields + building). */
  listCustomersForSync: () =>
    prisma.customer.findMany({
      where: { username: { not: null } },
      select: { id: true, buildingId: true, ...Object.fromEntries(MERGE_FIELDS.map((f) => [f, true])) },
    }),

  /** Inserts in chunks; a username taken meanwhile is skipped. Returns how many were written. */
  createCustomers: async (rows) => {
    let count = 0
    for (let i = 0; i < rows.length; i += WRITE_CHUNK) {
      const res = await prisma.customer.createMany({ data: rows.slice(i, i + WRITE_CHUNK), skipDuplicates: true })
      count += res.count
    }
    return count
  },

  /** `[{ id, data }]` → one transaction per chunk. Returns how many rows changed. */
  updateCustomers: async (updates) => {
    let count = 0
    for (let i = 0; i < updates.length; i += UPDATE_CHUNK) {
      const chunk = updates.slice(i, i + UPDATE_CHUNK)
      const res = await prisma.$transaction(chunk.map(({ id, data }) => prisma.customer.updateMany({ where: { id }, data })))
      count += res.reduce((sum, r) => sum + r.count, 0)
    }
    return count
  },

  /** `[{ id, buildingId }]` — only where the customer still has none (a hand-picked building set meanwhile wins). */
  setBuildingsIfNone: async (rows) => {
    let count = 0
    for (let i = 0; i < rows.length; i += UPDATE_CHUNK) {
      const chunk = rows.slice(i, i + UPDATE_CHUNK)
      const res = await prisma.$transaction(
        chunk.map(({ id, buildingId }) => prisma.customer.updateMany({ where: { id, buildingId: null }, data: { buildingId } })),
      )
      count += res.reduce((sum, r) => sum + r.count, 0)
    }
    return count
  },

  /** Id + username of every customer inside `where` — the delete step's candidates. */
  listForDelete: (where = {}) => prisma.customer.findMany({ where, select: { id: true, username: true } }),

  /** Deletes by id in chunks (complaints cascade). Returns how many went. */
  deleteCustomers: async (ids) => {
    let count = 0
    for (let i = 0; i < ids.length; i += WRITE_CHUNK) {
      const res = await prisma.customer.deleteMany({ where: { id: { in: ids.slice(i, i + WRITE_CHUNK) } } })
      count += res.count
    }
    return count
  },
}
