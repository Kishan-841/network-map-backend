import { prisma } from '../../lib/prisma.js'
import { deriveSegments } from './fiber-geometry.js'

export const FIBER_INCLUDE = {
  points: { orderBy: { sequence: 'asc' }, include: { pop: { select: { name: true } }, closure: { select: { code: true, kind: true, notes: true, splitters: { select: { id: true, ratio: true, location: true, fiberType: true } } } }, building: { select: { buildingName: true } }, splitter: { select: { id: true, code: true, ratio: true, fiberType: true, location: true } } } },
  segments: { orderBy: { sequence: 'asc' } },
  olt: { select: { id: true, name: true, pop: { select: { id: true, name: true } } } },
  operator: { select: { id: true, name: true } },
  zone: { select: { id: true, name: true } },
  createdBy: { select: { id: true, name: true } },
  fedBy: { select: { portNo: true, splitter: { select: { id: true, code: true, ratio: true, location: true, fiberType: true, closure: { select: { id: true, code: true } }, inputFiber: { select: { id: true, name: true } } } } } },
}

/**
 * What GET /fibers (the list) actually sends — see listFiber. The list used to
 * load each fiber's OLT, feed, creator and full segment rows only to throw
 * them away; at ~1,300 fibers that was most of its ~200 ms of database time.
 * Segments keep just the fields listFiber sends plus the two metre columns
 * shapeFiber totals. GET /fibers/:id still reads FIBER_INCLUDE in full.
 */
export const FIBER_LIST_INCLUDE = {
  points: FIBER_INCLUDE.points,
  segments: {
    orderBy: { sequence: 'asc' },
    select: { id: true, sequence: true, fromPointId: true, toPointId: true, isCut: true, mapMeters: true, fiberLaidMeters: true },
  },
  operator: FIBER_INCLUDE.operator,
  zone: FIBER_INCLUDE.zone,
}

export const fiberRepository = {
  list: (where = {}) => prisma.fiber.findMany({ where, orderBy: { name: 'asc' }, include: FIBER_LIST_INCLUDE }),
  /** The app's Network list: row fields + closure / splitter counts, no points. */
  async listSummary(where = {}) {
    const rows = await prisma.fiber.findMany({
      where,
      orderBy: { name: 'asc' },
      select: { id: true, name: true, coreCount: true, status: true, createdById: true, zone: { select: { id: true, name: true } } },
    })
    const counts = rows.length
      ? await prisma.fiberPoint.groupBy({
          by: ['fiberId', 'type'],
          where: { fiberId: { in: rows.map((r) => r.id) }, type: { in: ['CLOSURE', 'SPLITTER'] } },
          _count: { _all: true },
        })
      : []
    const byKey = new Map(counts.map((c) => [`${c.fiberId}:${c.type}`, c._count._all]))
    const of = (id, type) => byKey.get(`${id}:${type}`) ?? 0
    return rows.map((r) => ({ ...r, closureCount: of(r.id, 'CLOSURE'), splitterCount: of(r.id, 'SPLITTER') }))
  },
  /**
   * Slim rows for "Edit another": name or zone name contains `text`
   * (case-insensitive), by name; empty text = most recently changed first
   * (the editor's "where did someone last draw" fallback). `scope` last.
   */
  async search(text, limit, scope) {
    const match = text
      ? { OR: [{ name: { contains: text, mode: 'insensitive' } }, { zone: { name: { contains: text, mode: 'insensitive' } } }] }
      : {}
    const rows = await prisma.fiber.findMany({
      where: { AND: [match, scope] },
      orderBy: text ? { name: 'asc' } : { updatedAt: 'desc' },
      take: limit,
      select: {
        id: true,
        name: true,
        coreCount: true,
        zone: { select: { id: true, name: true } },
        points: { orderBy: { sequence: 'asc' }, take: 1, select: { latitude: true, longitude: true } },
      },
    })
    return rows.map(({ points, ...row }) => ({ ...row, start: points[0] ?? null }))
  },
  findById: (id, tx = prisma) => tx.fiber.findUnique({ where: { id }, include: FIBER_INCLUDE }),
  /** The same read, but only if the scope lets this reader have it. */
  findVisible: (id, where = {}) => prisma.fiber.findFirst({ where: { id, ...where }, include: FIBER_INCLUDE }),
  findByName: (name) => prisma.fiber.findFirst({ where: { name: { equals: name, mode: 'insensitive' } } }),
  // findUnique rejects null components in a compound unique key — guard rather than let Prisma throw.
  findUsingPort: (oltId, ponPort) =>
    oltId == null || ponPort == null ? null : prisma.fiber.findUnique({ where: { oltId_ponPort: { oltId, ponPort } } }),
  create: (data, tx = prisma) => tx.fiber.create({ data }),
  update: (id, data, tx = prisma) => tx.fiber.update({ where: { id }, data }),
  /**
   * `FiberPoint.splitterId` is RESTRICT, so the points go first; the splitters
   * that only ever existed as points on THIS line (no closure of their own) go
   * with them, and anything still attached to a closure is left alone.
   */
  delete: (id, lineSplitterIds = []) =>
    prisma.$transaction(async (tx) => {
      await tx.fiberPoint.deleteMany({ where: { fiberId: id } })
      if (lineSplitterIds.length) {
        await tx.splitter.deleteMany({ where: { id: { in: lineSplitterIds }, closureId: null } })
      }
      await tx.fiber.delete({ where: { id } })
    }),
  /** Replaces points and segments wholesale. `segments` items reference points by index. */
  async replaceGeometry(fiberId, points, segments, tx) {
    await tx.fiberSegment.deleteMany({ where: { fiberId } })
    await tx.fiberPoint.deleteMany({ where: { fiberId } })
    const created = []
    for (const [sequence, p] of points.entries()) {
      created.push(await tx.fiberPoint.create({ data: { fiberId, sequence, type: p.type, latitude: p.latitude, longitude: p.longitude, popId: p.popId ?? null, closureId: p.closureId ?? null, buildingId: p.buildingId ?? null, splitterId: p.splitterId ?? null } }))
    }
    for (const s of segments) {
      await tx.fiberSegment.create({ data: { fiberId, sequence: s.sequence, fromPointId: created[s.fromIndex].id, toPointId: created[s.toIndex].id, mapMeters: s.mapMeters, fiberLaidMeters: s.fiberLaidMeters ?? null, isCut: s.isCut ?? false, cutAt: s.cutAt ?? null, cutNote: s.cutNote ?? null } })
    }
    await fiberRepository.refreshBox(fiberId, tx)
  },
  /**
   * Store the box this fibre's points cover (null when it has none) — what
   * GET /fibers?bbox= intersects. Called after every write of its points.
   */
  async refreshBox(fiberId, tx = prisma) {
    const { _min: min, _max: max } = await tx.fiberPoint.aggregate({
      where: { fiberId },
      _min: { latitude: true, longitude: true },
      _max: { latitude: true, longitude: true },
    })
    await tx.fiber.update({
      where: { id: fiberId },
      data: { minLat: min.latitude, maxLat: max.latitude, minLng: min.longitude, maxLng: max.longitude },
    })
  },
  findSegment: (fiberId, segmentId) => prisma.fiberSegment.findFirst({ where: { id: segmentId, fiberId } }),
  updateSegment: (id, data) => prisma.fiberSegment.update({ where: { id }, data }),
  cutSegment: (fiberId, segmentId, note) => prisma.$transaction([
    prisma.fiberSegment.update({ where: { id: segmentId }, data: { isCut: true, cutAt: new Date(), cutNote: note ?? null } }),
    prisma.fiber.update({ where: { id: fiberId }, data: { status: 'CUT' } }),
  ]),
  restoreAll: (fiberId) => prisma.$transaction([
    prisma.fiberSegment.updateMany({ where: { fiberId }, data: { isCut: false, cutAt: null, cutNote: null } }),
    prisma.fiber.update({ where: { id: fiberId }, data: { status: 'LIVE' } }),
  ]),
  splittersFedBy: (fiberId) => prisma.splitter.findMany({ where: { inputFiberId: fiberId }, include: { closure: { select: { id: true, code: true } }, outputs: { orderBy: { portNo: 'asc' }, include: { toFiber: { select: { id: true, name: true, status: true, createdById: true, zoneId: true } }, toBuilding: { select: { id: true, buildingName: true } } } } } }),
  /** The SplitterOutput (with its splitter/closure/inputFiber) that feeds this fiber, or null. */
  fedBy: (fiberId) => prisma.fiber.findUnique({ where: { id: fiberId }, select: { fedBy: FIBER_INCLUDE.fedBy } }).then((r) => r?.fedBy ?? null),
}

async function movePointsAndRefreshBoxes(where, pos) {
  const { count } = await prisma.fiberPoint.updateMany({ where, data: pos })
  const fiberIds = [...new Set((await prisma.fiberPoint.findMany({ where, select: { fiberId: true } })).map((p) => p.fiberId))]
  for (const fiberId of fiberIds) await fiberRepository.refreshBox(fiberId)
  return count
}

export const fiberPointRepository = {
  // Moving a POP / closure moves the points of every fibre on it — and so
  // those fibres' boxes (GET /fibers?bbox=).
  updatePositionForPop: (popId, pos) => movePointsAndRefreshBoxes({ popId }, pos),
  updatePositionForClosure: (closureId, pos) => movePointsAndRefreshBoxes({ closureId }, pos),
  /** After an entity moved: recompute mapMeters of every segment on every fiber that touches it. */
  async recomputeSegmentsTouching(where) {
    const fiberIds = [...new Set((await prisma.fiberPoint.findMany({ where, select: { fiberId: true } })).map((p) => p.fiberId))]
    for (const fiberId of fiberIds) {
      const points = await prisma.fiberPoint.findMany({ where: { fiberId }, orderBy: { sequence: 'asc' } })
      for (const s of deriveSegments(points)) {
        await prisma.fiberSegment.updateMany({ where: { fiberId, sequence: s.sequence }, data: { mapMeters: s.mapMeters } })
      }
    }
  },
}
