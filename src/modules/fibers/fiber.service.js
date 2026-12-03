import { Prisma } from '@prisma/client'
import { isVisibleBuilding } from '../../lib/building-source.js'
import { ApiError } from '../../lib/api-error.js'
import { prisma } from '../../lib/prisma.js'
import { pathMeters } from '../../lib/fiber-geo.js'
import { getStorageProvider } from '../../lib/storage/index.js'
import { nextFiberName, nextClosureCode, nextSplitterCode } from '../../lib/sequences.js'
import { deriveSegments, carryForward, keyedSegments } from './fiber-geometry.js'
import { collectDownstream } from './fiber-downstream.js'
import { canSeeFiber, closureScope, popZoneScope, splitterScope, zoneScope } from '../../lib/visibility.js'
import { fiberRepository } from './fiber.repository.js'
import { closureRepository } from '../closures/closure.repository.js'
import { RATIO_PORTS } from '../closures/closure.schemas.js'
import { popRepository } from '../pops/pop.repository.js'
import { buildingRepository } from '../buildings/building.repository.js'
import { userRepository } from '../users/user.repository.js'
import { zoneRepository } from '../zones/zone.repository.js'
import { cableWrites } from '../closures/closure-cables.js'

const RATIO_LABEL = { R1_2: '1:2', R1_4: '1:4', R1_6: '1:6', R1_8: '1:8', R1_16: '1:16' }

export function shapeFiber(fiber, extras = {}) {
  const points = fiber.points.map((p) => {
    // A SPLITTER point IS the splitter; a CLOSURE point may still carry a
    // legacy one attached to the closure. Either way the same four fields
    // describe it, so the client reads one shape.
    const splitter = p.splitter ?? p.closure?.splitters?.[0] ?? null
    return {
      ...p,
      label: p.pop?.name ?? p.closure?.code ?? p.building?.buildingName ?? p.splitter?.code ?? null,
      splitter: splitter ? RATIO_LABEL[splitter.ratio] : null,
      splitterId: splitter?.id ?? null,
      splitterRatio: splitter?.ratio ?? null,
      splitterLocation: splitter?.location ?? null,
      splitterFiberType: splitter?.fiberType ?? null,
      kind: p.closure?.kind ?? null,
    }
  })
  return {
    ...fiber,
    points,
    totals: {
      mapMeters: fiber.segments.reduce((n, s) => n + s.mapMeters, 0),
      fiberLaidMeters: fiber.segments.reduce((n, s) => n + (s.fiberLaidMeters ?? 0), 0),
      closureCount: points.filter((p) => p.type === 'CLOSURE').length,
      splitterCount: points.filter((p) => p.type === 'SPLITTER').length,
      pathMeters: pathMeters(points),
    },
    ...extras,
  }
}

/**
 * A fiber as the LIST sends it: what the map, the fiber table and the editor's
 * opening state read — nothing more. The list carries every fiber with every
 * point, and its feed info, OLT, creator, totals and segment metres were 2/3
 * of a 4 MB response that is refetched after every save. `GET /fibers/:id`
 * still returns the fiber in full.
 */
export function listFiber({ totals, fedBy, olt, createdBy, points, segments, ...fiber }) {
  return {
    ...fiber,
    points: points.map(({ fiberId, pop, building, closure, ...point }) => ({
      // Empty references are left out, not sent as null: a plain waypoint
      // carried ten `"…":null` keys, a third of the response. Every reader
      // treats a missing key like null (`?.`, `??`, truthiness).
      ...Object.fromEntries(Object.entries(point).filter(([, value]) => value !== null)),
      // The editor's opening state keeps a closure's notes (draft.js).
      ...(closure ? { closure: { notes: closure.notes ?? null } } : {}),
    })),
    segments: segments.map(({ id, sequence, fromPointId, toPointId, isCut }) => ({ id, sequence, fromPointId, toPointId, isCut })),
  }
}

export function createFiberService(deps) {
  const { fiberRepository, closureRepository, popRepository, buildingRepository, zoneRepository, userRepository, storage, sequences, prisma } = deps

  async function assertNameFree(name, selfId) {
    const clash = await fiberRepository.findByName(name)
    if (clash && clash.id !== selfId) throw ApiError.conflict('A fiber with this name already exists')
  }

  // Stored URLs are rendered as <img src> — only accept files that came from
  // our own uploads API (blocks javascript:/foreign URLs), like buildings do.
  function assertOwnedImages(images) {
    for (const url of images ?? []) {
      if (!storage?.keyFromUrl(url)) {
        throw ApiError.badRequest('Image URL must come from the uploads API')
      }
    }
  }

  /** Edits echo back the signed URLs we served — store the canonical form. */
  function canonicalImages(data) {
    // Prisma needs DbNull (not JS null) to clear a Json? column to SQL NULL.
    if (data.images === null) return { ...data, images: Prisma.DbNull }
    if (!data.images || !storage?.canonicalUrl) return data
    return { ...data, images: data.images.map((url) => storage.canonicalUrl(url)) }
  }

  /** A drawn closure's photos, checked and made canonical — or nothing at all. */
  function closureImagesOf(images) {
    if (!images) return {}
    assertOwnedImages(images)
    return { images: canonicalImages({ images }).images }
  }

  /**
   * Same rule as building photos: the stored URL is the object's identity, the
   * link handed to a browser is short-lived and signed.
   */
  async function signImages(fiber) {
    if (!fiber?.images?.length || !storage?.readUrl) return fiber
    return { ...fiber, images: await Promise.all(fiber.images.map((u) => storage.readUrl(u))) }
  }

  /**
   * `owner` is who anything minted here belongs to — the fiber's owner, not
   * whoever pressed Save, so an ADMIN adding a closure to a surveyor's line
   * leaves the surveyor able to see what is on their own cable. An existing
   * POP/closure/splitter must be one the actor may see — its zone, or theirs —
   * unless it is already on this line (`onLine`): re-saving a fiber someone
   * else extended must not fail.
   */
  async function resolvePoints(points, fiberId, tx, { actor, owner, onLine = new Set() }) {
    // Already on the line? Read it as it is. Otherwise it has to be in scope.
    const reach = (id, findById, findVisible, scope) =>
      onLine.has(id) ? findById(id) : findVisible(id, scope)
    // Typed points take the entity's coordinates; new closures/POPs are created here (spec §2.12 steps 2–3).
    const out = []
    for (const p of points) {
      if (p.type === 'WAYPOINT') {
        out.push({ type: 'WAYPOINT', latitude: p.latitude, longitude: p.longitude })
        continue
      }
      if (p.type === 'POP') {
        const pop = p.newPop
          ? await popRepository.create(
              { name: p.newPop.name, latitude: p.latitude, longitude: p.longitude, createdById: owner },
              tx,
            )
          : await reach(p.popId, popRepository.findById, popRepository.findVisible, popZoneScope(actor))
        if (!pop) throw ApiError.badRequest('POP does not exist')
        out.push({ type: 'POP', popId: pop.id, latitude: pop.latitude, longitude: pop.longitude })
      } else if (p.type === 'CLOSURE') {
        const closure = p.newClosure
          ? await closureRepository.create(
              {
                code: await sequences.nextClosureCode(tx),
                latitude: p.latitude,
                longitude: p.longitude,
                kind: p.newClosure.kind ?? null,
                notes: p.newClosure.notes ?? null,
                fiberType: p.newClosure.fiberType ?? null,
                tubeCount: p.newClosure.tubeCount ?? null,
                inCoreCount: p.newClosure.inCoreCount ?? null,
                outCoreCount: p.newClosure.outCoreCount ?? null,
                ...(p.newClosure.cables ? { cables: cableWrites(p.newClosure.cables, 'create') } : {}),
                // Same rule as the closure form: our own uploads, stored canonical.
                ...closureImagesOf(p.newClosure.images),
                createdById: owner,
              },
              tx,
            )
          : await reach(
              p.closureId,
              closureRepository.findById,
              closureRepository.findVisible,
              closureScope(actor),
            )
        if (!closure) throw ApiError.badRequest('Closure does not exist')
        out.push({ type: 'CLOSURE', closureId: closure.id, latitude: closure.latitude, longitude: closure.longitude })
      } else if (p.type === 'SPLITTER') {
        const splitter = p.newSplitter
          ? await closureRepository.createSplitter(
              {
                code: await sequences.nextSplitterCode(tx),
                latitude: p.latitude,
                longitude: p.longitude,
                ratio: p.newSplitter.ratio,
                location: p.newSplitter.location ?? 'S1',
                fiberType: p.newSplitter.fiberType ?? null,
                // The line it sits on is the line that feeds it.
                inputFiberId: fiberId,
                closureId: null,
                createdById: owner,
              },
              RATIO_PORTS[p.newSplitter.ratio],
              tx,
            )
          : await reach(
              p.splitterId,
              closureRepository.findSplitterById,
              closureRepository.findSplitterVisible,
              splitterScope(actor),
            )
        if (!splitter) throw ApiError.badRequest('Splitter does not exist')
        out.push({
          type: 'SPLITTER',
          splitterId: splitter.id,
          latitude: splitter.latitude,
          longitude: splitter.longitude,
        })
      } else {
        const b = await buildingRepository.findById(p.buildingId)
        // A society not yet approved is not part of the network's registry.
        if (!b || !isVisibleBuilding(b)) throw ApiError.badRequest('Building does not exist')
        out.push({ type: 'BUILDING', buildingId: b.id, latitude: b.latitude, longitude: b.longitude })
      }
    }
    return out
  }

  async function assertPort(data, selfId, { actor, keptOltId } = {}) {
    if (data.oltId == null) return
    // The OLT is only as visible as the POP it stands in — unless the fiber
    // already sits on this port, which a PATCH elsewhere must not disturb.
    const olt =
      data.oltId === keptOltId
        ? await popRepository.findOltById(data.oltId)
        : await popRepository.findOltVisible(data.oltId, popZoneScope(actor))
    if (!olt) throw ApiError.badRequest('OLT does not exist')
    if (data.ponPort > olt.ponPortCount) throw ApiError.badRequest(`OLT has only ${olt.ponPortCount} PON ports`)
    const taken = await fiberRepository.findUsingPort(data.oltId, data.ponPort)
    if (taken && taken.id !== selfId) throw ApiError.conflict(`Port ${data.ponPort} already feeds ${taken.name}`)
  }

  /**
   * A splitter may sit on any closure of a line, so there is no placement rule
   * left — only the ownership of the output a fed fiber claims.
   */
  async function assertSplitterRules(points, fromSplitterOutput, selfId, { actor, keptSplitterId } = {}) {
    if (!fromSplitterOutput) return
    const splitter =
      fromSplitterOutput.splitterId === keptSplitterId
        ? await closureRepository.findSplitterById(fromSplitterOutput.splitterId)
        : await closureRepository.findSplitterVisible(fromSplitterOutput.splitterId, splitterScope(actor))
    if (!splitter) throw ApiError.badRequest('Splitter does not exist')
    const output = splitter.outputs.find((o) => o.portNo === fromSplitterOutput.portNo)
    if (!output) throw ApiError.badRequest('That splitter has no such output')
    if (output.toFiberId && output.toFiberId !== selfId) {
      throw ApiError.conflict(`Output ${output.portNo} already feeds another fiber`)
    }
    // A splitter on a closure is reached at that closure; one dropped on a line
    // is reached at its own point.
    if (splitter.closureId) {
      if (points[0]?.closureId !== splitter.closureId) {
        throw ApiError.badRequest('A fiber fed by a splitter must start at that closure')
      }
    } else if (points[0]?.splitterId !== splitter.id) {
      throw ApiError.badRequest('A fiber fed by a splitter must start at that splitter')
    }
  }

  function applyLaid(segments, laid) {
    if (laid == null) return segments
    if (laid.length !== segments.length) {
      throw ApiError.badRequest(`Expected ${segments.length} segment values, got ${laid.length}`)
    }
    return segments.map((s, i) => ({ ...s, fiberLaidMeters: laid[i] ?? s.fiberLaidMeters }))
  }

  /**
   * The feed an edit ends up with. An absent key keeps the stored one (it still
   * has to satisfy the "starts at the splitter's closure" rule); an explicit
   * null is a detach, so it inherits nothing.
   */
  const mergedFeed = (data, oldFiber) => {
    if (data.fromSplitterOutput !== undefined) return data.fromSplitterOutput
    return oldFiber?.fedBy ? { splitterId: oldFiber.fedBy.splitter.id, portNo: oldFiber.fedBy.portNo } : null
  }

  async function saveGeometry(fiberId, rawPoints, data, oldFiber, tx, { actor, owner }) {
    const onLine = new Set(
      (oldFiber?.points ?? []).flatMap((p) => [p.popId, p.closureId, p.splitterId]).filter(Boolean),
    )
    const points = await resolvePoints(rawPoints, fiberId, tx, { actor, owner, onLine })
    await assertSplitterRules(points, mergedFeed(data, oldFiber), fiberId, {
      actor,
      keptSplitterId: oldFiber?.fedBy?.splitter.id,
    })
    let segments = deriveSegments(points)
    if (oldFiber) segments = carryForward(keyedSegments(oldFiber), segments)
    segments = applyLaid(segments, data.segmentLaidMeters)
    await fiberRepository.replaceGeometry(fiberId, points, segments, tx)
    if (data.fromSplitterOutput) {
      await closureRepository.updateOutput(
        data.fromSplitterOutput.splitterId,
        data.fromSplitterOutput.portNo,
        { toFiberId: fiberId },
        tx,
      )
    }
    // The fiber ends on a splitter closure whose splitter has no input yet → this fiber feeds it.
    const last = points.at(-1)
    if (last.type === 'CLOSURE') await closureRepository.claimSplitterInput(last.closureId, fiberId, tx)
  }

  const detailsOf = ({ points, segmentLaidMeters, fromSplitterOutput, ...rest }) => rest

  /**
   * The zone a fiber runs in must exist, and a surveyor may only use the zones
   * they are assigned to — the same rule that governs where they may log a
   * building. Managers and above work every zone.
   */
  async function assertZone(zoneId, actor) {
    if (!zoneId) return
    const zone = await zoneRepository.findById(zoneId)
    if (!zone) throw ApiError.badRequest('Zone does not exist')
    if (actor?.role === 'SURVEYOR') {
      const assigned = await userRepository.assignedZoneIds(actor.id)
      if (!assigned.includes(zoneId)) throw ApiError.forbidden('You are not assigned to this zone')
    }
  }

  /** Out of the reader's scope reads exactly like "does not exist". */
  async function mustFindVisible(id, actor) {
    const fiber = await fiberRepository.findVisible(id, zoneScope(actor))
    if (!fiber) throw ApiError.notFound('Fiber not found')
    return fiber
  }

  /** Owner, 30 Nov 2026: a fibre is edited or deleted only by whoever created it, or an admin. */
  function assertFiberOwner(fiber, actor) {
    if (actor?.role === 'ADMIN') return
    if (!fiber.createdById || fiber.createdById !== actor?.id) {
      throw ApiError.forbidden('Only the person who created this fibre, or an admin, can change it')
    }
  }

  async function getFiber(id, actor) {
    const fiber = await mustFindVisible(id, actor)
    const splitters = await fiberRepository.splittersFedBy(id)
    const shaped = shapeFiber(await signImages(fiber), { splitters })
    const downstream =
      fiber.status === 'CUT'
        ? await collectDownstream({
            fiber: shaped,
            splittersFedBy: (fid) => fiberRepository.splittersFedBy(fid),
            loadFiber: async (fid) => shapeFiber(await fiberRepository.findById(fid)),
          })
        : null
    // The walk follows the light, whoever drew each cable; the reader is told
    // only about the cables they could open.
    if (downstream) downstream.fibers = downstream.fibers.filter((f) => canSeeFiber(actor, f))
    return { ...shaped, downstream }
  }

  return {
    getFiber,

    /**
     * The fibre list, or part of it (spec 2026-11-06 fibres-by-area):
     * `{ bbox }` fibres whose box intersects the area, `{ zoneId }` one zone,
     * `{ search, limit }` slim rows for the editor's "Edit another". The
     * reader's scope is always the LAST condition, so no option can widen it.
     */
    async listFibers(actor, { bbox, zoneId, search, limit, view } = {}) {
      const scope = zoneScope(actor)
      if (view === 'list') return fiberRepository.listSummary(scope)
      if (search !== undefined) return fiberRepository.search(search, limit, scope)
      const filter = bbox
        ? { minLat: { lte: bbox.north }, maxLat: { gte: bbox.south }, minLng: { lte: bbox.east }, maxLng: { gte: bbox.west } }
        : zoneId
          ? { zoneId }
          : null
      const where = filter ? { AND: [filter, scope] } : scope
      return Promise.all((await fiberRepository.list(where)).map(async (f) => listFiber(shapeFiber(await signImages(f)))))
    },

    async createFiber(data, actor) {
      await assertZone(data.zoneId, actor)
      if (data.name) await assertNameFree(data.name)
      await assertPort(data, undefined, { actor })
      assertOwnedImages(data.images)
      const id = await prisma.$transaction(async (tx) => {
        const name = data.name ?? (await sequences.nextFiberName(tx))
        const fiber = await fiberRepository.create(
          { ...canonicalImages(detailsOf(data)), name, createdById: actor.id },
          tx,
        )
        await saveGeometry(fiber.id, data.points, data, null, tx, { actor, owner: actor.id })
        return fiber.id
      })
      return getFiber(id, actor)
    },

    async updateFiber(id, data, actor) {
      const existing = await mustFindVisible(id, actor)
      assertFiberOwner(existing, actor)
      // Only when the PATCH actually moves the fiber — leaving the zone alone
      // must not fail for a surveyor who never had it in their list.
      if (data.zoneId !== undefined && data.zoneId !== existing.zoneId) {
        await assertZone(data.zoneId, actor)
      }
      if (data.name) await assertNameFree(data.name, id)
      // A PATCH is a fragment, so the create schema's cross-field rules are
      // re-run here against what the fiber will actually look like afterwards.
      // Only an absent key inherits; an explicit null clears.
      const oltId = data.oltId === undefined ? existing.oltId : data.oltId
      const ponPort = data.ponPort === undefined ? existing.ponPort : data.ponPort
      if ((oltId == null) !== (ponPort == null)) throw ApiError.badRequest('oltId and ponPort go together')
      if (mergedFeed(data, existing) && oltId != null) {
        throw ApiError.badRequest('A fiber fed by a splitter has no OLT port of its own')
      }
      await assertPort({ oltId, ponPort }, id, { actor, keptOltId: existing.oltId })
      assertOwnedImages(data.images)
      await prisma.$transaction(async (tx) => {
        await fiberRepository.update(id, canonicalImages(detailsOf(data)), tx)
        // An explicit null hands the splitter output back before any new geometry
        // claims one, so a detach works whether or not the points were redrawn.
        if (data.fromSplitterOutput === null && existing.fedBy) {
          await closureRepository.updateOutput(
            existing.fedBy.splitter.id,
            existing.fedBy.portNo,
            { toFiberId: null },
            tx,
          )
        } else if (
          data.fromSplitterOutput &&
          existing.fedBy &&
          (existing.fedBy.splitter.id !== data.fromSplitterOutput.splitterId ||
            existing.fedBy.portNo !== data.fromSplitterOutput.portNo)
        ) {
          // Swapping feeds: release the old output before saveGeometry claims the
          // new one below, or the old and new outputs both trying to hold this
          // fiber's id trips the toFiberId unique index and 500s.
          await closureRepository.updateOutput(
            existing.fedBy.splitter.id,
            existing.fedBy.portNo,
            { toFiberId: null },
            tx,
          )
        }
        if (data.points) {
          await saveGeometry(id, data.points, data, existing, tx, { actor, owner: existing.createdById })
        }
      })
      return getFiber(id, actor)
    },

    async deleteFiber(id, actor) {
      const fiber = await mustFindVisible(id, actor)
      assertFiberOwner(fiber, actor)
      // Splitters that live on this line and nowhere else go with it; the
      // repository keeps any that are still attached to a closure.
      const lineSplitterIds = [...new Set(fiber.points.filter((p) => p.splitterId).map((p) => p.splitterId))]
      await fiberRepository.delete(id, lineSplitterIds)
    },

    async setSegmentLaid(fiberId, segmentId, { fiberLaidMeters }, actor) {
      await mustFindVisible(fiberId, actor)
      if (!(await fiberRepository.findSegment(fiberId, segmentId))) throw ApiError.notFound('Segment not found')
      await fiberRepository.updateSegment(segmentId, { fiberLaidMeters })
      return getFiber(fiberId, actor)
    },

    async cutFiber(fiberId, { segmentId, note }, actor) {
      await mustFindVisible(fiberId, actor)
      if (!(await fiberRepository.findSegment(fiberId, segmentId))) throw ApiError.notFound('Segment not found')
      await fiberRepository.cutSegment(fiberId, segmentId, note)
      return getFiber(fiberId, actor)
    },

    async restoreFiber(fiberId, actor) {
      await mustFindVisible(fiberId, actor)
      await fiberRepository.restoreAll(fiberId)
      return getFiber(fiberId, actor)
    },
  }
}

export const fiberService = createFiberService({
  fiberRepository,
  zoneRepository,
  userRepository,
  closureRepository,
  popRepository,
  buildingRepository,
  storage: getStorageProvider(),
  sequences: { nextFiberName, nextClosureCode, nextSplitterCode },
  prisma,
})
