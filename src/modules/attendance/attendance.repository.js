import { prisma } from '../../lib/prisma.js'

const asDate = (day) => new Date(`${day}T00:00:00Z`)
const PERSON = { id: true, name: true, role: true, employeeId: true }

export const attendanceRepository = {
  findUser: (id) => prisma.user.findUnique({ where: { id }, select: { ...PERSON, managerId: true, teamLeaderId: true, isActive: true } }),
  /** Active people in the attendance roles, optionally narrowed. */
  people: (roles, where = {}) => prisma.user.findMany({ where: { role: { in: roles }, isActive: true, ...where }, select: PERSON, orderBy: { name: 'asc' } }),
  /** Days copied from the HRMS, for these employee IDs. */
  hrmsDays: (employeeIds, from, to) =>
    employeeIds.length ? prisma.hrmsDay.findMany({ where: { employeeId: { in: employeeIds }, date: { gte: asDate(from), lte: asDate(to) } } }) : Promise.resolve([]),
  hrmsPeople: (employeeIds) => (employeeIds.length ? prisma.hrmsPerson.findMany({ where: { employeeId: { in: employeeIds } } }) : Promise.resolve([])),
  /** The old Start / End day rows whose selfies are due for deletion (2 months). */
  withOldPhotos: (before) =>
    prisma.attendanceDay.findMany({
      where: { date: { lt: before }, OR: [{ startPhotoUrl: { not: null } }, { endPhotoUrl: { not: null } }] },
      select: { id: true, startPhotoUrl: true, endPhotoUrl: true },
      take: 500,
    }),
  clearPhotos: (id) => prisma.attendanceDay.update({ where: { id }, data: { startPhotoUrl: null, endPhotoUrl: null } }),
}
