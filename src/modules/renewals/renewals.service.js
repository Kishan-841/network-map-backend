import { prisma as realPrisma } from '../../lib/prisma.js'
import { ApiError } from '../../lib/api-error.js'
import { DEACTIVE_TEXTS, daysSinceExpiry, windowStart } from '../../lib/renewals.js'

/**
 * Renewal calls (spec docs/superpowers/specs/2026-12-19-renewal-calls-design.md). One caller per customer: a claim is
 * one conditional UPDATE (ownerId null → me), so of two people tapping Call at once exactly one wins; only the owner
 * sets a status; ADMIN (any) and AREA_HEAD (their zones) may release.
 */
export const RENEWAL_ROLES = ['TECHNICIAN', 'AREA_HEAD', 'ADMIN']
export const RELEASE_ROLES = ['AREA_HEAD', 'ADMIN']
export const VIEWS = ['todo', 'all', 'mine', 'call_later', 'not_reachable', 'ready', 'not_renewing', 'renewed']
export const CALL_STATUSES = ['NOT_REACHABLE', 'CALL_LATER', 'NOT_RENEWING', 'READY_TO_RENEW']
const STATUS_OF_VIEW = { call_later: 'CALL_LATER', not_reachable: 'NOT_REACHABLE', ready: 'READY_TO_RENEW', not_renewing: 'NOT_RENEWING' }
const EVENTS_SHOWN = 100

const userPick = { select: { id: true, name: true } }
const include = { owner: userPick }

/** Which leads the actor may see; fails closed. TECHNICIAN / AREA_HEAD: their zones; ADMIN: all (unmatched zones too). */
export function renewalScope(actor) {
  if (actor?.role === 'ADMIN') return {}
  if (actor?.role === 'TECHNICIAN' || actor?.role === 'AREA_HEAD') return { zoneId: { in: actor.zoneIds ?? [] } }
  throw ApiError.forbidden()
}

/** The view's filter (without scope). Not-renewed views list only expiries inside the 150-day window. */
export function viewWhere(view, actor, now = new Date()) {
  // Only Deactive customers are called (owner, 19 Dec 2026): a lead Synnefo now shows as Disabled is not listed.
  const deactive = { OR: DEACTIVE_TEXTS.map((t) => ({ synnefoStatus: { equals: t, mode: 'insensitive' } })) }
  const win = { planExpiresAt: { gte: windowStart(now), lte: now }, renewedAt: null, AND: [deactive] }
  switch (view) {
    case 'todo':
      return {
        ...win,
        OR: [{ callStatus: null }, { callStatus: 'NOT_REACHABLE' }, { callStatus: 'CALL_LATER', callbackAt: { lte: now } }],
      }
    case 'all':
      return win
    case 'mine':
      return { ...win, ownerId: actor.id }
    case 'renewed':
      return { renewedAt: { gte: windowStart(now) } }
    default:
      return { ...win, callStatus: STATUS_OF_VIEW[view] }
  }
}

const ORDER = {
  call_later: [{ callbackAt: 'asc' }, { id: 'asc' }],
  renewed: [{ renewedAt: 'desc' }, { id: 'asc' }],
}
const DEFAULT_ORDER = [{ planExpiresAt: 'desc' }, { id: 'asc' }]

/** A lead as the app sees it. */
export function toRow(lead, actor, now = new Date()) {
  const owner = lead.owner ? { id: lead.owner.id, name: lead.owner.name } : null
  const mayCall = RENEWAL_ROLES.includes(actor.role)
  return {
    id: lead.id,
    name: lead.name,
    mobile: lead.mobile,
    address: lead.address,
    zoneName: lead.zoneName,
    buildingText: lead.buildingText,
    planName: lead.planName,
    planAmount: lead.planAmount == null ? null : Number(lead.planAmount),
    planExpiresAt: lead.planExpiresAt,
    daysSinceExpiry: daysSinceExpiry(lead.planExpiresAt, now),
    callStatus: lead.callStatus,
    callbackAt: lead.callbackAt,
    note: lead.note,
    statusUpdatedAt: lead.statusUpdatedAt,
    owner,
    canCall: mayCall && !lead.renewedAt && (!owner || owner.id === actor.id),
    canRelease: Boolean(owner) && RELEASE_ROLES.includes(actor.role),
    renewedAt: lead.renewedAt,
  }
}

function searchWhere({ q, zoneId }) {
  const and = []
  if (zoneId) and.push({ zoneId })
  const text = q?.trim()
  if (text) {
    const digits = text.replace(/\D/g, '')
    const or = [{ name: { contains: text, mode: 'insensitive' } }, { username: { contains: text, mode: 'insensitive' } }]
    if (digits.length >= 3) or.push({ mobile: { contains: digits } })
    and.push({ OR: or })
  }
  return and
}

export function createRenewalsService({ prisma = realPrisma, now = () => new Date() } = {}) {
  /** The lead in the actor's scope, or 404. */
  async function findScoped(actor, id, tx = prisma) {
    const lead = await tx.renewalLead.findFirst({ where: { id: String(id), ...renewalScope(actor) }, include })
    if (!lead) throw ApiError.notFound('Customer not found')
    return lead
  }

  /** Why a write that needed ownership did nothing: 404 / renewed / someone else's. */
  function refusal(lead) {
    if (lead.renewedAt) return ApiError.conflict('This customer has already renewed')
    // The app reads the holder's name from details.ownerName (an array, like the validation errors' fields).
    if (lead.owner) {
      return new ApiError(409, 'TAKEN', `${lead.owner.name} is handling this customer`, {
        ownerName: [lead.owner.name], owner: { id: lead.owner.id, name: lead.owner.name },
      })
    }
    return ApiError.conflict('This customer is not being handled by anyone')
  }

  /**
   * Free → mine, in ONE conditional update (no read-then-write race). Returns true when this call made the claim (and
   * wrote the CLAIMED event); false when it was already mine. Someone else's / renewed → 409.
   */
  async function claimIfFree(actor, id, at) {
    const scope = renewalScope(actor)
    const won = await prisma.renewalLead.updateMany({
      where: { id: String(id), ownerId: null, renewedAt: null, ...scope },
      data: { ownerId: actor.id, claimedAt: at },
    })
    if (won.count === 1) {
      await prisma.renewalLeadEvent.create({ data: { leadId: String(id), userId: actor.id, kind: 'CLAIMED', at } })
      return true
    }
    const lead = await findScoped(actor, id)
    if (lead.renewedAt || lead.ownerId !== actor.id) throw refusal(lead)
    return false
  }

  return {
    async list(actor, { view = 'todo', q, zoneId, page = 1, pageSize = 30 } = {}) {
      const scope = renewalScope(actor)
      const at = now()
      const filters = searchWhere({ q, zoneId })
      // Scope last, so a query parameter can never widen it.
      const where = (v) => ({ AND: [viewWhere(v, actor, at), ...filters, scope] })
      const [total, rows, ...counts] = await Promise.all([
        prisma.renewalLead.count({ where: where(view) }),
        prisma.renewalLead.findMany({
          where: where(view), include, orderBy: ORDER[view] ?? DEFAULT_ORDER, skip: (page - 1) * pageSize, take: pageSize,
        }),
        ...VIEWS.map((v) => prisma.renewalLead.count({ where: where(v) })),
      ])
      return {
        rows: rows.map((r) => toRow(r, actor, at)),
        total,
        page,
        pageSize,
        counts: Object.fromEntries(VIEWS.map((v, i) => [v, counts[i]])),
      }
    },

    async get(actor, id) {
      const lead = await findScoped(actor, id)
      const events = await prisma.renewalLeadEvent.findMany({
        where: { leadId: lead.id },
        include: { user: userPick },
        orderBy: [{ at: 'desc' }, { id: 'desc' }],
        take: EVENTS_SHOWN,
      })
      return {
        ...toRow(lead, actor, now()),
        events: events.map((e) => ({
          kind: e.kind, callStatus: e.callStatus, note: e.note, callbackAt: e.callbackAt, at: e.at,
          user: e.user ? { id: e.user.id, name: e.user.name } : null,
        })),
      }
    },

    async claim(actor, id) {
      await claimIfFree(actor, id, now())
      return toRow(await findScoped(actor, id), actor, now())
    },

    async setStatus(actor, id, { callStatus, note, callbackAt }) {
      const at = now()
      if (callStatus === 'CALL_LATER') {
        if (!(callbackAt instanceof Date) || callbackAt.getTime() <= at.getTime()) {
          throw ApiError.badRequest('Pick a future date and time to call back')
        }
      }
      const claimedNow = await claimIfFree(actor, id, at)
      // A claim made just now gets its own earlier instant, so history lists CLAIMED before STATUS.
      const statusAt = claimedNow ? new Date(at.getTime() + 1) : at
      const data = {
        callStatus,
        callbackAt: callStatus === 'CALL_LATER' ? callbackAt : null,
        statusUpdatedAt: statusAt,
        statusUpdatedById: actor.id,
        ...(note !== undefined && { note: note || null }),
      }
      const done = await prisma.$transaction(async (tx) => {
        const res = await tx.renewalLead.updateMany({
          where: { id: String(id), ownerId: actor.id, renewedAt: null, ...renewalScope(actor) },
          data,
        })
        if (res.count !== 1) return false
        await tx.renewalLeadEvent.create({
          data: { leadId: String(id), userId: actor.id, kind: 'STATUS', callStatus, note: note || null, callbackAt: data.callbackAt, at: statusAt },
        })
        return true
      })
      if (!done) throw refusal(await findScoped(actor, id)) // released or renewed in between
      return toRow(await findScoped(actor, id), actor, now())
    },

    async release(actor, id) {
      if (!RELEASE_ROLES.includes(actor.role)) throw ApiError.forbidden('Only an area head or an admin can release a customer')
      const lead = await findScoped(actor, id)
      const at = now()
      const done = await prisma.$transaction(async (tx) => {
        const res = await tx.renewalLead.updateMany({
          where: { id: lead.id, ownerId: { not: null }, ...renewalScope(actor) },
          data: { ownerId: null, claimedAt: null },
        })
        if (res.count !== 1) return false
        await tx.renewalLeadEvent.create({ data: { leadId: lead.id, userId: actor.id, kind: 'RELEASED', at } })
        return true
      })
      if (!done) throw ApiError.conflict('This customer is not being handled by anyone')
      return toRow(await findScoped(actor, id), actor, now())
    },
  }
}

export const renewalsService = createRenewalsService()
