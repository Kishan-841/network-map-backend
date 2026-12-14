import { ApiError } from '../../lib/api-error.js'
import { prisma } from '../../lib/prisma.js'
import { nameKey } from '../../lib/synnefo-name.js'
import { istDay } from '../../lib/visit-plan.js'
import { loadSalesPeople, salesScopeIds } from '../../lib/sales-people.js'

/**
 * Cold-call leads (spec 2026-12-11-sales-daily-activities §Backend 3–4): OPEN Synnefo enquiries whose Lead Type is
 * "Sales Team" (owner, 11 Dec 2026), credited to the user whose OPEN Name-in-Synnefo claim matches the enquiry's Sales
 * Executive. Executive: own; TL / SM: their team (+ `userId` to pick one, out of scope → 404); ADMIN: all, unclaimed
 * included. Reads our 15-min copy only — closed enquiries carry `closedAt` and are never listed.
 */
export const COLD_CALL_SOURCE = 'Sales Team'
const STRIP_DAYS = 14
const DAY_MS = 86_400_000
const IST_MS = 330 * 60_000
const ROW_SELECT = {
  externalNo: true, customerName: true, mobile: true, address: true, building: true, stageCode: true, stageText: true,
  subCategory: true, followUpAt: true, createdOnAt: true, lastUpdateAt: true, salesExecutive: true,
}

/** IST calendar day → its [from, to) instants. */
const dayBounds = (day) => {
  const from = new Date(Date.parse(`${day}T00:00:00Z`) - IST_MS)
  return { gte: from, lt: new Date(from.getTime() + DAY_MS) }
}

export function createSalesLeadsService({ now = () => new Date() } = {}) {
  /** Who the actor sees, the credit map, and the base where (open cold-call leads of `userId` or the whole scope). */
  async function scopeOf(actor, userId) {
    if (actor?.role !== 'ADMIN' && !['SALES_EXECUTIVE', 'TEAM_LEADER', 'SALES_MANAGER'].includes(actor?.role)) {
      throw ApiError.forbidden('Cold-call leads are for the sales team and admins')
    }
    const [people, claims] = await Promise.all([
      loadSalesPeople(),
      prisma.synnefoNameClaim.findMany({ where: { validTo: null }, select: { userId: true, nameKey: true } }),
    ])
    const scope = salesScopeIds(actor, people)
    if (userId && ((scope && !scope.has(userId)) || !people.some((p) => p.id === userId))) throw ApiError.notFound('Sales user not found')
    const byId = new Map(people.map((p) => [p.id, p]))
    const ownerOf = new Map(claims.map((c) => [c.nameKey, byId.get(c.userId)]).filter(([, p]) => p))
    const open = { leadSource: COLD_CALL_SOURCE, closedAt: null }
    // Synnefo spells a name many ways ("LEADSVC  bhosale"): match on the folded key, then filter by the raw spellings.
    const names = (await prisma.synnefoEnquiry.findMany({ where: open, distinct: ['salesExecutive'], select: { salesExecutive: true } }))
      .map((x) => x.salesExecutive)
      .filter(Boolean)
    /** Open cold-call leads of these users; null = everything (admin). */
    const of = (ids) => (ids ? { ...open, salesExecutive: { in: names.filter((s) => ids.has(ownerOf.get(nameKey(s))?.id)) } } : open)
    const visible = scope ? people.filter((p) => scope.has(p.id)) : people
    return {
      where: of(userId ? new Set([userId]) : scope),
      teamWhere: of(scope),
      ownerOf,
      people: actor.role === 'SALES_EXECUTIVE' ? [] : visible,
    }
  }

  return {
    async list(actor, { userId, day, stage, q, page = 1, pageSize = 30 } = {}) {
      const { where: base, teamWhere, ownerOf, people } = await scopeOf(actor, userId)
      const today = istDay(now())
      const stripFrom = dayBounds(istDay(new Date(Date.parse(`${today}T00:00:00Z`) - (STRIP_DAYS - 1) * DAY_MS))).gte
      const t = q?.trim()
      const search = t
        ? { OR: [{ customerName: { contains: t, mode: 'insensitive' } }, { externalNo: { contains: t, mode: 'insensitive' } }, ...(t.replace(/\D/g, '').length >= 4 ? [{ mobile: { contains: t.replace(/\D/g, '') } }] : [])] }
        : null
      const dayWhere = { AND: [base, day ? { createdOnAt: dayBounds(day) } : {}, search ?? {}] }
      const where = stage == null ? dayWhere : { AND: [dayWhere, { stageCode: stage }] }
      const [rows, total, stages, recent, perPerson] = await Promise.all([
        prisma.synnefoEnquiry.findMany({
          where,
          select: ROW_SELECT,
          orderBy: [{ createdOnAt: { sort: 'desc', nulls: 'last' } }, { externalNo: 'desc' }],
          skip: (page - 1) * pageSize,
          take: pageSize,
        }),
        prisma.synnefoEnquiry.count({ where }),
        prisma.synnefoEnquiry.groupBy({ by: ['stageCode', 'stageText'], where: dayWhere, _count: { _all: true } }),
        prisma.synnefoEnquiry.findMany({ where: { AND: [base, { createdOnAt: { gte: stripFrom } }] }, select: { createdOnAt: true } }),
        people.length ? prisma.synnefoEnquiry.groupBy({ by: ['salesExecutive'], where: teamWhere, _count: { _all: true } }) : [],
      ])
      const counts = new Map()
      for (const r of recent) counts.set(istDay(r.createdOnAt), (counts.get(istDay(r.createdOnAt)) ?? 0) + 1)
      const days = Array.from({ length: STRIP_DAYS }, (_, i) => {
        const d = istDay(new Date(Date.parse(`${today}T00:00:00Z`) - (STRIP_DAYS - 1 - i) * DAY_MS))
        return { day: d, count: counts.get(d) ?? 0 }
      })
      const openBy = new Map()
      for (const g of perPerson) {
        const p = ownerOf.get(nameKey(g.salesExecutive))
        if (p) openBy.set(p.id, (openBy.get(p.id) ?? 0) + g._count._all)
      }
      return {
        rows: rows.map((r) => {
          const owner = ownerOf.get(nameKey(r.salesExecutive)) ?? null
          return { ...r, ownerId: owner?.id ?? null, ownerName: owner?.name ?? null }
        }),
        total,
        page,
        pageSize,
        days,
        stages: stages.map((g) => ({ code: g.stageCode, text: g.stageText, count: g._count._all })).sort((a, b) => b.count - a.count),
        people: people
          .map((p) => ({ id: p.id, name: p.name, open: openBy.get(p.id) ?? 0 }))
          .sort((a, b) => (a.id === actor.id ? -1 : b.id === actor.id ? 1 : a.name.localeCompare(b.name))),
      }
    },

    /** The daily-activities hub: open leads, and how many came in on `day`. */
    async summary(actor, { userId, day }) {
      const { where } = await scopeOf(actor, userId)
      const [open, newOnDay] = await Promise.all([
        prisma.synnefoEnquiry.count({ where }),
        prisma.synnefoEnquiry.count({ where: { AND: [where, { createdOnAt: dayBounds(day ?? istDay(now())) }] } }),
      ])
      return { open, newOnDay }
    },
  }
}

export const salesLeadsService = createSalesLeadsService()
