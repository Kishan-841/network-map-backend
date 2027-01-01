import { prisma as realPrisma } from '../../lib/prisma.js'
import { ApiError } from '../../lib/api-error.js'
import { CALL_CATEGORIES, DEACTIVE_TEXTS, daysSinceExpiry, windowStart } from '../../lib/renewals.js'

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
export const REPORT_MAX_DAYS = 92
export const CALL_LIST_MAX = 500
const IST_MS = (5 * 60 + 30) * 60_000
const DAY_MS = 86_400_000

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
  // Only customers in one of our Synnefo deactivation categories (owner, 1 Jan 2027); the sync clears it when they leave.
  // Only Deactive customers are called (owner, 19 Dec 2026): a lead Synnefo now shows as Disabled is not listed.
  const deactive = { OR: DEACTIVE_TEXTS.map((t) => ({ synnefoStatus: { equals: t, mode: 'insensitive' } })) }
  const win = { planExpiresAt: { gte: windowStart(now), lte: now }, renewedAt: null, category: { in: CALL_CATEGORIES }, AND: [deactive] }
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
    category: lead.category,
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

/** The IST calendar day of an instant, 'YYYY-MM-DD'. */
export const istDayOf = (at) => new Date(at.getTime() + IST_MS).toISOString().slice(0, 10)

/** How many days `from`..`to` spans, both included (negative when from > to) — arithmetic only, so a huge range is
 * refused before any list of days is built. */
export function dayCount(from, to) {
  return Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / DAY_MS) + 1
}

/** Every 'YYYY-MM-DD' from `from` to `to`, both included. */
export function daysBetween(from, to) {
  const out = []
  for (let t = Date.parse(`${from}T00:00:00Z`), end = Date.parse(`${to}T00:00:00Z`); t <= end; t += DAY_MS) {
    out.push(new Date(t).toISOString().slice(0, 10))
  }
  return out
}

const zeroOutcomes = () => Object.fromEntries(CALL_STATUSES.map((s) => [s, 0]))

/**
 * Whose calls the actor may read (spec 2026-12-21-deactivation-calls-report-design): ADMIN everyone; AREA_HEAD self +
 * TECHNICIANs reporting to them (User.managerId); TECHNICIAN self. Fails closed.
 */
export function callersWhere(actor) {
  if (actor?.role === 'ADMIN') return {}
  if (actor?.role === 'AREA_HEAD') return { OR: [{ id: actor.id }, { role: 'TECHNICIAN', managerId: actor.id }] }
  if (actor?.role === 'TECHNICIAN') return { id: actor.id }
  throw ApiError.forbidden()
}

/** The instants that bound IST days `from`..`to` (inclusive): [start, end). */
function istRange(from, to) {
  return {
    start: new Date(Date.parse(`${from}T00:00:00Z`) - IST_MS),
    end: new Date(Date.parse(`${to}T00:00:00Z`) + DAY_MS - IST_MS),
  }
}

export function createRenewalsService({ prisma = realPrisma, now = () => new Date(), callListMax = CALL_LIST_MAX } = {}) {
  /** One person whose calls the actor may read, or 404 (unknown and out-of-view look the same). */
  async function findCaller(actor, userId) {
    const scope = callersWhere(actor)
    const one = await prisma.user.findFirst({ where: { AND: [{ id: String(userId) }, scope] }, select: { id: true, name: true, role: true } })
    if (!one) throw ApiError.notFound('Person not found')
    return one
  }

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
    /**
     * Calls (STATUS events) per person and IST day, `from`..`to` inclusive ('YYYY-MM-DD'; validated by the route).
     * Admin: people with calls; area head: also their zero-call technicians; `userId` narrows to one person (404 when
     * out of view). Events whose user was deleted (userId null) are skipped.
     */
    async callsReport(actor, { from, to, userId } = {}) {
      const scope = callersWhere(actor)
      const showZeros = actor.role !== 'ADMIN' || Boolean(userId)
      let people = null
      if (userId) {
        people = [await findCaller(actor, userId)]
      } else if (actor.role !== 'ADMIN') {
        people = await prisma.user.findMany({ where: scope, select: { id: true, name: true, role: true, isActive: true } })
      }
      const { start, end } = istRange(from, to)
      const events = await prisma.renewalLeadEvent.findMany({
        where: {
          kind: 'STATUS',
          at: { gte: start, lt: end },
          userId: people ? { in: people.map((u) => u.id) } : { not: null },
        },
        select: { userId: true, callStatus: true, at: true },
      })

      const days = daysBetween(from, to)
      const dayTotals = new Map(days.map((d) => [d, 0]))
      const byOutcome = zeroOutcomes()
      const perUser = new Map()
      for (const e of events) {
        if (!e.userId || !e.callStatus) continue
        const day = istDayOf(e.at)
        dayTotals.set(day, (dayTotals.get(day) ?? 0) + 1)
        byOutcome[e.callStatus] += 1
        let p = perUser.get(e.userId)
        if (!p) perUser.set(e.userId, (p = { total: 0, byOutcome: zeroOutcomes(), days: new Map() }))
        p.total += 1
        p.byOutcome[e.callStatus] += 1
        let pd = p.days.get(day)
        if (!pd) p.days.set(day, (pd = { day, total: 0, byOutcome: zeroOutcomes() }))
        pd.total += 1
        pd.byOutcome[e.callStatus] += 1
      }

      if (!people) {
        people = await prisma.user.findMany({ where: { id: { in: [...perUser.keys()] } }, select: { id: true, name: true, role: true } })
      }
      const rows = people
        // Zero-call people only when asked for by id or when they are an active member of the actor's team.
        .filter((u) => perUser.has(u.id) || (showZeros && (userId || u.isActive !== false)))
        .map((u) => {
          const p = perUser.get(u.id)
          return {
            user: { id: u.id, name: u.name, role: u.role },
            total: p?.total ?? 0,
            byOutcome: p?.byOutcome ?? zeroOutcomes(),
            days: p ? [...p.days.values()].sort((a, b) => b.day.localeCompare(a.day)) : [],
          }
        })
        .sort((a, b) => b.total - a.total || a.user.name.localeCompare(b.user.name))

      return {
        from,
        to,
        total: rows.reduce((n, r) => n + r.total, 0),
        byOutcome,
        days: days.map((day) => ({ day, total: dayTotals.get(day) })),
        people: rows,
      }
    },

    /**
     * Which customers one person called (spec addendum): their STATUS events in IST days `from`..`to`, newest first,
     * at most `callListMax` (`truncated` when there are more). Same who-sees-whom as the report; no phone numbers.
     */
    async callList(actor, { from, to, userId }) {
      const user = await findCaller(actor, userId)
      const { start, end } = istRange(from, to)
      const where = { kind: 'STATUS', userId: user.id, at: { gte: start, lt: end } }
      const [total, events] = await Promise.all([
        prisma.renewalLeadEvent.count({ where }),
        prisma.renewalLeadEvent.findMany({
          where,
          orderBy: [{ at: 'desc' }, { id: 'desc' }],
          take: callListMax,
          select: {
            id: true, at: true, callStatus: true, note: true, callbackAt: true,
            lead: { select: { id: true, name: true, username: true, zoneName: true, zoneId: true, planExpiresAt: true } },
          },
        }),
      ])
      // Security review: the call always counts, but a customer outside the viewer's own zones (e.g. an area head
      // looking at a technician who also works elsewhere) shows no name, username, zone or note.
      const mine = (lead) => actor.role === 'ADMIN' || (actor.zoneIds ?? []).includes(lead.zoneId)
      const HIDDEN = { id: null, name: null, username: null, zoneName: null, expiryDate: null, hidden: true }
      return {
        user,
        from,
        to,
        total,
        truncated: total > events.length,
        calls: events.map((e) => {
          const visible = mine(e.lead)
          return {
            id: e.id,
            at: e.at,
            day: istDayOf(e.at),
            callStatus: e.callStatus,
            note: visible ? e.note : null,
            callbackAt: e.callbackAt,
            lead: visible
              ? { id: e.lead.id, name: e.lead.name, username: e.lead.username, zoneName: e.lead.zoneName, expiryDate: e.lead.planExpiresAt }
              : HIDDEN,
          }
        }),
      }
    },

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
