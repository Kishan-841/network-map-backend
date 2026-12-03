import { Prisma } from '@prisma/client'
import { prisma } from '../../lib/prisma.js'
import { OPEN_STATUSES } from '../../lib/complaints/map-row.js'

export const complaintsRepository = {
  /**
   * username (lower-cased) → customerId, for usernames that belong to exactly ONE customer.
   * Matching is case-insensitive; a username shared by two customers is ambiguous and left out
   * (the complaint is then skipped, like one whose customer isn't ours).
   */
  async matchCustomers(usernames) {
    const wanted = [...new Set(usernames.map((u) => String(u ?? '').trim().toLowerCase()).filter(Boolean))]
    if (!wanted.length) return new Map()
    const rows = await prisma.$queryRaw`
      SELECT lower("username") AS u, MIN("id") AS id, COUNT(*)::int AS n
      FROM "Customer"
      WHERE lower("username") IN (${Prisma.join(wanted)})
      GROUP BY lower("username")`
    return new Map(rows.filter((r) => r.n === 1).map((r) => [r.u, r.id]))
  },

  /** What the poller needs to diff a fresh row against the stored one. */
  findByExternalNos: (externalNos) =>
    externalNos.length
      ? prisma.complaint.findMany({
          where: { externalNo: { in: externalNos } },
          select: { id: true, externalNo: true, customerId: true, status: true, assignedTo: true, modifiedAt: true },
        })
      : Promise.resolve([]),

  /**
   * Creates (no `existingId`) or updates a complaint and appends its events, in one transaction.
   * @param {{ existingId?: string, customerId: string, fields: object, events: { kind: string, fromStatus?: string|null,
   *   toStatus?: string|null, fromAssignee?: string|null, toAssignee?: string|null, at: Date }[] }} input
   */
  saveComplaint: ({ existingId, customerId, fields, events }) =>
    prisma.$transaction(async (tx) => {
      const data = { ...fields, customerId }
      const saved = existingId
        ? await tx.complaint.update({ where: { id: existingId }, data })
        : await tx.complaint.create({ data })
      if (events.length) {
        await tx.complaintEvent.createMany({ data: events.map((e) => ({ ...e, complaintId: saved.id })) })
      }
      return saved
    }),

  /** Complaint numbers we still hold as open — the reconcile checks each is still open at the source. */
  listOpenExternalNos: async () =>
    (await prisma.complaint.findMany({ where: { status: { in: OPEN_STATUSES } }, select: { externalNo: true } })).map(
      (r) => r.externalNo,
    ),

  /** Retention: done complaints last changed before `before` go (open ones always stay). */
  deleteClosedBefore: (before) =>
    prisma.complaint.deleteMany({ where: { status: { notIn: OPEN_STATUSES }, modifiedAt: { lt: before } } }),

  /** The remarks timeline as the source shows it now (replaces the stored one). */
  replaceRemarks: (complaintId, remarks, fetchedAt) =>
    prisma.$transaction([
      prisma.complaintRemark.deleteMany({ where: { complaintId } }),
      prisma.complaintRemark.createMany({
        data: remarks.map((r, position) => ({ complaintId, position, kind: r.kind, text: r.text, by: r.by || null, at: r.at ?? null })),
      }),
      prisma.complaint.update({ where: { id: complaintId }, data: { remarksFetchedAt: fetchedAt } }),
    ]),

  // ── Reads for the API (scope comes in as a `where` built by the service) ──

  /** One page of the list, with the customer and their building (zone) for the row. */
  listPage: ({ where, orderBy, skip, take }) =>
    prisma.complaint.findMany({
      where,
      orderBy,
      skip,
      take,
      include: {
        customer: {
          select: {
            id: true, name: true, username: true, mobile: true,
            wing: { select: { id: true, name: true } },
            building: { select: { id: true, buildingName: true, zone: { select: { id: true, name: true } } } },
          },
        },
      },
    }),

  count: (where) => prisma.complaint.count({ where }),

  /** `{ [status]: n }` for a filtered set — one grouped query. */
  countByStatus: async (where) => {
    const groups = await prisma.complaint.groupBy({ by: ['status'], where, _count: { _all: true } })
    return Object.fromEntries(groups.map((g) => [g.status, g._count._all]))
  },

  /** The complaint types present in a set, for the filter. */
  distinctTypes: async (where) =>
    (await prisma.complaint.findMany({ where: { ...where, type: { not: null } }, distinct: ['type'], select: { type: true }, orderBy: { type: 'asc' } }))
      .map((r) => r.type),

  /** One complaint for its page: customer, building (with location), events newest first, remarks in order. */
  findDetail: (id) =>
    prisma.complaint.findUnique({
      where: { id },
      include: {
        customer: {
          select: {
            id: true, name: true, username: true, mobile: true, buildingId: true, connState: true, connCheckedAt: true,
            networkZone: true, // the read rule of a customer with no building (spec 2026-12-03)
            wing: { select: { id: true, name: true } },
            // The read-rule fields come along so the service checks scope without loading the building.
            building: {
              select: {
                id: true, buildingName: true, latitude: true, longitude: true, zone: { select: { id: true, name: true } },
                zoneId: true, createdById: true, source: true, permissionApproval: true,
              },
            },
          },
        },
        events: { orderBy: { at: 'desc' } },
        remarks: { orderBy: { position: 'asc' } },
      },
    }),

  getSyncState: (id) => prisma.complaintSyncState.findUnique({ where: { id } }),

  saveSyncState: (id, data) =>
    prisma.complaintSyncState.upsert({ where: { id }, create: { id, ...data }, update: data }),
}
