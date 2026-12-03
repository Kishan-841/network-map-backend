import { prisma } from '../../lib/prisma.js'

const outputsWithTargets = {
  orderBy: { portNo: 'asc' },
  include: {
    toFiber: { select: { id: true, name: true, status: true } },
    toBuilding: { select: { id: true, buildingName: true } },
  },
}

// A fiber as the splitter screens show it — with zoneId/createdById so the
// service can drop the ones the reader could not open (canSeeFiber).
const fiberForReader = { id: true, name: true, status: true, zoneId: true, createdById: true }

const splitterReadInclude = {
  closure: { select: { id: true, code: true } },
  // A splitter fitted inside a building (24 Nov 2026).
  building: { select: { id: true, buildingName: true } },
  wing: { select: { id: true, name: true } },
  inputFiber: { select: fiberForReader },
  // A splitter placed on a line has no closure; the fiber it sits on is its place.
  points: { select: { fiber: { select: fiberForReader } } },
  outputs: { select: { portNo: true, toFiberId: true, toBuildingId: true } },
}

const withDetail = {
  cables: { orderBy: [{ direction: 'asc' }, { position: 'asc' }] },
  splitters: { include: { outputs: outputsWithTargets } },
  building: true,
  createdBy: { select: { id: true, name: true } },
  _count: { select: { points: true } },
}

// Repositories are plain objects — `this` is unreliable inside their method
// values, so this lives as a standalone function and both `fibersThrough`
// and `fibersEndingAt` call it directly.
async function fibersThrough(closureId) {
  const points = await prisma.fiberPoint.findMany({
    where: { closureId },
    include: { fiber: { select: { id: true, name: true, coreCount: true, status: true, createdById: true, zoneId: true } } },
  })
  const maxSeqs = await prisma.fiberPoint.groupBy({
    by: ['fiberId'],
    where: { fiberId: { in: points.map((p) => p.fiberId) } },
    _max: { sequence: true },
  })
  const maxOf = Object.fromEntries(maxSeqs.map((m) => [m.fiberId, m._max.sequence]))
  return points.map((p) => ({ fiber: p.fiber, pointSeq: p.sequence, maxSeq: maxOf[p.fiberId] }))
}

export const closureRepository = {
  // Only what listClosures returns: it used to load every splitter's outputs with their fibres and
  // buildings and each closure's full building row, then drop them (audit, 1 Dec 2026).
  list: (where = {}) =>
    prisma.closure.findMany({
      where,
      orderBy: { code: 'asc' },
      include: {
        cables: withDetail.cables,
        splitters: { select: { id: true, ratio: true } },
        building: { select: { id: true, buildingName: true } },
        _count: withDetail._count,
      },
    }),
  findById: (id) => prisma.closure.findUnique({ where: { id }, include: withDetail }),
  /** Who made a closure / splitter — for the creator-may-edit rule. */
  closureCreatorId: async (id) =>
    (await prisma.closure.findUnique({ where: { id }, select: { createdById: true } }))?.createdById ?? null,
  splitterCreatorId: async (id) =>
    (await prisma.splitter.findUnique({ where: { id }, select: { createdById: true } }))?.createdById ?? null,
  findVisible: (id, where = {}) => prisma.closure.findFirst({ where: { id, ...where }, include: withDetail }),
  create: (data, tx = prisma) => tx.closure.create({ data, include: withDetail }),
  update: (id, data, tx = prisma) => tx.closure.update({ where: { id }, data, include: withDetail }),
  delete: (id) => prisma.closure.delete({ where: { id } }),

  fibersThrough,
  /** Just enough of a fiber to decide whether the reader may use it. */
  findFiberOwner: (id) =>
    prisma.fiber.findUnique({ where: { id }, select: { id: true, createdById: true, zoneId: true } }),
  fibersEndingAt: async (closureId) =>
    (await fibersThrough(closureId)).filter((x) => x.pointSeq === x.maxSeq).map((x) => x.fiber),

  // `tx` so a splitter minted as part of a fiber save shares that transaction.
  createSplitter: (data, portCount, tx = prisma) =>
    tx.splitter.create({
      data: {
        ...data,
        outputs: { create: Array.from({ length: portCount }, (_, i) => ({ portNo: i + 1 })) },
      },
      include: { outputs: outputsWithTargets },
    }),
  findSplitterById: (id) => prisma.splitter.findUnique({ where: { id }, include: { outputs: true, _count: { select: { points: true } } } }),
  findSplitterVisible: (id, where = {}) =>
    prisma.splitter.findFirst({ where: { id, ...where }, include: { outputs: true, _count: { select: { points: true } } } }),
  updateSplitter: (id, data, newPortCount) => {
    if (!newPortCount) return prisma.splitter.update({ where: { id }, data, include: { outputs: true } })
    return prisma.$transaction(async (tx) => {
      const splitter = await tx.splitter.update({ where: { id }, data, include: { outputs: true } })
      await tx.splitterOutput.deleteMany({ where: { splitterId: id, portNo: { gt: newPortCount } } })
      await tx.splitterOutput.createMany({
        data: Array.from({ length: newPortCount }, (_, i) => ({ splitterId: id, portNo: i + 1 })),
        skipDuplicates: true,
      })
      return tx.splitter.findUnique({ where: { id }, include: { outputs: true } })
    })
  },
  deleteSplitter: (id) => prisma.splitter.delete({ where: { id } }),

  /** The Splitters page. `where` is the reader's splitterScope. */
  listSplitters: (where = {}) =>
    prisma.splitter.findMany({
      where,
      orderBy: { createdAt: 'desc' },
      include: splitterReadInclude,
    }),
  /** One splitter in full, or null when the reader may not see it. */
  findSplitterDetail: (id, where = {}) =>
    prisma.splitter.findFirst({
      where: { id, ...where },
      include: {
        ...splitterReadInclude,
        outputs: {
          orderBy: { portNo: 'asc' },
          include: { toFiber: { select: fiberForReader }, toBuilding: { select: { id: true, buildingName: true } } },
        },
        createdBy: { select: { id: true, name: true } },
      },
    }),
  // Just enough to decide whether a splitter output may point at this building.
  /** A building a splitter may go in: its visibility fields and its wings' ids. */
  findBuildingForSplitter: (id) =>
    prisma.building.findUnique({
      where: { id },
      select: { id: true, source: true, permissionApproval: true, latitude: true, longitude: true, wings: { select: { id: true } } },
    }),
  findWing: (id) => prisma.buildingWing.findUnique({ where: { id }, select: { id: true, buildingId: true } }),
  findBuildingForOutput: (id) =>
    prisma.building.findUnique({ where: { id }, select: { id: true, source: true, permissionApproval: true } }),
  updateOutput: (splitterId, portNo, data, tx = prisma) =>
    tx.splitterOutput.update({ where: { splitterId_portNo: { splitterId, portNo } }, data }),

  // Consumed by a later task's service (fiber module), not this one.
  findManyWithSplitters: (ids) =>
    prisma.closure.findMany({ where: { id: { in: ids } }, include: { splitters: { include: { outputs: true } } } }),
  claimSplitterInput: (closureId, fiberId, tx = prisma) =>
    tx.splitter.updateMany({ where: { closureId, inputFiberId: null }, data: { inputFiberId: fiberId } }),
}
