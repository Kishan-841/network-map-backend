import { ApiError } from '../../lib/api-error.js'
import { prisma } from '../../lib/prisma.js'
import { istDay } from '../../lib/attendance.js'
import { silentTechnicians } from '../tracking/tracking-alerts.service.js'

/**
 * The web Today page for admins and area heads (owner, 30 Nov 2026): approvals waiting (admin),
 * today's field work, and things gone stale — a power job open over 2 days, an approved fibre cut
 * still missing its after photo after 1 day. A handful of indexed queries, so the page can poll.
 * Attendance comes from GET /attendance/team.
 */
export const STALE_JOB_HOURS = 48
export const STALE_CUT_HOURS = 24
const IST_MS = (5 * 60 + 30) * 60_000

const PERSON = { select: { id: true, name: true, role: true } }

/** ADMIN: everyone. AREA_HEAD: themselves and their technicians. Others: none. */
function teamScope(actor) {
  if (actor?.role === 'ADMIN') return {}
  if (actor?.role === 'AREA_HEAD') return { OR: [{ createdById: actor.id }, { createdBy: { role: 'TECHNICIAN', managerId: actor.id } }] }
  return null
}

function istTodayRange(now) {
  const day = istDay(now)
  const start = new Date(Date.parse(`${day}T00:00:00Z`) - IST_MS)
  return { gte: start, lt: new Date(start.getTime() + 24 * 3600_000) }
}

export function createFieldTodayService({ now = () => new Date() } = {}) {
  function scoped(actor) {
    const scope = teamScope(actor)
    if (!scope) throw ApiError.forbidden('Today is for admins and area heads')
    return scope
  }

  async function attention(scope, t, actor) {
    // No location for 30 min in an open day (part 7): the admin's all, an area head's own.
    const silentWhere = actor?.role === 'AREA_HEAD' ? { managerId: actor.id } : {}
    const [staleJobs, staleCuts, silent] = await Promise.all([
      prisma.powerJob.findMany({
        where: { AND: [{ status: 'OPEN', beforeAt: { lt: new Date(t - STALE_JOB_HOURS * 3600_000) } }, scope] },
        select: { id: true, buildingName: true, beforeAt: true, createdBy: PERSON, zone: { select: { name: true } } },
        orderBy: { beforeAt: 'asc' },
        take: 50,
      }),
      prisma.fiberCut.findMany({
        where: { AND: [{ status: 'APPROVED', decidedAt: { lt: new Date(t - STALE_CUT_HOURS * 3600_000) } }, scope] },
        select: { id: true, routeName: true, decidedAt: true, createdBy: PERSON, zone: { select: { name: true } } },
        orderBy: { decidedAt: 'asc' },
        take: 50,
      }),
      silentTechnicians(new Date(t), silentWhere),
    ])
    return { staleJobs, staleCuts, silent }
  }

  async function pending(actor) {
    if (actor.role !== 'ADMIN') return null
    const [fibreCuts, popReports] = await Promise.all([
      prisma.fiberCut.count({ where: { status: 'REPORTED' } }),
      prisma.popMaintenance.count({ where: { status: 'SUBMITTED' } }),
    ])
    return { fibreCuts, popReports }
  }

  const badgeOf = (p, a) => (p ? p.fibreCuts + p.popReports : 0) + a.staleJobs.length + a.staleCuts.length + a.silent.length

  return {
    async summary(actor) {
      const scope = scoped(actor)
      const t = now()
      const today = istTodayRange(t)
      const [p, a, started, finished, cuts] = await Promise.all([
        pending(actor),
        attention(scope, t.getTime(), actor),
        prisma.powerJob.findMany({
          where: { AND: [{ beforeAt: today }, scope] },
          select: { id: true, buildingName: true, status: true, beforeAt: true, beforeCustomers: true, createdBy: PERSON, zone: { select: { name: true } } },
          orderBy: { beforeAt: 'desc' },
          take: 100,
        }),
        prisma.powerJob.findMany({
          where: { AND: [{ afterAt: today, status: 'DONE' }, scope] },
          select: { id: true, buildingName: true, afterAt: true, beforeCustomers: true, afterCustomers: true, createdBy: PERSON, zone: { select: { name: true } } },
          orderBy: { afterAt: 'desc' },
          take: 100,
        }),
        prisma.fiberCut.findMany({
          where: { AND: [{ reportedAt: today }, scope] },
          select: { id: true, routeName: true, status: true, reportedAt: true, coreCount: true, createdBy: PERSON, zone: { select: { name: true } } },
          orderBy: { reportedAt: 'desc' },
          take: 100,
        }),
      ])
      return {
        at: t.toISOString(),
        pending: p,
        today: { powerJobsStarted: started, powerJobsFinished: finished, cutsReported: cuts },
        attention: { ...a, staleJobHours: STALE_JOB_HOURS, staleCutHours: STALE_CUT_HOURS },
        badge: badgeOf(p, a),
      }
    },
    /** Just the number for the sidebar / menu badge. */
    async badge(actor) {
      const scope = scoped(actor)
      const [p, a] = await Promise.all([pending(actor), attention(scope, now().getTime(), actor)])
      return { count: badgeOf(p, a) }
    },
  }
}

export const fieldTodayService = createFieldTodayService()
