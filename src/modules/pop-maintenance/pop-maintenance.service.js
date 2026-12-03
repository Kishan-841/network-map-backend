import { ApiError } from '../../lib/api-error.js'
import { istDay } from '../../lib/attendance.js'
import { prisma } from '../../lib/prisma.js'
import { getStorageProvider } from '../../lib/storage/index.js'
import { popZoneScope } from '../../lib/visibility.js'

/**
 * POP maintenance (spec docs/superpowers/specs/2026-11-27-technicians-03-pop-maintenance-design.md).
 * One report per POP per IST month; before / after photos per item; ADMIN approves.
 * Photos live under pop-maintenance/<reportId>/ — the 2-month sweep deletes only those.
 */
export const ITEMS = ['RACK', 'SWITCH', 'MIKROTIK', 'OLT', 'FMS', 'PATCH_CORD_LABELS', 'CASSETTE_SPLITTER']
export const PHASES = ['BEFORE', 'AFTER']
/** Photos per item per phase (owner, 3 Dec 2026). */
export const PHOTOS_PER_SLOT = 3
export const FILERS = new Set(['TECHNICIAN', 'AREA_HEAD'])
export const PHOTO_PREFIX = 'pop-maintenance'

let storageOverride = null
/** Tests swap in an in-memory storage so nothing reaches the real bucket. */
export function setPopMaintenanceStorageForTests(s) {
  storageOverride = s
}
let realStorage
const storage = () => storageOverride ?? (realStorage ??= getStorageProvider())

const PERSON = { select: { id: true, name: true, role: true } }
const INCLUDE = {
  pop: { select: { id: true, name: true } },
  createdBy: PERSON,
  decidedBy: PERSON,
  photos: { orderBy: [{ item: 'asc' }, { phase: 'asc' }, { takenAt: 'asc' }] },
}

/** Whose reports an actor sees: ADMIN all; AREA_HEAD own + their technicians'; TECHNICIAN own. */
function reportScope(actor) {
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

export function createPopMaintenanceService({ now = () => new Date() } = {}) {
  const thisMonth = () => istDay(now()).slice(0, 7)

  async function shape(r) {
    if (!r) return r
    const s = storage()
    return {
      ...r,
      photos: await Promise.all(r.photos.map(async (p) => ({ ...p, url: p.url && s.readUrl ? await s.readUrl(p.url) : p.url }))),
    }
  }

  async function visible(actor, id) {
    const scope = reportScope(actor)
    if (!scope) throw ApiError.forbidden('No POP maintenance for your role')
    const r = await prisma.popMaintenance.findFirst({ where: { AND: [{ id }, scope] }, include: INCLUDE })
    if (!r) throw ApiError.notFound('Report not found')
    return r
  }

  /** The maker's own DRAFT, or why not. */
  async function editable(actor, id) {
    const r = await visible(actor, id)
    if (r.createdById !== actor.id) throw ApiError.forbidden('Only the person who started this report can change it')
    if (r.status !== 'DRAFT') throw ApiError.conflict('This report has been submitted')
    return r
  }

  const fileKey = (url) => {
    const key = url && storage().keyFromUrl?.(url)
    return key && key.startsWith(`${PHOTO_PREFIX}/`) ? key : null
  }

  return {
    /** The POPs I look after (my zones) with this month's report, if any. */
    async pops(actor, { month } = {}) {
      if (!FILERS.has(actor.role) && actor.role !== 'ADMIN') throw ApiError.forbidden('No POP maintenance for your role')
      const m = month ?? thisMonth()
      const pops = await prisma.pop.findMany({
        where: popZoneScope(actor),
        select: { id: true, name: true, zones: { select: { id: true, name: true } } },
        orderBy: { name: 'asc' },
      })
      const reports = await prisma.popMaintenance.findMany({
        where: { month: m, popId: { in: pops.map((p) => p.id) } },
        select: { id: true, popId: true, status: true, createdBy: PERSON, submittedAt: true },
      })
      const byPop = new Map(reports.map((r) => [r.popId, r]))
      return { month: m, rows: pops.map((pop) => ({ pop, report: byPop.get(pop.id) ?? null })) }
    },

    async list(actor, { month, status, popId } = {}) {
      const scope = reportScope(actor)
      if (!scope) throw ApiError.forbidden('No POP maintenance for your role')
      const where = { AND: [{ ...(month && { month }), ...(status && { status }), ...(popId && { popId }) }, scope] }
      const rows = await prisma.popMaintenance.findMany({
        where,
        include: { pop: INCLUDE.pop, createdBy: PERSON, decidedBy: PERSON, _count: { select: { photos: true } } },
        orderBy: [{ month: 'desc' }, { updatedAt: 'desc' }],
        take: 500,
      })
      // Slots (item × phase) with at least one photo, out of 14 — up to 3 photos per slot since
      // 3 Dec 2026, so _count.photos alone would read as more than done. One grouped query.
      const slots = rows.length
        ? await prisma.popMaintenancePhoto.groupBy({ by: ['maintenanceId', 'item', 'phase'], where: { maintenanceId: { in: rows.map((r) => r.id) } } })
        : []
      const done = new Map()
      for (const g of slots) done.set(g.maintenanceId, (done.get(g.maintenanceId) ?? 0) + 1)
      return { rows: rows.map((r) => ({ ...r, slotsDone: done.get(r.id) ?? 0 })) }
    },

    async get(actor, id) {
      return shape(await visible(actor, id))
    },

    /** This month's report for a POP: the maker gets their draft back; someone else 409. */
    async start(actor, { popId }) {
      if (!FILERS.has(actor.role)) throw ApiError.forbidden('Only technicians and area heads file POP maintenance')
      const pop = await prisma.pop.findFirst({ where: { AND: [{ id: popId }, popZoneScope(actor)] }, select: { id: true } })
      if (!pop) throw ApiError.notFound('POP not found')
      const month = thisMonth()
      const existing = await prisma.popMaintenance.findUnique({ where: { popId_month: { popId, month } }, include: INCLUDE })
      if (existing) {
        if (existing.createdById !== actor.id) throw ApiError.conflict(`${existing.createdBy.name} already started this POP's report for ${month}`)
        return { report: await shape(existing), created: false }
      }
      const created = await prisma.popMaintenance.create({ data: { popId, month, createdById: actor.id }, include: INCLUDE })
      return { report: await shape(created), created: true }
    },

    async update(actor, id, { rackSizeU }) {
      await editable(actor, id)
      return shape(await prisma.popMaintenance.update({ where: { id }, data: { rackSizeU }, include: INCLUDE }))
    },

    /** Up to PHOTOS_PER_SLOT photos per item per phase (owner, 3 Dec 2026); each one is kept. */
    async addPhoto(actor, id, { item, phase, latitude, longitude }, file) {
      if (!ITEMS.includes(item)) throw ApiError.badRequest('Unknown item')
      if (!PHASES.includes(phase)) throw ApiError.badRequest('Phase must be BEFORE or AFTER')
      if (!file) throw ApiError.badRequest('No photo (field name: file)')
      await editable(actor, id)
      const slot = { maintenanceId: id, item, phase }
      const full = () => ApiError.badRequest(`Up to ${PHOTOS_PER_SLOT} photos per item for Before and After — remove one first`)
      // Cheap refusal before the upload; the real check is under the lock below.
      if ((await prisma.popMaintenancePhoto.count({ where: slot })) >= PHOTOS_PER_SLOT) throw full()
      const ext = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp' }[file.mimetype]
      const { url } = await storage().save({ buffer: file.buffer, extension: ext, contentType: file.mimetype, prefix: `${PHOTO_PREFIX}/${id}` })
      let photo
      try {
        // One report's uploads count one at a time, so two at once can't both take the last place.
        photo = await prisma.$transaction(async (tx) => {
          await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${'pop-maintenance-photo:' + id}))`
          if ((await tx.popMaintenancePhoto.count({ where: slot })) >= PHOTOS_PER_SLOT) throw full()
          return tx.popMaintenancePhoto.create({ data: { ...slot, url, latitude: latitude ?? null, longitude: longitude ?? null, takenAt: now() } })
        })
      } catch (e) {
        const key = fileKey(url)
        if (key) await storage().delete({ key }).catch(() => {})
        throw e
      }
      return { ...photo, url: storage().readUrl ? await storage().readUrl(url) : url }
    },

    async removePhoto(actor, id, photoId) {
      await editable(actor, id)
      const photo = await prisma.popMaintenancePhoto.findFirst({ where: { id: photoId, maintenanceId: id } })
      if (!photo) throw ApiError.notFound('Photo not found')
      await prisma.popMaintenancePhoto.delete({ where: { id: photoId } })
      const key = fileKey(photo.url)
      if (key) await storage().delete({ key }).catch(() => {})
      return { id: photoId }
    },

    async submit(actor, id) {
      await editable(actor, id)
      return shape(await prisma.popMaintenance.update({ where: { id }, data: { status: 'SUBMITTED', submittedAt: now() }, include: INCLUDE }))
    },

    /** ADMIN: from SUBMITTED, or later from REJECTED once it was sorted out offline. */
    async approve(actor, id) {
      const r = await visible(actor, id)
      if (!['SUBMITTED', 'REJECTED'].includes(r.status)) throw ApiError.conflict('Only a submitted or rejected report can be approved')
      return shape(
        await prisma.popMaintenance.update({ where: { id }, data: { status: 'APPROVED', decidedAt: now(), decidedById: actor.id }, include: INCLUDE }),
      )
    },

    async reject(actor, id, { reason }) {
      const r = await visible(actor, id)
      if (r.status !== 'SUBMITTED') throw ApiError.conflict('Only a submitted report can be rejected')
      return shape(
        await prisma.popMaintenance.update({
          where: { id },
          data: { status: 'REJECTED', rejectReason: reason, decidedAt: now(), decidedById: actor.id },
          include: INCLUDE,
        }),
      )
    },

    /** Hard-delete photo files older than 2 months (owner); the report stays. */
    async deleteOldPhotos() {
      const cutoff = now()
      cutoff.setUTCMonth(cutoff.getUTCMonth() - 2)
      const old = await prisma.popMaintenancePhoto.findMany({ where: { takenAt: { lt: cutoff }, url: { not: null } }, select: { id: true, url: true }, take: 1000 })
      let files = 0
      for (const p of old) {
        const key = fileKey(p.url)
        if (key) {
          await storage().delete({ key }).catch(() => {})
          files += 1
        }
        await prisma.popMaintenancePhoto.update({ where: { id: p.id }, data: { url: null, deletedAt: now() } })
      }
      return { photos: old.length, files }
    },
  }
}

export const popMaintenanceService = createPopMaintenanceService()
