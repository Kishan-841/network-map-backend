import { prisma } from '../../lib/prisma.js'
import { istDay } from '../../lib/attendance.js'
import { getPush } from '../../lib/push/index.js'
import { alertPlan, alertText, silenceOf } from '../../lib/tracking-alerts.js'

/**
 * GPS-off / silent-technician notifications (owner, 30 Nov 2026). Every 5 minutes: each technician
 * with an open day and no location for 30 minutes is "silent"; the technician is told (every 30 min,
 * at most 3 times) and their area head once. TrackingAlert remembers what was sent per silence.
 */
export const CHANNEL = 'alerts'
const IST_MS = (5 * 60 + 30) * 60_000

/** Technicians whose day is open today with their latest point — shared with the Today page. */
export async function openTechnicianDays(now, where = {}) {
  const today = istDay(now)
  const dayStart = new Date(Date.parse(`${today}T00:00:00Z`) - IST_MS)
  const days = await prisma.attendanceDay.findMany({
    where: { date: new Date(today), startedAt: { not: null }, endedAt: null, user: { role: 'TECHNICIAN', isActive: true, ...where } },
    select: { startedAt: true, endedAt: true, user: { select: { id: true, name: true, managerId: true } } },
  })
  const ids = days.map((d) => d.user.id)
  const lasts = ids.length
    ? await prisma.locationPoint.findMany({ where: { userId: { in: ids }, at: { gte: dayStart } }, distinct: ['userId'], orderBy: [{ userId: 'asc' }, { at: 'desc' }], select: { userId: true, at: true } })
    : []
  const lastOf = new Map(lasts.map((l) => [l.userId, l.at]))
  return days.map((d) => ({ day: { startedAt: d.startedAt, endedAt: d.endedAt }, user: d.user, lastAt: lastOf.get(d.user.id) ?? null }))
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
  async function sendTo(userIds, msg) {
    const tokens = await prisma.staffPushToken.findMany({ where: { userId: { in: userIds } }, select: { token: true } })
    if (!tokens.length) return 0
    const messages = tokens.map((t) => ({ to: t.token, channelId: CHANNEL, ...msg }))
    const tickets = await push.send(messages)
    const gone = tickets.flatMap((t, i) => (t?.status === 'error' && t.details?.error === 'DeviceNotRegistered' ? [messages[i].to] : []))
    if (gone.length) await prisma.staffPushToken.deleteMany({ where: { token: { in: gone } } })
    return messages.length
  }

  return {
    /** `only`: limit to these user ids (tests). */
    async run({ only } = {}) {
      const t = now()
      const rows = await openTechnicianDays(t, only ? { id: { in: only } } : {})
      let alerted = 0
      for (const r of rows) {
        const s = silenceOf({ day: r.day, lastAt: r.lastAt, now: t })
        if (!s) continue
        const alert = await prisma.trackingAlert.findUnique({ where: { userId_since: { userId: r.user.id, since: s.since } } })
        const plan = alertPlan(alert, s.since, t)
        if (!plan.technician && !plan.areaHead) continue
        const gpsOff = (await prisma.trackingEvent.count({ where: { userId: r.user.id, kind: 'GPS_OFF', at: { gt: s.since } } })) > 0
        const text = alertText({ name: r.user.name, since: s.since, gpsOff })
        const data = { kind: 'tracking-silent', userId: r.user.id }
        try {
          if (plan.technician) await sendTo([r.user.id], { ...text.technician, data })
          if (plan.areaHead && r.user.managerId) await sendTo([r.user.managerId], { ...text.areaHead, data })
        } catch (err) {
          // The push service is down: try again on the next run (nothing is recorded as sent).
          console.error('Tracking alert push failed:', err?.message)
          continue
        }
        await prisma.trackingAlert.upsert({
          where: { userId_since: { userId: r.user.id, since: s.since } },
          create: { userId: r.user.id, since: s.since, gpsOff, techCount: 1, techAt: t, headAt: plan.areaHead ? t : null },
          update: { gpsOff, ...(plan.technician && { techCount: { increment: 1 }, techAt: t }), ...(plan.areaHead && { headAt: t }) },
        })
        alerted += 1
      }
      return { checked: rows.length, alerted }
    },
  }
}
