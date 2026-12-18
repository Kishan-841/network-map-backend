import { ApiError } from '../../lib/api-error.js'
import { prisma } from '../../lib/prisma.js'
import { istDay } from '../../lib/visit-plan.js'
import { nameKey, suggestNames } from '../../lib/synnefo-name.js'
import { creditFor, dayCounts, monthBounds, salesCredit } from './credit.js'
import { salesScopeIds } from '../../lib/sales-people.js'
import { customerRepository } from '../customers/customer.repository.js'
import { customerScope } from '../customers/customer.controller.js'

/**
 * Sales activation dashboard (spec docs/superpowers/specs/2026-12-09-sales-activation-dashboard-design.md).
 * Reads our copy of Synnefo's activations only — never Synnefo. Credit is decided here, when read (credit.js).
 *
 * Who sees whom (as field sales, src/lib/sales-visibility.js): ADMIN everyone; SALES_MANAGER self + their team
 * leaders + every executive under them; TEAM_LEADER self + their executives; SALES_EXECUTIVE self. Someone out of
 * scope answers 404; any other role 403. Past months use today's team structure (owner, 9 Dec 2026).
 */
export const SALES_ROLES = new Set(['SALES_EXECUTIVE', 'TEAM_LEADER', 'SALES_MANAGER'])
export const TECH_ROLES = new Set(['TECHNICIAN', 'AREA_HEAD'])
const MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/
const NAMES_LOOKBACK_MS = 90 * 86_400_000
const EPOCH = new Date(0)
const PEOPLE_SELECT = { id: true, name: true, email: true, role: true, isActive: true, managerId: true, teamLeaderId: true }

/** "1779.66" + "1779.66" → "3559.32" without floating-point drift (paise as integers). */
const sumRupees = (rows) => (rows.reduce((p, a) => p + Math.round(Number(a.planPrice ?? 0) * 100), 0) / 100).toFixed(2)
const activeDays = (rows) => new Set(rows.map((a) => istDay(a.activatedAt))).size
const byName = (a, b) => a.name.localeCompare(b.name)

/**
 * Synnefo username → our customer id, only for customers this viewer may open — the customer page's own rule
 * (customer-scope.js), so the details sheet never offers a link that answers "Not available" (11 Dec 2026).
 */
async function openableCustomers(actor, usernames) {
  if (!usernames.length) return new Map()
  const [rows, scope] = await Promise.all([customerRepository.findManyWithBuilding(usernames), customerScope.of(actor)])
  return new Map(rows.filter((c) => scope.canRead(c)).map((c) => [c.username, c.id]))
}

const money = (v) => (v == null ? null : Number(v).toFixed(2))

/**
 * One engine, two sides (spec 2026-12-15-technician-activations-design): who is on it, which Synnefo column credits
 * them, who sees whom, the team groups, and who sets targets. The sales side is the dashboard as it was.
 */
export const SALES_SIDE = {
  roles: SALES_ROLES,
  who: 'Sales user',
  viewerError: 'The sales dashboard is for the sales team and admins',
  /** Credit: Sales person, or Added by when blank unless a technician holds that name (otherClaims = technicians'). */
  credit: (activations, claims, otherClaims) => salesCredit(activations, claims, otherClaims),
  /** Names offered in the Synnefo-name picker: [{ name, key }], newest first — Sales person, or Added by when it is blank. */
  nameRows: async (since) =>
    (
      await prisma.synnefoActivation.findMany({
        where: { activatedAt: { gte: since }, OR: [{ salesPersonKey: { not: null } }, { addedBy: { not: null } }] },
        select: { salesPerson: true, salesPersonKey: true, addedBy: true },
        orderBy: { activatedAt: 'desc' },
      })
    )
      .map((r) => (r.salesPersonKey ? { name: r.salesPerson, key: r.salesPersonKey } : { name: r.addedBy.trim().replace(/\s+/g, ' '), key: nameKey(r.addedBy) }))
      .filter((r) => r.key),
  scopeIds: salesScopeIds,
  soloRole: 'SALES_EXECUTIVE',
  teamViewers: ['ADMIN', 'SALES_MANAGER', 'TEAM_LEADER'],
  teamViewerError: 'Team views are for team leaders, managers and admins',
  targetSetters: ['ADMIN', 'SALES_MANAGER', 'TEAM_LEADER'],
  targetSetterError: 'Only an admin, sales manager or team leader can set targets',
  ownTargetError: 'Your own target is set by your manager or an admin',
  /** [{ title, leaderId, users }] — TL: their team; SM: their leaders' teams + "Direct to"; ADMIN: everyone. */
  teams(actor, people) {
    const leader = (tl) => ({ title: `${tl.name}'s team`, leaderId: tl.id, users: [tl, ...people.filter((p) => p.teamLeaderId === tl.id)] })
    const manager = (sm) => [
      ...people.filter((p) => p.role === 'TEAM_LEADER' && p.managerId === sm.id).sort(byName).map(leader),
      {
        title: `Direct to ${sm.name}`,
        leaderId: sm.id,
        users: [sm, ...people.filter((p) => p.role === 'SALES_EXECUTIVE' && p.managerId === sm.id && !p.teamLeaderId)],
      },
    ]
    const me = people.find((p) => p.id === actor.id)
    if (actor.role === 'TEAM_LEADER') return [leader(me)]
    if (actor.role === 'SALES_MANAGER') return manager(me)
    const out = []
    for (const sm of people.filter((p) => p.role === 'SALES_MANAGER').sort(byName)) out.push(...manager(sm))
    for (const tl of people.filter((p) => p.role === 'TEAM_LEADER' && !p.managerId).sort(byName)) out.push(leader(tl))
    const loose = people.filter((p) => p.role === 'SALES_EXECUTIVE' && !p.managerId && !p.teamLeaderId)
    if (loose.length) out.push({ title: 'No team', leaderId: null, users: loose })
    return out
  },
}

/** Technicians and area heads, credited by Synnefo's "Added by" (spec 2026-12-15-technician-activations-design). */
export const TECH_SIDE = {
  roles: TECH_ROLES,
  who: 'Technician',
  viewerError: 'Technician activations are for technicians, area heads and admins',
  credit: (activations, claims) => creditFor(activations, claims, (a) => nameKey(a.addedBy)),
  nameRows: async (since) =>
    (
      await prisma.synnefoActivation.findMany({
        where: { activatedAt: { gte: since }, addedBy: { not: null } },
        select: { addedBy: true },
        orderBy: { activatedAt: 'desc' },
      })
    )
      .map((r) => ({ name: r.addedBy.trim().replace(/\s+/g, ' '), key: nameKey(r.addedBy) }))
      .filter((r) => r.key),
  /** ADMIN everyone; AREA_HEAD self + technicians reporting to them (managerId); TECHNICIAN self. */
  scopeIds(actor, people) {
    if (actor.role === 'ADMIN') return null
    if (actor.role === 'TECHNICIAN') return new Set([actor.id])
    if (actor.role === 'AREA_HEAD') return new Set([actor.id, ...people.filter((p) => p.managerId === actor.id).map((p) => p.id)])
    return new Set()
  },
  soloRole: 'TECHNICIAN',
  teamViewers: ['ADMIN', 'AREA_HEAD'],
  teamViewerError: 'Team views are for area heads and admins',
  targetSetters: ['ADMIN', 'AREA_HEAD'],
  targetSetterError: 'Only an admin or area head can set targets',
  ownTargetError: 'Your own target is set by an admin',
  teams(actor, people) {
    const head = (h) => ({ title: `${h.name}'s team`, leaderId: h.id, users: [h, ...people.filter((p) => p.role === 'TECHNICIAN' && p.managerId === h.id)] })
    if (actor.role === 'AREA_HEAD') return [head(people.find((p) => p.id === actor.id))]
    const heads = people.filter((p) => p.role === 'AREA_HEAD').sort(byName)
    const ids = new Set(heads.map((h) => h.id))
    const loose = people.filter((p) => p.role === 'TECHNICIAN' && !ids.has(p.managerId))
    return [...heads.map(head), ...(loose.length ? [{ title: 'No area head', leaderId: null, users: loose }] : [])]
  },
}

export function createSalesDashboardService(opts = {}) {
  return createActivationDashboard(SALES_SIDE, opts)
}

export function createActivationDashboard(side, { now = () => new Date(), customersFor = openableCustomers } = {}) {
  const thisMonth = () => istDay(now()).slice(0, 7)

  function requireAdmin(actor) {
    if (actor?.role !== 'ADMIN') throw ApiError.forbidden('Only an admin can do that')
  }
  function requireSalesViewer(actor) {
    if (actor?.role !== 'ADMIN' && !side.roles.has(actor?.role)) throw ApiError.forbidden(side.viewerError)
  }

  async function checkMonth(month) {
    if (!MONTH_RE.test(month ?? '')) throw ApiError.badRequest('Month must look like 2026-12')
    if (month > thisMonth()) throw ApiError.badRequest("That month hasn't started")
    const first = await prisma.synnefoActivation.findFirst({ orderBy: { activatedAt: 'asc' }, select: { activatedAt: true } })
    const earliest = first ? istDay(first.activatedAt).slice(0, 7) : thisMonth()
    if (month < earliest) throw ApiError.badRequest('No data for that month')
  }

  const loadPeople = () => prisma.user.findMany({ where: { role: { in: [...side.roles] } }, select: PEOPLE_SELECT })
  /**
   * Name claims of this side's people only: sales and technicians keep separate Synnefo names (a technician may share a
   * sales person's name; review I1, 15 Dec 2026), so taking, handing over or undoing a name never touches the other side.
   */
  const onSide = { user: { role: { in: [...side.roles] } } }

  /** Ids the actor may see, or null for everyone (ADMIN). */
  const scopeIds = side.scopeIds

  /** The month's activations, credited, plus every target that month. */
  async function monthData(month) {
    const [activations, claims, targets] = await Promise.all([
      prisma.synnefoActivation.findMany({ where: { activatedAt: monthBounds(month) }, orderBy: { activatedAt: 'desc' } }),
      // Credit goes only to this side's people; the other side's claims say which Added-by rows are a technician's.
      prisma.synnefoNameClaim.findMany({
        select: { userId: true, nameKey: true, validFrom: true, validTo: true, user: { select: { role: true } } },
      }),
      prisma.salesTarget.findMany({ where: { month }, select: { userId: true, activations: true, revenue: true } }),
    ])
    const mine = claims.filter((c) => side.roles.has(c.user.role))
    const others = claims.filter((c) => !side.roles.has(c.user.role) && (SALES_ROLES.has(c.user.role) || TECH_ROLES.has(c.user.role)))
    const { byUser, unassigned } = side.credit(activations, mine, others)
    return {
      byUser,
      unassigned,
      targets: new Map(targets.map((t) => [t.userId, t.activations])),
      // Revenue targets (₹ before GST; spec 2026-12-14-sales-dashboard-tab) — only rows that have one.
      revenueTargets: new Map(targets.filter((t) => t.revenue != null).map((t) => [t.userId, Number(t.revenue)])),
    }
  }

  function stats(user, data, month, today, actor) {
    const mine = data.byUser.get(user.id) ?? []
    return {
      id: user.id,
      name: user.name,
      role: user.role,
      target: data.targets.get(user.id) ?? null,
      revenueTarget: money(data.revenueTargets.get(user.id)),
      achieved: mine.length,
      revenue: sumRupees(mine),
      daysWithActivation: activeDays(mine),
      isSelf: user.id === actor.id,
      _show: user.isActive || mine.length > 0 || data.targets.has(user.id),
    }
  }

  function group(title, leaderId, users, data, month, today, actor) {
    const members = users.map((p) => stats(p, data, month, today, actor)).filter((m) => m._show)
    members.sort((a, b) => (a.id === leaderId ? -1 : b.id === leaderId ? 1 : byName(a, b)))
    const all = members.map(({ _show, ...m }) => m)
    const credited = users.flatMap((p) => data.byUser.get(p.id) ?? [])
    return {
      title,
      leaderId,
      members: all,
      totals: {
        target: all.reduce((n, m) => n + (m.target ?? 0), 0),
        revenueTarget: revenueTargetOf(all.map((m) => m.id), data),
        achieved: all.reduce((n, m) => n + m.achieved, 0),
        revenue: sumRupees(credited),
        daysWithActivation: activeDays(credited),
      },
    }
  }

  /** Sum of the revenue targets these people have, in paise to stay exact; null when none has one. */
  function revenueTargetOf(ids, data) {
    const set = ids.filter((id) => data.revenueTargets.has(id))
    return set.length ? money(set.reduce((p, id) => p + Math.round(data.revenueTargets.get(id) * 100), 0) / 100) : null
  }

  return {
    async dashboard(actor, { month = thisMonth(), userId } = {}) {
      requireSalesViewer(actor)
      await checkMonth(month)
      const people = await loadPeople()
      const targetId = userId ?? actor.id
      const user = people.find((p) => p.id === targetId)
      const scope = scopeIds(actor, people)
      if (!user || (scope && !scope.has(user.id))) throw ApiError.notFound(`${side.who} not found`)
      const today = istDay(now())
      const data = await monthData(month)
      const mine = data.byUser.get(user.id) ?? []
      const customerOf = await customersFor(actor, mine.map((a) => a.username))
      const days = dayCounts(mine, month, today)
      return {
        user: { id: user.id, name: user.name, role: user.role },
        month,
        target: data.targets.get(user.id) ?? null,
        revenueTarget: money(data.revenueTargets.get(user.id)),
        achieved: mine.length,
        revenue: sumRupees(mine),
        daysElapsed: days.length,
        daysWithActivation: days.filter((d) => d.count > 0).length,
        days,
        activations: mine.map((a) => ({
          id: a.id,
          username: a.username,
          customerName: a.customerName,
          planName: a.planName,
          planPrice: money(a.planPrice),
          zone: a.zone,
          operatorName: a.operatorName,
          activatedAt: a.activatedAt.toISOString(),
          // The details sheet (11 Dec 2026). Never the router serial or the security deposit.
          mobile: a.mobile,
          productName: a.productName,
          sgst: money(a.sgst),
          cgst: money(a.cgst),
          expiresAt: a.expiresAt?.toISOString() ?? null,
          activatedBy: a.activatedBy,
          customerId: customerOf.get(a.username) ?? null,
        })),
      }
    },

    /**
     * The Dashboard tab (spec 2026-12-14-sales-dashboard-tab): one person's month, or — for a TL / SM / ADMIN without
     * userId — their whole scope summed (TL: self + executives; SM: everyone under them; ADMIN: every sales user), with
     * activations per IST day for the graph. Targets are the sums of the targets that are set; null when none is.
     */
    async summary(actor, { month = thisMonth(), userId } = {}) {
      requireSalesViewer(actor)
      await checkMonth(month)
      const people = await loadPeople()
      const scope = scopeIds(actor, people)
      const data = await monthData(month)
      const today = istDay(now())
      const alone = actor.role === side.soloRole ? (userId ?? actor.id) : userId
      let ids
      if (alone) {
        const user = people.find((p) => p.id === alone)
        if (!user || (scope && !scope.has(user.id))) throw ApiError.notFound(`${side.who} not found`)
        ids = [user.id]
      } else {
        // Like the team page: people who left show only if they sold or had a target this month.
        ids = people
          .filter((p) => (!scope || scope.has(p.id)) && (p.isActive || data.byUser.has(p.id) || data.targets.has(p.id)))
          .map((p) => p.id)
      }
      const rows = ids.flatMap((id) => data.byUser.get(id) ?? [])
      const withTarget = ids.filter((id) => data.targets.has(id))
      return {
        month,
        scope: alone ? 'person' : 'team',
        userId: alone ?? null,
        achieved: rows.length,
        revenue: sumRupees(rows),
        target: withTarget.length ? withTarget.reduce((n, id) => n + data.targets.get(id), 0) : null,
        revenueTarget: revenueTargetOf(ids, data),
        targetsSet: withTarget.length,
        people: ids.length,
        days: dayCounts(rows, month, today),
      }
    },

    async team(actor, { month = thisMonth(), teamLeaderId } = {}) {
      if (!side.teamViewers.includes(actor?.role)) throw ApiError.forbidden(side.teamViewerError)
      await checkMonth(month)
      const people = await loadPeople()
      const today = istDay(now())
      const data = await monthData(month)
      let groups = side.teams(actor, people).map((t) => group(t.title, t.leaderId, t.users, data, month, today, actor))
      if (teamLeaderId) groups = groups.filter((g) => g.leaderId === teamLeaderId)
      return { month, groups: groups.filter((g) => g.members.length) }
    },

    async unassigned(actor, { month = thisMonth() } = {}) {
      requireAdmin(actor)
      await checkMonth(month)
      const { unassigned } = await monthData(month)
      return unassigned.map((a) => ({
        id: a.id,
        username: a.username,
        customerName: a.customerName,
        operatorName: a.operatorName,
        zone: a.zone,
        planName: a.planName,
        planPrice: a.planPrice == null ? null : Number(a.planPrice).toFixed(2),
        salesPerson: a.salesPerson,
        activatedAt: a.activatedAt.toISOString(),
      }))
    },

    /**
     * A month's target: activations and (optional) revenue ₹ before GST. ADMIN sets anyone's; an SM or TL sets the
     * targets of people in their team, never their own (spec 2026-12-14-sales-dashboard-tab). `revenue` undefined keeps
     * the saved value, null clears it.
     */
    async setTarget(actor, { userId, month, activations, revenue }) {
      if (!side.targetSetters.includes(actor?.role)) throw ApiError.forbidden(side.targetSetterError)
      if (actor.role !== 'ADMIN' && userId === actor.id) throw ApiError.forbidden(side.ownTargetError)
      if (!MONTH_RE.test(month ?? '')) throw ApiError.badRequest('Month must look like 2026-12')
      const people = await loadPeople()
      const scope = scopeIds(actor, people)
      if (!people.some((p) => p.id === userId) || (scope && !scope.has(userId))) throw ApiError.notFound(`${side.who} not found`)
      const rev = revenue === undefined ? {} : { revenue }
      const row = await prisma.salesTarget.upsert({
        where: { userId_month: { userId, month } },
        create: { userId, month, activations, setById: actor.id, ...rev },
        update: { activations, setById: actor.id, ...rev },
        select: { userId: true, month: true, activations: true, revenue: true },
      })
      return { ...row, revenue: money(row.revenue) }
    },

    async synnefoNames(actor, { userId }) {
      requireAdmin(actor)
      const user = await prisma.user.findUnique({ where: { id: userId }, select: { id: true, name: true, email: true } })
      if (!user) throw ApiError.notFound('User not found')
      const since = new Date(now().getTime() - NAMES_LOOKBACK_MS)
      const [rows, open] = await Promise.all([
        side.nameRows(since),
        prisma.synnefoNameClaim.findMany({ where: { validTo: null, ...onSide }, select: { userId: true, nameKey: true, synnefoName: true, user: { select: { id: true, name: true } } } }),
      ])
      const seen = new Map()
      for (const r of rows) {
        const s = seen.get(r.key) ?? { name: r.name, count: 0 } // newest spelling first
        s.count += 1
        seen.set(r.key, s)
      }
      const holder = new Map(open.map((c) => [c.nameKey, c.user]))
      const all = [...seen.entries()].map(([key, s]) => ({ name: s.name, count: s.count, claimedBy: holder.get(key) ?? null })).sort((a, b) => b.count - a.count || a.name.localeCompare(b.name))
      return {
        current: open.find((c) => c.userId === user.id)?.synnefoName ?? null,
        suggestions: suggestNames(user, all).map((s) => ({ ...s, claimedBy: all.find((a) => a.name === s.name)?.claimedBy ?? null })),
        all,
      }
    },

    /**
     * Give a user a Synnefo name (or clear it). A name another user holds needs `handOver`: theirs ends now and this
     * user's starts now, so earlier months stay with them. Otherwise the claim starts after any earlier holder's
     * (from the beginning of time when nobody held it), so setting a name credits that person's history.
     * `mistake`: the user's current name was picked wrongly — it is removed outright (see below), not ended.
     */
    async setSynnefoName(actor, { userId, synnefoName, handOver = false, mistake = false }) {
      requireAdmin(actor)
      const user = await prisma.user.findUnique({ where: { id: userId }, select: { id: true, role: true } })
      if (!user || !side.roles.has(user.role)) throw ApiError.badRequest(`These Synnefo names are for ${side.who.toLowerCase()}s`)
      const key = nameKey(synnefoName)
      const at = now()
      return prisma.$transaction(async (tx) => {
        const mine = await tx.synnefoNameClaim.findFirst({ where: { userId, validTo: null, ...onSide } })
        if (key && mine?.nameKey === key) return { current: mine.synnefoName }
        if (key) {
          const theirs = await tx.synnefoNameClaim.findFirst({ where: { nameKey: key, validTo: null, userId: { not: userId }, ...onSide }, include: { user: { select: { name: true } } } })
          if (theirs && !handOver) throw ApiError.conflict(`This Synnefo name belongs to ${theirs.user.name}`)
          if (theirs) await tx.synnefoNameClaim.update({ where: { id: theirs.id }, data: { validTo: at } })
        }
        if (mine && mistake) {
          // The current name was a wrong pick (review I1): remove the claim as if it never was, and if it had been
          // handed over from someone, give it back to them — otherwise its history would stay with the wrong person.
          await tx.synnefoNameClaim.delete({ where: { id: mine.id } })
          const before = await tx.synnefoNameClaim.findFirst({ where: { nameKey: mine.nameKey, userId: { not: userId }, validTo: mine.validFrom, ...onSide } })
          const openNow = await tx.synnefoNameClaim.findFirst({ where: { nameKey: mine.nameKey, validTo: null, ...onSide } })
          if (before && !openNow && before.userId !== userId) await tx.synnefoNameClaim.update({ where: { id: before.id }, data: { validTo: null } })
        } else if (mine) await tx.synnefoNameClaim.update({ where: { id: mine.id }, data: { validTo: at } })
        if (!key) return { current: null }
        const earlier = await tx.synnefoNameClaim.findFirst({
          where: { nameKey: key, userId: { not: userId }, validTo: { not: null }, ...onSide },
          orderBy: { validTo: 'desc' },
          select: { validTo: true },
        })
        const validFrom = earlier?.validTo ?? EPOCH
        await tx.synnefoNameClaim.create({ data: { userId, synnefoName: synnefoName.trim().replace(/\s+/g, ' '), nameKey: key, validFrom, validTo: null, setById: actor.id } })
        return { current: synnefoName.trim().replace(/\s+/g, ' ') }
      })
    },
  }
}

export const salesDashboardService = createSalesDashboardService()
export const technicianDashboardService = createActivationDashboard(TECH_SIDE)
