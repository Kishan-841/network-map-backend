import { ApiError } from '../../lib/api-error.js'
import { prisma } from '../../lib/prisma.js'
import { getStorageProvider } from '../../lib/storage/index.js'
import { zoneScope } from '../../lib/visibility.js'

/**
 * Fibre cut reports (spec docs/superpowers/specs/2026-11-27-technicians-04-fibre-cuts-design.md).
 * DRAFT -> REPORTED (before photo) -> APPROVED | REJECTED (ADMIN) -> CLOSED (after photo).
 * The repair never waits; the after photo unlocks on approval. Photos under fibre-cuts/<id>/.
 */
export const CORE_COUNTS = [2, 4, 6, 8, 12, 16, 24, 48]
export const FILERS = new Set(['TECHNICIAN', 'AREA_HEAD'])
export const PHOTO_PREFIX = 'fibre-cuts'

let storageOverride = null
/** Tests swap in an in-memory storage so nothing reaches the real bucket. */
export function setFiberCutStorageForTests(s) {
  storageOverride = s
}
let realStorage
const storage = () => storageOverride ?? (realStorage ??= getStorageProvider())

const PERSON = { select: { id: true, name: true, role: true } }
const INCLUDE = {
  createdBy: PERSON,
  decidedBy: PERSON,
  zone: { select: { id: true, name: true } },
  operator: { select: { id: true, name: true } },
  fiber: { select: { id: true, name: true, coreCount: true } },
}

function scopeOf(actor) {
  switch (actor?.role) {
    case 'ADMIN':
      return {}
    case 'AREA_HEAD':
      return { OR: [{ createdById: actor.id }, { createdBy: { role: 'TECHNICIAN', managerId: actor.id } }] }
    case 'TECHNICIAN':
      return { createdById: actor.id }
    default:
      return null
  }
}

export function createFiberCutService({ now = () => new Date() } = {}) {
  const sign = async (url) => (url && storage().readUrl ? storage().readUrl(url) : url)
  const shape = async (c) => ({ ...c, beforePhotoUrl: await sign(c.beforePhotoUrl), afterPhotoUrl: await sign(c.afterPhotoUrl) })
  const ownKey = (url) => {
    const key = url && storage().keyFromUrl?.(url)
    return key && key.startsWith(`${PHOTO_PREFIX}/`) ? key : null
  }

  async function visible(actor, id) {
    const scope = scopeOf(actor)
    if (!scope) throw ApiError.forbidden('No fibre cut reports for your role')
    const c = await prisma.fiberCut.findFirst({ where: { AND: [{ id }, scope] }, include: INCLUDE })
    if (!c) throw ApiError.notFound('Report not found')
    return c
  }
  async function mine(actor, id) {
    const c = await visible(actor, id)
    if (c.createdById !== actor.id) throw ApiError.forbidden('Only the person who reported this cut can change it')
    return c
  }

  /** The zone must be one of the reporter's; a fibre must be one they can see, in that zone. */
  async function placeOf(actor, { zoneId, fiberId, routeName, coreCount }) {
    if (!(actor.zoneIds ?? []).includes(zoneId)) throw ApiError.notFound('Zone not found')
    const zone = await prisma.zone.findUnique({ where: { id: zoneId }, select: { id: true, operatorId: true } })
    if (!zone) throw ApiError.notFound('Zone not found')
    let fiber = null
    if (fiberId) {
      fiber = await prisma.fiber.findFirst({ where: { AND: [{ id: fiberId, zoneId }, zoneScope(actor)] }, select: { id: true, name: true, coreCount: true } })
      if (!fiber) throw ApiError.notFound('Fibre not found in that zone')
    }
    const route = routeName?.trim() || fiber?.name
    const cores = coreCount ?? fiber?.coreCount
    if (!route) throw ApiError.badRequest('Pick the fibre or type the route name')
    if (!CORE_COUNTS.includes(cores)) throw ApiError.badRequest(`Core count must be one of ${CORE_COUNTS.join(', ')}`)
    return { zoneId, operatorId: zone.operatorId ?? null, fiberId: fiber?.id ?? null, routeName: route, coreCount: cores }
  }

  return {
    async list(actor, { status } = {}) {
      const scope = scopeOf(actor)
      if (!scope) throw ApiError.forbidden('No fibre cut reports for your role')
      const rows = await prisma.fiberCut.findMany({
        where: { AND: [status ? { status } : {}, scope] },
        include: INCLUDE,
        orderBy: { createdAt: 'desc' },
        take: 500,
      })
      return { rows }
    },
    async get(actor, id) {
      return shape(await visible(actor, id))
    },
    async create(actor, body) {
      if (!FILERS.has(actor.role)) throw ApiError.forbidden('Only technicians and area heads report fibre cuts')
      const place = await placeOf(actor, body)
      const c = await prisma.fiberCut.create({
        data: { ...place, details: body.details?.trim() || null, cutFiberLabel: body.cutFiberLabel?.trim() || null, createdById: actor.id },
        include: INCLUDE,
      })
      return shape(c)
    },
    async update(actor, id, body) {
      const c = await mine(actor, id)
      if (c.status !== 'DRAFT') throw ApiError.conflict('This report has been sent')
      const place = await placeOf(actor, { zoneId: body.zoneId ?? c.zoneId, fiberId: body.fiberId !== undefined ? body.fiberId : c.fiberId, routeName: body.routeName ?? (body.fiberId !== undefined ? undefined : c.routeName), coreCount: body.coreCount ?? (body.fiberId !== undefined ? undefined : c.coreCount) })
      return shape(await prisma.fiberCut.update({ where: { id }, data: {
            ...place,
            ...(body.details !== undefined && { details: body.details?.trim() || null }),
            ...(body.cutFiberLabel !== undefined && { cutFiberLabel: body.cutFiberLabel?.trim() || null }),
          }, include: INCLUDE }))
    },
    /** BEFORE while a draft; AFTER once approved. A new photo replaces the old (and its file). */
    async photo(actor, id, phase, file) {
      if (!['BEFORE', 'AFTER'].includes(phase)) throw ApiError.badRequest('Phase must be BEFORE or AFTER')
      if (!file) throw ApiError.badRequest('No photo (field name: file)')
      const c = await mine(actor, id)
      if (phase === 'BEFORE' && c.status !== 'DRAFT') throw ApiError.conflict('The before photo is fixed once the cut is reported')
      if (phase === 'AFTER' && c.status !== 'APPROVED') throw ApiError.conflict('The after photo is added once the admin has approved the report')
      const ext = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp' }[file.mimetype]
      const { url } = await storage().save({ buffer: file.buffer, extension: ext, contentType: file.mimetype, prefix: `${PHOTO_PREFIX}/${id}` })
      const field = phase === 'BEFORE' ? 'beforePhotoUrl' : 'afterPhotoUrl'
      const oldKey = ownKey(c[field])
      const updated = await prisma.fiberCut.update({ where: { id }, data: { [field]: url }, include: INCLUDE })
      if (oldKey) await storage().delete({ key: oldKey }).catch(() => {})
      return shape(updated)
    },
    async report(actor, id) {
      const c = await mine(actor, id)
      if (c.status !== 'DRAFT') throw ApiError.conflict('Already reported')
      if (!c.beforePhotoUrl) throw ApiError.badRequest('Take the before photo (fibre ID visible) first')
      if (!c.cutFiberLabel) throw ApiError.badRequest('Type the fibre ID of the cut fibre')
      return shape(await prisma.fiberCut.update({ where: { id }, data: { status: 'REPORTED', reportedAt: now() }, include: INCLUDE }))
    },
    async approve(actor, id) {
      const c = await visible(actor, id)
      if (!['REPORTED', 'REJECTED'].includes(c.status)) throw ApiError.conflict('Only a reported or rejected cut can be approved')
      return shape(await prisma.fiberCut.update({ where: { id }, data: { status: 'APPROVED', decidedAt: now(), decidedById: actor.id }, include: INCLUDE }))
    },
    async reject(actor, id, { reason }) {
      const c = await visible(actor, id)
      if (c.status !== 'REPORTED') throw ApiError.conflict('Only a reported cut can be rejected')
      return shape(
        await prisma.fiberCut.update({ where: { id }, data: { status: 'REJECTED', rejectReason: reason, decidedAt: now(), decidedById: actor.id }, include: INCLUDE }),
      )
    },
    async close(actor, id, { afterNote, repairFiberLabel, repairCoreCount }) {
      const c = await mine(actor, id)
      if (c.status !== 'APPROVED') throw ApiError.conflict('Only an approved cut can be closed')
      if (!c.afterPhotoUrl) throw ApiError.badRequest('Take the after photo (fibre ID visible) first')
      const label = repairFiberLabel?.trim()
      if (!label) throw ApiError.badRequest('Type the ID of the new fibre used for the repair')
      if (!CORE_COUNTS.includes(repairCoreCount)) throw ApiError.badRequest(`New fibre cores must be one of ${CORE_COUNTS.join(', ')}`)
      return shape(
        await prisma.fiberCut.update({
          where: { id },
          data: { status: 'CLOSED', closedAt: now(), afterNote: afterNote?.trim() || null, repairFiberLabel: label, repairCoreCount },
          include: INCLUDE,
        }),
      )
    },
  }
}

export const fiberCutService = createFiberCutService()
