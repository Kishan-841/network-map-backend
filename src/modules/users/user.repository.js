import { prisma } from '../../lib/prisma.js'

export const userRepository = {
  findByEmail: (email) =>
    prisma.user.findUnique({ where: { email }, include: {
      assignedZones: { select: { id: true, name: true } },
      pincodes: { select: { pincode: true, cityId: true, city: { select: { name: true } } } },
    } }),
  findByEmailInsensitive: (email) =>
    prisma.user.findFirst({ where: { email: { equals: email, mode: 'insensitive' } } }),
  /** Every user whose email is one of these, case-insensitive — one query for a whole sheet. */
  findByEmailsInsensitive: (emails) =>
    emails.length ? prisma.user.findMany({ where: { email: { in: emails, mode: 'insensitive' } } }) : Promise.resolve([]),
  /** What every signed-in request needs (requireAuth) — no pincodes, no profile (audit, 1 Dec 2026). */
  findForAuth: (id) =>
    prisma.user.findUnique({
      where: { id },
      select: { id: true, role: true, isActive: true, canManageFiber: true, canEditBuildings: true, assignedZones: { select: { id: true } } },
    }),
  findById: (id) =>
    prisma.user.findUnique({ where: { id }, include: {
      assignedZones: { select: { id: true, name: true } },
      pincodes: { select: { pincode: true, cityId: true, city: { select: { name: true } } } },
    } }),
  create: (data) =>
    prisma.user.create({
      data,
      include: {
        assignedZones: { select: { id: true, name: true } },
        pincodes: { select: { pincode: true, cityId: true, city: { select: { name: true } } } },
      },
    }),
  list: () =>
    prisma.user.findMany({
      orderBy: { createdAt: 'desc' },
      include: {
        assignedZones: { select: { id: true, name: true } },
        pincodes: { select: { pincode: true, cityId: true, city: { select: { name: true } } } },
      },
    }),
  paged: ({ where, skip, take }) =>
    prisma.user.findMany({
      where,
      orderBy: { createdAt: 'desc' },
      skip,
      take,
      include: {
        assignedZones: { select: { id: true, name: true } },
        pincodes: { select: { pincode: true, cityId: true, city: { select: { name: true } } } },
      },
    }),
  count: (where) => prisma.user.count({ where }),
  /** Every login holding this employee ID (several only when they share a name). */
  findByEmployeeId: (employeeId) =>
    prisma.user.findMany({ where: { employeeId }, select: { id: true, name: true, employeeId: true } }),
  /** Every login, active or not — what a sheet of names is matched against. */
  listForEmployeeIds: () =>
    prisma.user.findMany({ select: { id: true, name: true, email: true, role: true, isActive: true, employeeId: true } }),
  /// Acquisition agent's covered pincodes + city (empty for other roles).
  assignedPincodes: (userId) =>
    prisma.userPincode.findMany({
      where: { userId },
      select: { pincode: true, cityId: true },
    }),
  assignedZoneIds: (userId) =>
    prisma.zone
      .findMany({ where: { assignedUsers: { some: { id: userId } } }, select: { id: true } })
      .then((rows) => rows.map((row) => row.id)),
  /// A demoted MANAGER leaves no Surveyor reporting to a non-manager.
  /** How many technicians report to this area head. */
  countTechniciansOf: (managerId) => prisma.user.count({ where: { managerId, role: 'TECHNICIAN' } }),
  clearSurveyorReports: (managerId) =>
    prisma.user.updateMany({ where: { managerId, role: 'SURVEYOR' }, data: { managerId: null } }),
  update: (id, data) =>
    prisma.user.update({
      where: { id },
      data,
      include: {
        assignedZones: { select: { id: true, name: true } },
        pincodes: { select: { pincode: true, cityId: true, city: { select: { name: true } } } },
      },
    }),
}
