import { prisma } from '../../lib/prisma.js'

const asDate = (day) => new Date(`${day}T00:00:00Z`)
const PERSON = { id: true, name: true, role: true }

export const attendanceRepository = {
  findDay: (userId, day) => prisma.attendanceDay.findUnique({ where: { userId_date: { userId, date: asDate(day) } }, include: { overrideBy: { select: PERSON } } }),
  /** Start: creates the row, or fills a row an earlier mark made. */
  start: (userId, day, data) =>
    prisma.attendanceDay.upsert({ where: { userId_date: { userId, date: asDate(day) } }, create: { userId, date: asDate(day), ...data }, update: data }),
  end: (id, data) => prisma.attendanceDay.update({ where: { id }, data }),
  range: (userIds, from, to) =>
    prisma.attendanceDay.findMany({
      where: { ...(userIds && { userId: { in: userIds } }), date: { gte: asDate(from), lte: asDate(to) } },
      include: { overrideBy: { select: PERSON } },
    }),
  mark: (userId, day, data) =>
    prisma.attendanceDay.upsert({ where: { userId_date: { userId, date: asDate(day) } }, create: { userId, date: asDate(day), ...data }, update: data }),
  findUser: (id) => prisma.user.findUnique({ where: { id }, select: { ...PERSON, managerId: true, teamLeaderId: true, isActive: true } }),
  /** Active people in the attendance roles, optionally limited to ids. */
  people: (roles, where = {}) =>
    prisma.user.findMany({ where: { role: { in: roles }, isActive: true, ...where }, select: { ...PERSON, employeeId: true }, orderBy: { name: 'asc' } }),
  holidays: (from, to) =>
    prisma.attendanceHoliday.findMany({ where: { ...(from && { date: { gte: asDate(from), lte: asDate(to) } }) }, orderBy: { date: 'asc' } }),
  addHoliday: (day, name) => prisma.attendanceHoliday.create({ data: { date: asDate(day), name } }),
  findHolidayByDate: (day) => prisma.attendanceHoliday.findUnique({ where: { date: asDate(day) } }),
  deleteHoliday: (id) => prisma.attendanceHoliday.delete({ where: { id } }),
  findHoliday: (id) => prisma.attendanceHoliday.findUnique({ where: { id } }),
  settings: () => prisma.attendanceSetting.findUnique({ where: { id: 'default' } }),
  saveSettings: (weeklyOff) =>
    prisma.attendanceSetting.upsert({ where: { id: 'default' }, create: { id: 'default', weeklyOff }, update: { weeklyOff } }),
  /** Rows whose selfies are due for deletion (part 2: 2 months). */
  withOldPhotos: (before) =>
    prisma.attendanceDay.findMany({
      where: { date: { lt: before }, OR: [{ startPhotoUrl: { not: null } }, { endPhotoUrl: { not: null } }] },
      select: { id: true, startPhotoUrl: true, endPhotoUrl: true },
      take: 500,
    }),
  clearPhotos: (id) => prisma.attendanceDay.update({ where: { id }, data: { startPhotoUrl: null, endPhotoUrl: null } }),
}
