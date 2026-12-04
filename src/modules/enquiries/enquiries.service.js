import { ApiError } from '../../lib/api-error.js'
import { prisma } from '../../lib/prisma.js'
import { foldBuildingName } from '../../lib/customers.js'
import { ENQUIRY_SYNC_ID } from './enquiry-sync.js'

/**
 * Open Synnefo enquiries for the app (spec 2026-12-02-synnefo-enquiries-design). Enquiries are not
 * customers yet, so their only link to a zone is Synnefo's zone NAME, matched to ours folded (case,
 * spaces, punctuation ignored). Technicians and area heads: their zones; ADMIN: everything, with
 * `zoneKnown: false` on zones the app doesn't have. Other roles: 403.
 */
const ZONE_ROLES = new Set(['TECHNICIAN', 'AREA_HEAD'])
const ROW_SELECT = {
  externalNo: true, stageCode: true, stageText: true, subCategory: true, customerName: true, mobile: true, pinCode: true,
  address: true, building: true, connectionsNeeded: true, zoneName: true, leadSource: true, followUpAt: true,
  lastUpdateAt: true, createdOnAt: true,
}

async function scopeOf(actor) {
  if (actor?.role !== 'ADMIN' && !ZONE_ROLES.has(actor?.role)) throw ApiError.forbidden('Enquiries are for technicians, area heads and admins')
  const ourZones = await prisma.zone.findMany({ select: { id: true, name: true } })
  // A folded name is a match key only when it is non-empty AND belongs to exactly one of our zones
  // (security review, 2 Dec 2026): "--" folds to "" and would match every blank Synnefo zone; two
  // zones folding alike would share each other's enquiries. Those stay with ADMIN only.
  const owners = new Map()
  for (const z of ourZones) {
    const key = foldBuildingName(z.name)
    if (key) owners.set(key, (owners.get(key) ?? 0) + 1)
  }
  const usable = (key) => !!key && owners.get(key) === 1
  const known = new Set([...owners.keys()].filter(usable))
  if (actor.role === 'ADMIN') return { where: {}, known }
  const names = (await prisma.synnefoEnquiry.groupBy({ by: ['zoneName'] })).map((g) => g.zoneName).filter(Boolean)
  const mine = new Set(ourZones.filter((z) => (actor.zoneIds ?? []).includes(z.id)).map((z) => foldBuildingName(z.name)).filter(usable))
  return { where: { zoneName: { in: names.filter((n) => mine.has(foldBuildingName(n))) } }, known }
}

function searchWhere(q) {
  const t = q?.trim()
  if (!t) return null
  const digits = t.replace(/\D/g, '')
  return {
    OR: [
      { customerName: { contains: t, mode: 'insensitive' } },
      { externalNo: { contains: t, mode: 'insensitive' } },
      ...(digits.length >= 4 ? [{ mobile: { contains: digits } }] : []),
    ],
  }
}

export const enquiriesService = {
  async list(actor, { stage, q, page = 1, pageSize = 30 }) {
    const { where: scope, known } = await scopeOf(actor)
    // Open only: closed ones are kept for activations (4 Dec 2026), not listed.
    const filters = [scope, { closedAt: null }, searchWhere(q)].filter(Boolean)
    const base = { AND: filters }
    const where = stage == null ? base : { AND: [...filters, { stageCode: stage }] }
    const [rows, total, byStage, sync] = await Promise.all([
      prisma.synnefoEnquiry.findMany({
        where,
        select: ROW_SELECT,
        orderBy: [{ lastUpdateAt: { sort: 'desc', nulls: 'last' } }, { externalNo: 'desc' }],
        skip: (page - 1) * pageSize,
        take: pageSize,
      }),
      prisma.synnefoEnquiry.count({ where }),
      prisma.synnefoEnquiry.groupBy({ by: ['stageCode', 'stageText'], where: base, _count: { _all: true } }),
      prisma.complaintSyncState.findUnique({ where: { id: ENQUIRY_SYNC_ID }, select: { state: true, lastOkAt: true } }),
    ])
    return {
      rows: rows.map((r) => ({ ...r, zoneKnown: known.has(foldBuildingName(r.zoneName)) })),
      total,
      page,
      pageSize,
      stages: byStage.map((g) => ({ code: g.stageCode, text: g.stageText, count: g._count._all })).sort((a, b) => b.count - a.count),
      sync: sync ?? { state: 'NEVER', lastOkAt: null },
    }
  },

  /**
   * One enquiry for its page (2 Dec 2026), plus the sales names; out of scope reads as not found. A closed one too
   * (`closedAt` set) — an activation links to it (4 Dec 2026).
   */
  async get(actor, externalNo) {
    const { where: scope, known } = await scopeOf(actor)
    const row = await prisma.synnefoEnquiry.findFirst({
      where: { AND: [scope, { externalNo }] },
      select: { ...ROW_SELECT, salesExecutive: true, salesTl: true, closedAt: true },
    })
    if (!row) throw ApiError.notFound('Enquiry not found')
    return { ...row, zoneKnown: known.has(foldBuildingName(row.zoneName)) }
  },

  /** The Today tile: open enquiries in my zones (everything for ADMIN). */
  async count(actor) {
    const { where } = await scopeOf(actor)
    return { open: await prisma.synnefoEnquiry.count({ where: { AND: [where, { closedAt: null }] } }) }
  },
}
