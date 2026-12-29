import { prisma } from '../../lib/prisma.js'
import { istDay } from '../../lib/attendance.js'

/**
 * Whose working day is open, from the HRMS copy (29 Dec 2026): punched in today and not out. The phone records its
 * route only while the day is open.
 */

/** A copy older than this can't say who is still at work: nobody is called silent on it. */
const FRESH_MS = 45 * 60_000

/** employeeId → when they punched in today, for those still at work. */
export async function openHrmsDays(employeeIds, now) {
  if (!employeeIds.length) return new Map()
  const [days, people] = await Promise.all([
    prisma.hrmsDay.findMany({ where: { employeeId: { in: employeeIds }, date: new Date(istDay(now)), inAt: { not: null }, outAt: null }, select: { employeeId: true, inAt: true } }),
    prisma.hrmsPerson.findMany({ where: { employeeId: { in: employeeIds }, syncedAt: { gte: new Date(now.getTime() - FRESH_MS) } }, select: { employeeId: true } }),
  ])
  const fresh = new Set(people.map((p) => p.employeeId))
  return new Map(days.filter((d) => fresh.has(d.employeeId)).map((d) => [d.employeeId, d.inAt]))
}

/**
 * Told to the phone with every upload: false once they have punched out, so it stops recording by itself (punching out
 * in the HRMS never touches the app). null = we don't know; the phone carries on.
 */
export async function hrmsDayOpen(userId, now) {
  const user = await prisma.user.findUnique({ where: { id: userId }, select: { employeeId: true } })
  if (!user?.employeeId) return null
  const day = await prisma.hrmsDay.findUnique({ where: { employeeId_date: { employeeId: user.employeeId, date: new Date(istDay(now)) } }, select: { inAt: true, outAt: true } })
  if (!day?.inAt) return null
  return !day.outAt
}
