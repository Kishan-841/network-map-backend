import { prisma } from '../../lib/prisma.js'
import { istDay } from '../../lib/attendance.js'
import { getPush } from '../../lib/push/index.js'
import { alertPlan, alertText, silenceOf } from '../../lib/tracking-alerts.js'
import { TRACKED_ROLES } from './tracking.service.js'
import { openHrmsDays } from './hrms-open-day.js'

/**
 * GPS-off / silent-person notifications (owner, 30 Nov 2026; sales executives 18 Dec; team leaders and
 * area heads 19 Dec, who are told themselves but no leader is). Every 5 minutes: each tracked person with an open day and no location for 30 minutes is "silent"; they
 * are told (every 30 min, at most 3 times) and their leader once — a technician's area head, a sales
 * executive's team leader. TrackingAlert remembers what was sent per silence.
 */
export const CHANNEL = 'alerts'
const IST_MS = (5 * 60 + 30) * 60_000

/**
 * Tracked people (technicians, sales executives, team leaders, area heads) whose day is open today — punched in and
 * not out, in the HRMS (29 Dec 2026) — with their latest point.
 * `roles` narrows it: the web Today page asks for technicians only.
 */
export async function openTrackedDays(now, where = {}, roles = TRACKED_ROLES) {
  const today = istDay(now)
  const dayStart = new Date(Date.parse(`${today}T00:00:00Z`) - IST_MS)
  const users = await prisma.user.findMany({
    where: { AND: [where, { role: { in: roles }, isActive: true, employeeId: { not: null } }] },
    select: { id: true, name: true, role: true, managerId: true, teamLeaderId: true, employeeId: true },
  })
  const open = await openHrmsDays(users.map((u) => u.employeeId), now)
  const days = users.flatMap(({ employeeId, ...user }) => (open.has(employeeId) ? [{ startedAt: open.get(employeeId), endedAt: null, user }] : []))
  const ids = days.map((d) => d.user.id)
  const lasts = ids.length
    ? await prisma.locationPoint.findMany({ where: { userId: { in: ids }, at: { gte: dayStart } }, distinct: ['userId'], orderBy: [{ userId: 'asc' }, { at: 'desc' }], select: { userId: true, at: true } })
    : []
  const lastOf = new Map(lasts.map((l) => [l.userId, l.at]))
  return days.map((d) => ({ day: { startedAt: d.startedAt, endedAt: d.endedAt }, user: d.user, lastAt: lastOf.get(d.user.id) ?? null }))
}

/** Technicians only — the web Today page (admins, area heads) is about technician field work. */
export const openTechnicianDays = (now, where = {}) => openTrackedDays(now, where, ['TECHNICIAN'])

/**
 * Who is told once about a silent person: a technician's area head, a sales executive's team leader.
 * A silent team leader or area head: nobody (addendum 19 Dec) — only they get their reminders.
 */
const leaderOf = (user) => {
  if (user.role === 'TECHNICIAN') return user.managerId
  if (user.role === 'SALES_EXECUTIVE') return user.teamLeaderId
  return null
}

/** Silent technicians in a scope ({} = all; { managerId } = one area head's). For the Today page. */
export async function silentTechnicians(now, where = {}) {
  const rows = await openTechnicianDays(now, where)
  return rows.flatMap((r) => {
    const s = silenceOf({ day: r.day, lastAt: r.lastAt, now })
    return s ? [{ user: { id: r.user.id, name: r.user.name }, since: s.since }] : []
  })
}

export function createTrackingAlerts({ push = getPush(), now = () => new Date() } = {}) {
  /**
   * true when someone was told — Expo accepted at least one message — or there is no phone to tell.
   * A refused push (e.g. no FCM key on the Expo project yet) is NOT told: the next check retries.
   */
  async function sendTo(userIds, msg) {
    const tokens = await prisma.staffPushToken.findMany({ where: { userId: { in: userIds } }, select: { token: true } })
    if (!tokens.length) return true
    const messages = tokens.map((t) => ({ to: t.token, channelId: CHANNEL, ...msg }))
    const tickets = await push.send(messages)
    const gone = tickets.flatMap((t, i) => (t?.status === 'error' && t.details?.error === 'DeviceNotRegistered' ? [messages[i].to] : []))
    if (gone.length) await prisma.staffPushToken.deleteMany({ where: { token: { in: gone } } })
    const refused = tickets.find((t) => t?.status === 'error' && t.details?.error !== 'DeviceNotRegistered')
    if (refused) console.error('Tracking alert push refused:', refused.details?.error, refused.message)
    return tickets.some((t) => t?.status === 'ok')
  }

  return {
    /** `only`: limit to these user ids (tests). */
    async run({ only } = {}) {
      const t = now()
      const rows = await openTrackedDays(t, only ? { id: { in: only } } : {})
      let alerted = 0
      for (const r of rows) {
        const s = silenceOf({ day: r.day, lastAt: r.lastAt, now: t })
        if (!s) continue
        const alert = await prisma.trackingAlert.findUnique({ where: { userId_since: { userId: r.user.id, since: s.since } } })
        const plan = alertPlan(alert, s.since, t)
        if (!plan.technician && !plan.areaHead) continue
        const gpsOff = (await prisma.trackingEvent.count({ where: { userId: r.user.id, kind: 'GPS_OFF', at: { gt: s.since } } })) > 0
        const text = alertText({ name: r.user.name, since: s.since, gpsOff, notRecording: +s.since === +r.day.startedAt })
        const data = { kind: 'tracking-silent', userId: r.user.id }
        let techTold = false
        let headTold = false
        try {
          if (plan.technician) techTold = await sendTo([r.user.id], { ...text.technician, data })
          // The `areaHead` part goes to the person's leader: area head, or a sales executive's team leader.
          if (plan.areaHead) headTold = leaderOf(r.user) ? await sendTo([leaderOf(r.user)], { ...text.areaHead, data }) : true
        } catch (err) {
          // The push service is down: try again on the next run (nothing is recorded as sent).
          console.error('Tracking alert push failed:', err?.message)
          continue
        }
        // Only what was really told is recorded; the rest is retried on the next check.
        if (!techTold && !headTold) continue
        await prisma.trackingAlert.upsert({
          where: { userId_since: { userId: r.user.id, since: s.since } },
          create: { userId: r.user.id, since: s.since, gpsOff, techCount: techTold ? 1 : 0, techAt: techTold ? t : null, headAt: headTold ? t : null },
          update: { gpsOff, ...(techTold && { techCount: { increment: 1 }, techAt: t }), ...(headTold && { headAt: t }) },
        })
        alerted += 1
      }
      return { checked: rows.length, alerted }
    },
  }
}
