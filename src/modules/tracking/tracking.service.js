import { ApiError } from '../../lib/api-error.js'
import { prisma } from '../../lib/prisma.js'
import { istDay } from '../../lib/attendance.js'
import { summarize } from '../../lib/tracking.js'
import { hrmsDayOpen } from './hrms-open-day.js'

/**
 * Technician tracking (part 7, spec docs/superpowers/specs/2026-11-30-technicians-07-tracking-design.md).
 * The phone sends a point every 15 minutes; each upload recomputes that day's summary (a few
 * dozen points), so reading a day or the team never computes. Points live 90 days.
 */
export const KEEP_DAYS = 90
const MAX_AGE_MS = 3 * 86400_000
const FUTURE_SLACK_MS = 5 * 60_000
const IST_MS = (5 * 60 + 30) * 60_000

const dayRange = (day) => {
  const start = new Date(Date.parse(`${day}T00:00:00Z`) - IST_MS)
  return { gte: start, lt: new Date(start.getTime() + 86400_000) }
}

/**
 * Roles whose phones send their location: technicians, sales executives (18 Dec 2026), team leaders
 * and area heads (19 Dec — spec addendum). Leaders are tracked AND lead a team.
 */
export const TRACKED_ROLES = ['TECHNICIAN', 'SALES_EXECUTIVE', 'TEAM_LEADER', 'AREA_HEAD']

/** Tracked roles with no team of their own: /tracking/team answers 403 for them. */
const NO_TEAM_ROLES = ['TECHNICIAN', 'SALES_EXECUTIVE']

/**
 * Whose team map this person sees (spec docs/superpowers/specs/2026-12-18-sales-exec-tracking-design.md
 * + addendum 19 Dec): the admin every tracked person (leaders included), an area head their
 * technicians, a team leader their sales executives (teamLeaderId), a sales manager theirs
 * (managerId). Leaders are checked BEFORE the tracked-self rule so they keep their team.
 */
function teamWhere(actor) {
  if (actor?.role === 'ADMIN') return { role: { in: TRACKED_ROLES } }
  if (actor?.role === 'AREA_HEAD') return { role: 'TECHNICIAN', managerId: actor.id }
  if (actor?.role === 'TEAM_LEADER') return { role: 'SALES_EXECUTIVE', teamLeaderId: actor.id }
  if (actor?.role === 'SALES_MANAGER') return { role: 'SALES_EXECUTIVE', managerId: actor.id }
  return null
}

/** Whose days this person may read: their team's, and their own when they are tracked. */
function followWhere(actor) {
  const team = teamWhere(actor)
  const self = TRACKED_ROLES.includes(actor?.role) ? { id: actor.id } : null
  if (team && self) return { OR: [team, self] }
  return team ?? self
}

/**
 * A technician's team is their area head (managerId); a sales executive's their team leader.
 * A leader's own row carries their own team, so the admin's team chip "X" shows X and X's people.
 */
function teamOf(u) {
  if (u.role === 'TECHNICIAN' && u.manager) return { id: u.manager.id, name: u.manager.name, kind: 'AREA_HEAD' }
  if (u.role === 'SALES_EXECUTIVE' && u.teamLeader) return { id: u.teamLeader.id, name: u.teamLeader.name, kind: 'TEAM_LEADER' }
  if (u.role === 'TEAM_LEADER' || u.role === 'AREA_HEAD') return { id: u.id, name: u.name, kind: u.role }
  return null
}

async function recomputeDay(userId, day) {
  const range = dayRange(day)
  const [points, events] = await Promise.all([
    prisma.locationPoint.findMany({ where: { userId, at: range }, orderBy: { at: 'asc' }, select: { at: true, latitude: true, longitude: true, accuracy: true } }),
    prisma.trackingEvent.findMany({ where: { userId, at: range }, select: { at: true, kind: true } }),
  ])
  const s = summarize(points, events)
  const data = { pointCount: s.pointCount, distanceMeters: s.distanceMeters, firstAt: s.firstAt, lastAt: s.lastAt, places: s.places, gaps: s.gaps }
  await prisma.trackingDay.upsert({ where: { userId_day: { userId, day } }, create: { userId, day, ...data }, update: data })
}

/**
 * Each person's newest point. Prisma's `distinct` reads every matching row and drops duplicates in
 * JS — up to 90 days of points per technician, every minute per open team map (audit, 1 Dec 2026).
 * DISTINCT ON uses the (userId, at) unique index instead.
 */
export function lastPoints(ids) {
  if (!ids.length) return Promise.resolve([])
  return prisma.$queryRaw`
    SELECT DISTINCT ON ("userId") "userId", "at", "latitude", "longitude", "accuracy"
    FROM "LocationPoint" WHERE "userId" = ANY(${ids})
    ORDER BY "userId", "at" DESC`
}

const emptyDay = (date) => ({ date, pointCount: 0, distanceMeters: 0, firstAt: null, lastAt: null, places: [], gaps: [] })

/** A phone clock this far off is corrected (2 min: below that it is just the network delay). */
const SKEW_MS = 2 * 60_000

export function createTrackingService({ now = () => new Date() } = {}) {
  /**
   * Keep what can be saved, skip the rest: one bad item used to refuse the whole upload, and the
   * phone then re-sent that same batch forever (audit, 1 Dec 2026). A phone whose clock is wrong
   * sends `sentAt` (its own "now"); every time is shifted by that difference first.
   */
  function usable(list, shift) {
    const t = now().getTime()
    return list
      .map((x) => ({ ...x, at: new Date(new Date(x.at).getTime() + shift) }))
      .filter((x) => !Number.isNaN(x.at.getTime()) && x.at.getTime() <= t + FUTURE_SLACK_MS && x.at.getTime() >= t - MAX_AGE_MS)
  }

  return {
    async savePoints(actor, { points = [], events = [], sentAt }) {
      if (!TRACKED_ROLES.includes(actor?.role)) throw ApiError.forbidden('Only technicians, sales executives, team leaders and area heads send their location')
      const off = sentAt ? now().getTime() - new Date(sentAt).getTime() : 0
      const shift = Number.isFinite(off) && Math.abs(off) > SKEW_MS ? off : 0
      const okPoints = usable(points, shift)
      const okEvents = usable(events, shift)
      const skipped = points.length - okPoints.length + events.length - okEvents.length
      const [p] = await prisma.$transaction([
        prisma.locationPoint.createMany({
          data: okPoints.map((x) => ({ userId: actor.id, at: x.at, latitude: x.latitude, longitude: x.longitude, accuracy: x.accuracy ?? null })),
          skipDuplicates: true,
        }),
        prisma.trackingEvent.createMany({ data: okEvents.map((e) => ({ userId: actor.id, at: e.at, kind: e.kind })), skipDuplicates: true }),
      ])
      const days = [...new Set([...okPoints, ...okEvents].map((x) => istDay(x.at)))]
      for (const day of days) await recomputeDay(actor.id, day)
      return { saved: p.count, skipped, days, dayOpen: await hrmsDayOpen(actor.id, now()) }
    },

    /** Each person this actor follows, with their role, team, last point and today's summary. */
    async team(actor) {
      const where = teamWhere(actor)
      if (!where || NO_TEAM_ROLES.includes(actor.role)) throw ApiError.forbidden('No team to follow for your role')
      const people = await prisma.user.findMany({
        where: { ...where, isActive: true },
        select: { id: true, name: true, role: true, manager: { select: { id: true, name: true } }, teamLeader: { select: { id: true, name: true } } },
        orderBy: { name: 'asc' },
      })
      const ids = people.map((u) => u.id)
      const today = istDay(now())
      const [lasts, days] = await Promise.all([
        lastPoints(ids),
        prisma.trackingDay.findMany({ where: { userId: { in: ids }, day: today } }),
      ])
      const lastOf = new Map(lasts.map((l) => [l.userId, l]))
      const dayOf = new Map(days.map((d) => [d.userId, d]))
      return {
        today,
        rows: people.map((u) => {
          const l = lastOf.get(u.id)
          const d = dayOf.get(u.id)
          return {
            user: { id: u.id, name: u.name, role: u.role },
            team: teamOf(u),
            last: l ? { at: l.at, latitude: l.latitude, longitude: l.longitude, accuracy: l.accuracy } : null,
            today: d ? { distanceMeters: d.distanceMeters, pointCount: d.pointCount, firstAt: d.firstAt, lastAt: d.lastAt, gaps: d.gaps } : null,
          }
        }),
      }
    },

    async day(actor, { userId, date }) {
      const where = followWhere(actor)
      if (!where) throw ApiError.forbidden('No tracking for your role')
      const user = await prisma.user.findFirst({ where: { AND: [{ id: userId }, where] }, select: { id: true, name: true } })
      if (!user) throw ApiError.notFound('Person not found')
      const d = await prisma.trackingDay.findUnique({ where: { userId_day: { userId, day: date } } })
      const body = d
        ? { date, pointCount: d.pointCount, distanceMeters: d.distanceMeters, firstAt: d.firstAt, lastAt: d.lastAt, places: d.places, gaps: d.gaps }
        : emptyDay(date)
      return { user, ...body }
    },
  }
}

/** Daily: points and events older than 90 days go; each day's summary stays. */
export async function sweepOldTracking(at = new Date()) {
  const before = new Date(at.getTime() - KEEP_DAYS * 86400_000)
  const [p, e] = await Promise.all([prisma.locationPoint.deleteMany({ where: { at: { lt: before } } }), prisma.trackingEvent.deleteMany({ where: { at: { lt: before } } })])
  return { points: p.count, events: e.count }
}

export const trackingService = createTrackingService()
