import { ApiError } from '../../lib/api-error.js'
import { prisma } from '../../lib/prisma.js'
import { getStorageProvider } from '../../lib/storage/index.js'
import { zoneScope } from '../../lib/visibility.js'

/**
 * Fibre cut reports (spec docs/superpowers/specs/2026-11-27-technicians-04-fibre-cuts-design.md).
 * DRAFT -> REPORTED (before photo) -> APPROVED | REJECTED (ADMIN) -> CLOSED (after photo).
 * The repair never waits; the after photo unlocks on approval. Photos under fibre-cuts/<id>/.
 * Up to MAX_PHOTOS per phase in before/afterPhotoUrls; the single columns keep the first (old app builds read them).
 * Who fixes it (fixedBy, vendor name/phone/workers) is set when reporting and fixed once sent; a vendor's cut also
 * needs a photo of the vendor's invoice to close (spec 2026-12-21-fibre-cut-vendor-photos-design, 22 Dec change).
 */
export const CORE_COUNTS = [2, 4, 6, 8, 12, 16, 24, 48]
export const FILERS = new Set(['TECHNICIAN', 'AREA_HEAD'])
export const PHOTO_PREFIX = 'fibre-cuts'
export const MAX_PHOTOS = 5
const PHASES = { BEFORE: ['beforePhotoUrls', 'beforePhotoUrl'], AFTER: ['afterPhotoUrls', 'afterPhotoUrl'] }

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

/** The who-fixes-it set as the route normalised it; nothing when the request didn't say. */
const fixerOf = ({ fixedBy, vendorName, vendorPhone, vendorWorkers }) => (fixedBy ? { fixedBy, vendorName, vendorPhone, vendorWorkers } : {})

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
  const signAll = (urls) => Promise.all((urls ?? []).map(sign))
  const shape = async (c) => ({
    ...c,
    beforePhotoUrl: await sign(c.beforePhotoUrl),
    afterPhotoUrl: await sign(c.afterPhotoUrl),
    beforePhotoUrls: await signAll(c.beforePhotoUrls),
    afterPhotoUrls: await signAll(c.afterPhotoUrls),
    vendorInvoiceUrl: await sign(c.vendorInvoiceUrl),
  })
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
  /** Photos of a phase can change only by the reporter, BEFORE while a draft, AFTER while approved. */
  async function photoTarget(actor, id, phase) {
    if (!PHASES[phase]) throw ApiError.badRequest('Phase must be BEFORE or AFTER')
    const c = await mine(actor, id)
    if (phase === 'BEFORE' && c.status !== 'DRAFT') throw ApiError.conflict('The before photos are fixed once the cut is reported')
    if (phase === 'AFTER' && c.status !== 'APPROVED') throw ApiError.conflict('The after photos are added once the admin has approved the report')
    return c
  }

  const save = (id, file) => {
    const ext = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp' }[file.mimetype]
    return storage().save({ buffer: file.buffer, extension: ext, contentType: file.mimetype, prefix: `${PHOTO_PREFIX}/${id}` })
  }
  const discard = async (url) => {
    const key = ownKey(url)
    if (key && storage().delete) await storage().delete({ key }).catch(() => {})
  }
  /** The vendor's invoice: one photo, by the reporter, while approved. A new one replaces the old. */
  async function invoicePhoto(actor, id, file) {
    const c = await mine(actor, id)
    if (c.fixedBy !== 'VENDOR') throw ApiError.badRequest('Only a cut fixed by a vendor has an invoice')
    if (c.status !== 'APPROVED') throw ApiError.conflict('The invoice is added once the admin has approved the report, before closing')
    const { url } = await save(id, file)
    const { count } = await prisma.fiberCut.updateMany({
      where: { id, status: 'APPROVED', vendorInvoiceUrl: c.vendorInvoiceUrl },
      data: { vendorInvoiceUrl: url },
    })
    if (!count) {
      await discard(url)
      throw ApiError.conflict('The invoice changed meanwhile, try again')
    }
    await discard(c.vendorInvoiceUrl)
    return shape(await prisma.fiberCut.findUnique({ where: { id }, include: INCLUDE }))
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
        data: { ...place, ...fixerOf(body), details: body.details?.trim() || null, cutFiberLabel: body.cutFiberLabel?.trim() || null, createdById: actor.id },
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
            ...fixerOf(body),
            ...(body.details !== undefined && { details: body.details?.trim() || null }),
            ...(body.cutFiberLabel !== undefined && { cutFiberLabel: body.cutFiberLabel?.trim() || null }),
          }, include: INCLUDE }))
    },
    /** BEFORE while a draft; AFTER once approved. Appends, up to MAX_PHOTOS; the single column stays the first. */
    async photo(actor, id, phase, file) {
      if (!PHASES[phase] && phase !== 'INVOICE') throw ApiError.badRequest('Phase must be BEFORE, AFTER or INVOICE')
      if (!file) throw ApiError.badRequest('No photo (field name: file)')
      if (phase === 'INVOICE') return invoicePhoto(actor, id, file)
      const c = await photoTarget(actor, id, phase)
      const [list, single] = PHASES[phase]
      if (c[list].length >= MAX_PHOTOS) throw ApiError.badRequest(`Up to ${MAX_PHOTOS} photos`)
      const { url } = await save(id, file)
      // Re-check the count in the write itself, so two uploads at once can't make a 6th.
      const next = [...c[list], url]
      const { count } = await prisma.fiberCut.updateMany({
        where: { id, status: c.status, [list]: { equals: c[list] } },
        data: { [list]: next, [single]: next[0] },
      })
      if (!count) {
        await discard(url)
        throw ApiError.conflict('The photos changed meanwhile, try again')
      }
      return shape(await prisma.fiberCut.findUnique({ where: { id }, include: INCLUDE }))
    },
    /** Remove one photo of a phase — same who/state rules as adding. `url` may be the stored or a signed read URL. */
    async removePhoto(actor, id, phase, url) {
      if (!url) throw ApiError.badRequest('Which photo? (url)')
      const c = await photoTarget(actor, id, phase)
      const [list, single] = PHASES[phase]
      const keyOf = (u) => storage().keyFromUrl?.(u) ?? null
      const wanted = keyOf(url)
      const target = c[list].find((u) => u === url || (wanted && keyOf(u) === wanted))
      if (!target) throw ApiError.notFound('Photo not found')
      const next = c[list].filter((u) => u !== target)
      const { count } = await prisma.fiberCut.updateMany({
        where: { id, status: c.status, [list]: { equals: c[list] } },
        data: { [list]: next, [single]: next[0] ?? null },
      })
      if (!count) throw ApiError.conflict('The photos changed meanwhile, try again')
      await discard(target)
      return shape(await prisma.fiberCut.findUnique({ where: { id }, include: INCLUDE }))
    },
    async report(actor, id) {
      const c = await mine(actor, id)
      if (c.status !== 'DRAFT') throw ApiError.conflict('Already reported')
      if (!c.beforePhotoUrls.length) throw ApiError.badRequest('Take the before photo (fibre ID visible) first')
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
      if (!c.afterPhotoUrls.length) throw ApiError.badRequest('Take the after photo (fibre ID visible) first')
      if (c.fixedBy === 'VENDOR' && !c.vendorInvoiceUrl) throw ApiError.badRequest("Add a photo of the vendor's invoice first")
      const label = repairFiberLabel?.trim()
      if (!label) throw ApiError.badRequest('Type the ID of the new fibre used for the repair')
      if (!CORE_COUNTS.includes(repairCoreCount)) throw ApiError.badRequest(`New fibre cores must be one of ${CORE_COUNTS.join(', ')}`)
      return shape(
        await prisma.fiberCut.update({
          where: { id },
          data: {
            status: 'CLOSED',
            closedAt: now(),
            afterNote: afterNote?.trim() || null,
            repairFiberLabel: label,
            repairCoreCount,
          },
          include: INCLUDE,
        }),
      )
    },
  }
}

export const fiberCutService = createFiberCutService()
