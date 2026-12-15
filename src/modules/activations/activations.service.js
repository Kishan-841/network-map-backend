import { ApiError } from '../../lib/api-error.js'
import { prisma } from '../../lib/prisma.js'
import { addDays, istDay } from '../../lib/visit-plan.js'
import { nameKey } from '../../lib/synnefo-name.js'
import { creditFor } from '../sales-dashboard/credit.js'

/**
 * Activations (owner, 4 Dec 2026): customers by the day Synnefo activated them (`planActivatedAt`, IST days), each
 * traced to its Synnefo enquiry by username when there is one — the enquiry gives the lead source, sales executive and
 * days from enquiry to activation. Walk-ins and customers older than the enquiry mirror have none.
 *
 * Who: ADMIN, AREA_HEAD, TECHNICIAN (like enquiries); which customers: the customer read rule (customer-scope.js).
 * An AREA_HEAD sees only what they or their technicians activated (owner, 15 Dec 2026) — see `doneByTeam`.
 * A period holds at most a month of activations (hundreds), so the period is loaded once and filtered, counted and
 * paged in memory.
 */
const ROLES = new Set(['ADMIN', 'AREA_HEAD', 'TECHNICIAN'])
const DAY_MS = 86_400_000
/**
 * Activated enquiries were deleted by the enquiry sync until it began keeping them (4 Dec 2026), so activations before
 * this day cannot be traced to an enquiry. The app says so once instead of "no enquiry" on every card.
 */
export const ENQUIRY_LINKS_SINCE = '2026-12-04'
/** Most days one range may span (the period is loaded whole). */
export const MAX_RANGE_DAYS = 92

const dayStart = (day) => new Date(`${day}T00:00:00+05:30`)
const monthStart = (month) => `${month}-01`
const nextMonth = (month) => {
  const [y, m] = month.split('-').map(Number)
  return m === 12 ? `${y + 1}-01` : `${y}-${String(m + 1).padStart(2, '0')}`
}
const range = (fromDay, toDayExclusive) => ({ gte: dayStart(fromDay), lt: dayStart(toDayExclusive) })

function facet(values) {
  const counts = new Map()
  for (const v of values) if (v) counts.set(v, (counts.get(v) ?? 0) + 1)
  return [...counts].map(([value, count]) => ({ value, count })).sort((a, b) => b.count - a.count || a.value.localeCompare(b.value))
}

export function createActivationsService({ customerScope, now = Date.now }) {
  async function scopeWhere(actor) {
    if (!ROLES.has(actor?.role)) throw ApiError.forbidden('Activations are for technicians, area heads and admins')
    return (await customerScope.of(actor)).where()
  }

  /**
   * Area heads (owner, 15 Dec 2026): only activations done by their technicians or themselves — Synnefo's "Added by"
   * matched to their Names in Synnefo with the dated claims the technician dashboard uses — still within their zones
   * (the customer rule). Sales executives' activations belong to team leaders and the admin. Other roles: no extra
   * filter. Returns a Prisma filter on the customer's username over the IST days [fromDay, toDayExclusive).
   */
  async function doneByTeam(actor, fromDay, toDayExclusive) {
    if (actor.role !== 'AREA_HEAD') return {}
    const team = await prisma.user.findMany({
      where: { OR: [{ id: actor.id }, { role: 'TECHNICIAN', managerId: actor.id }] },
      select: { id: true },
    })
    const ids = team.map((u) => u.id)
    const [claims, activations] = await Promise.all([
      // Technicians' and area heads' names only: a sales person may hold the same name (names are split by side).
      prisma.synnefoNameClaim.findMany({
        where: { userId: { in: ids }, user: { role: { in: ['TECHNICIAN', 'AREA_HEAD'] } } },
        select: { userId: true, nameKey: true, validFrom: true, validTo: true },
      }),
      prisma.synnefoActivation.findMany({
        where: { activatedAt: range(fromDay, toDayExclusive), addedBy: { not: null } },
        select: { username: true, activatedAt: true, addedBy: true },
      }),
    ])
    const { byUser } = creditFor(activations, claims, (a) => nameKey(a.addedBy))
    const usernames = [...new Set(ids.flatMap((id) => (byUser.get(id) ?? []).map((a) => a.username)))]
    return { username: { in: usernames } }
  }

  async function counts(scope) {
    const today = istDay(new Date(now()))
    const month = today.slice(0, 7)
    const count = (r) => prisma.customer.count({ where: { AND: [scope, { planActivatedAt: r }] } })
    const [t, y, m] = await Promise.all([
      count(range(today, addDays(today, 1))),
      count(range(addDays(today, -1), today)),
      count(range(monthStart(month), monthStart(nextMonth(month)))),
    ])
    return { today: t, yesterday: y, thisMonth: m }
  }

  /**
   * The enquiries that could be these customers', newest first: by username, and — since most Synnefo enquiries carry
   * no username (162 of 1,432 on 4 Dec 2026) — by mobile number (owner, 4 Dec 2026). Both are plain 10 digits.
   */
  async function enquiriesFor(customers) {
    const usernames = customers.map((c) => c.username).filter(Boolean)
    const mobiles = customers.map((c) => c.mobile).filter((m) => /^\d{10}$/.test(m ?? ''))
    if (!usernames.length && !mobiles.length) return { byUsername: new Map(), byMobile: new Map() }
    const rows = await prisma.synnefoEnquiry.findMany({
      where: { OR: [{ username: { in: usernames } }, { mobile: { in: mobiles } }] },
      select: {
        externalNo: true, username: true, mobile: true, leadSource: true, salesExecutive: true, salesTl: true, createdOnAt: true, closedAt: true,
      },
      orderBy: [{ createdOnAt: { sort: 'desc', nulls: 'last' } }, { externalNo: 'desc' }],
    })
    const push = (map, key, e) => key && map.set(key, [...(map.get(key) ?? []), e])
    const byUsername = new Map()
    const byMobile = new Map()
    for (const e of rows) {
      push(byUsername, e.username, e)
      push(byMobile, e.mobile, e)
    }
    return { byUsername, byMobile }
  }
  /** Made on or before the activation day — one made later is not where the customer came from. */
  const inTime = (e, activatedAt) => !e.createdOnAt || !activatedAt || istDay(e.createdOnAt) <= istDay(activatedAt)
  /**
   * Converting = leaving Synnefo's open list around the activation. A phone match must show it: an enquiry still open,
   * or closed long before / after, is another lead on the same phone (real cases on 4 Dec 2026: six open "Sales Follow
   * Up" enquiries sharing a number with customers activated weeks earlier, five under other names).
   */
  const PHONE_CLOSE_WINDOW_DAYS = 2
  const closedNear = (e, activatedAt) =>
    !!e.closedAt &&
    !!activatedAt &&
    Math.abs(Date.parse(`${istDay(e.closedAt)}T00:00:00Z`) - Date.parse(`${istDay(activatedAt)}T00:00:00Z`)) <= PHONE_CLOSE_WINDOW_DAYS * DAY_MS
  /**
   * The customer's enquiry: by username first; else by mobile — only one that closed near the activation, and never one
   * carrying ANOTHER username (someone else's: a family or shop sharing one phone). Newest in time wins.
   */
  function enquiryOf(c, { byUsername, byMobile }) {
    const own = (c.username ? byUsername.get(c.username) : null)?.find((e) => inTime(e, c.planActivatedAt))
    if (own) return { ...own, matchedBy: 'username' }
    const phone = (byMobile.get(c.mobile) ?? []).find(
      (e) => (!e.username || e.username === c.username) && inTime(e, c.planActivatedAt) && closedNear(e, c.planActivatedAt),
    )
    return phone ? { ...phone, matchedBy: 'mobile' } : null
  }

  return {
    /**
     * One of: `day`, `month`, or `from` + `to` (IST days, both included); none = today.
     * @param {{ day?: string, month?: string, from?: string, to?: string, zone?: string, leadSource?: string, salesExecutive?: string,
     *   source?: 'enquiry'|'none', q?: string, page?: number, pageSize?: number }} query
     */
    async list(actor, { day, month, from, to, zone, leadSource, salesExecutive, source, q, page = 1, pageSize = 30 }) {
      let scope = await scopeWhere(actor)
      let period
      if (month) period = { from: monthStart(month), to: addDays(monthStart(nextMonth(month)), -1) }
      else if (from && to) period = { from, to }
      else {
        const d = day ?? istDay(new Date(now()))
        period = { from: d, to: d }
      }
      const when = range(period.from, addDays(period.to, 1))
      // One team filter for the period and the today / yesterday / this-month counts.
      const today = istDay(new Date(now()))
      const thisMonth = monthStart(today.slice(0, 7))
      const team = await doneByTeam(
        actor,
        [period.from, addDays(today, -1), thisMonth].sort()[0],
        [addDays(period.to, 1), monthStart(nextMonth(today.slice(0, 7)))].sort().at(-1),
      )
      scope = { AND: [scope, team] }
      const [customers, totals] = await Promise.all([
        prisma.customer.findMany({
          where: { AND: [scope, { planActivatedAt: when }] },
          select: {
            id: true, username: true, name: true, mobile: true, networkZone: true, synnefoBuilding: true, planName: true,
            planActivatedAt: true, building: { select: { id: true, buildingName: true } },
          },
          orderBy: [{ planActivatedAt: 'desc' }, { name: 'asc' }],
        }),
        counts(scope),
      ])
      const enquiries = await enquiriesFor(customers)
      const all = customers.map((c) => {
        const e = enquiryOf(c, enquiries)
        return {
          ...c,
          enquiry: e
            ? {
                externalNo: e.externalNo,
                leadSource: e.leadSource,
                salesExecutive: e.salesExecutive,
                salesTl: e.salesTl,
                createdOnAt: e.createdOnAt,
                matchedBy: e.matchedBy,
                daysToActivate:
                  e.createdOnAt && c.planActivatedAt
                    ? Math.max(0, Math.round((dayStart(istDay(c.planActivatedAt)) - dayStart(istDay(e.createdOnAt))) / DAY_MS))
                    : null,
              }
            : null,
        }
      })

      const tracked = (r) => istDay(r.planActivatedAt) >= ENQUIRY_LINKS_SINCE
      const facets = {
        zones: facet(all.map((r) => r.networkZone)),
        leadSources: facet(all.map((r) => r.enquiry?.leadSource)),
        salesExecutives: facet(all.map((r) => r.enquiry?.salesExecutive)),
        // Unmatched before enquiries were kept can't say "no enquiry" — nobody could have matched them.
        source: {
          enquiry: all.filter((r) => r.enquiry).length,
          none: all.filter((r) => !r.enquiry && tracked(r)).length,
          untracked: all.filter((r) => !r.enquiry && !tracked(r)).length,
        },
      }

      const text = q?.trim().toLowerCase()
      const digits = text?.replace(/\D/g, '') ?? ''
      const rows = all.filter(
        (r) =>
          (!zone || r.networkZone === zone) &&
          (!leadSource || r.enquiry?.leadSource === leadSource) &&
          (!salesExecutive || r.enquiry?.salesExecutive === salesExecutive) &&
          (source !== 'enquiry' || r.enquiry) &&
          (source !== 'none' || (!r.enquiry && tracked(r))) &&
          (!text ||
            r.name?.toLowerCase().includes(text) ||
            r.username?.toLowerCase().includes(text) ||
            r.enquiry?.externalNo.toLowerCase().includes(text) ||
            (digits.length >= 4 && r.mobile?.includes(digits))),
      )
      return {
        period,
        enquiryLinksSince: ENQUIRY_LINKS_SINCE,
        counts: totals,
        total: rows.length,
        page,
        pageSize,
        rows: rows.slice((page - 1) * pageSize, page * pageSize),
        facets,
      }
    },

    async count(actor) {
      const scope = await scopeWhere(actor)
      const today = istDay(new Date(now()))
      const team = await doneByTeam(actor, today, addDays(today, 1))
      return { today: await prisma.customer.count({ where: { AND: [scope, team, { planActivatedAt: range(today, addDays(today, 1)) }] } }) }
    },
  }
}
