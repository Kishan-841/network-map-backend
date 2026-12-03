import { ApiError } from '../../lib/api-error.js'
import { prisma } from '../../lib/prisma.js'
import { getStorageProvider } from '../../lib/storage/index.js'
import { istDay } from '../../lib/attendance.js'
import { POWER_MATERIALS, parseMaterials, sumMaterials } from '../../lib/power-materials.js'

/**
 * Power jobs (part 6, spec docs/superpowers/specs/2026-11-28-technicians-06-power-jobs-design.md):
 * a building's setup before (photo, materials there, customers) -> OPEN, and after (photo,
 * materials added, customers) -> DONE. A pure record: no approval. The filer may correct a part
 * on the IST day it was saved; afterwards only the ADMIN may delete the job. Photos under
 * power-jobs/<id>/, kept.
 */
export const FILERS = new Set(['TECHNICIAN', 'AREA_HEAD'])
export const PHOTO_PREFIX = 'power-jobs'

let storageOverride = null
/** Tests swap in an in-memory storage so nothing reaches the real bucket. */
export function setPowerJobStorageForTests(s) {
  storageOverride = s
}
let realStorage
const storage = () => storageOverride ?? (realStorage ??= getStorageProvider())

const PERSON = { select: { id: true, name: true, role: true } }
const INCLUDE = {
  createdBy: PERSON,
  zone: { select: { id: true, name: true } },
  operator: { select: { id: true, name: true } },
}
const EXT = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp' }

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

/** 'YYYY-MM' -> the IST month as a UTC instant range. */
export function monthRange(month) {
  const m = /^(\d{4})-(0[1-9]|1[0-2])$/.exec(month ?? '')
  if (!m) throw ApiError.badRequest('Month must be YYYY-MM')
  const y = Number(m[1])
  const mo = Number(m[2])
  const IST = (5 * 60 + 30) * 60_000
  return { gte: new Date(Date.UTC(y, mo - 1, 1) - IST), lt: new Date(Date.UTC(y, mo, 1) - IST) }
}

function count(raw) {
  const n = typeof raw === 'string' && raw.trim() !== '' ? Number(raw) : raw
  if (!Number.isInteger(n) || n < 0 || n > 100000) throw ApiError.badRequest('Customer count must be a whole number, 0 or more')
  return n
}

function emptyRow(extra) {
  return { ...extra, jobs: 0, open: 0, done: 0, customersBefore: 0, customersAfter: 0, materials: {} }
}

/** Totals and per person / zone / operator rows for a month's jobs. Customers count done jobs only. */
export function buildReport(jobs) {
  const totals = emptyRow({})
  const groups = { byPerson: new Map(), byZone: new Map(), byOperator: new Map() }
  const add = (row, j) => {
    row.jobs += 1
    if (j.status === 'DONE') {
      row.done += 1
      row.customersBefore += j.beforeCustomers
      row.customersAfter += j.afterCustomers ?? 0
      for (const [key, qty] of Object.entries(sumMaterials([j.afterMaterials]))) row.materials[key] = (row.materials[key] ?? 0) + qty
    } else row.open += 1
  }
  for (const j of jobs) {
    add(totals, j)
    const keyed = [
      ['byPerson', j.createdBy?.id, { id: j.createdBy?.id, name: j.createdBy?.name, role: j.createdBy?.role }],
      ['byZone', j.zone?.id, { id: j.zone?.id, name: j.zone?.name }],
      ['byOperator', j.operator?.id ?? 'none', { id: j.operator?.id ?? null, name: j.operator?.name ?? 'No operator' }],
    ]
    for (const [g, key, extra] of keyed) {
      if (!groups[g].has(key)) groups[g].set(key, emptyRow(extra))
      add(groups[g].get(key), j)
    }
  }
  const sorted = (m) => [...m.values()].sort((a, b) => b.jobs - a.jobs || String(a.name).localeCompare(String(b.name)))
  return { totals, byBuilding: byBuilding(jobs), byPerson: sorted(groups.byPerson), byZone: sorted(groups.byZone), byOperator: sorted(groups.byOperator) }
}

/**
 * "What did we do in this building this month" (owner, 28 Nov): one row per building, its jobs
 * oldest first. Customers run from the first job's before to the last finished job's after;
 * materials are what finished jobs added. Most recently worked buildings first.
 */
export function byBuilding(jobs) {
  const map = new Map()
  for (const j of [...jobs].sort((a, b) => new Date(a.beforeAt) - new Date(b.beforeAt))) {
    const key = j.buildingId ?? `name:${j.buildingName}`
    if (!map.has(key))
      map.set(key, {
        id: j.buildingId ?? null,
        name: j.buildingName,
        zone: j.zone ? { id: j.zone.id, name: j.zone.name } : null,
        operator: j.operator ? { id: j.operator.id, name: j.operator.name } : null,
        jobs: 0,
        open: 0,
        done: 0,
        customersBefore: j.beforeCustomers,
        customersAfter: null,
        materials: {},
        people: [],
        lastAt: j.beforeAt,
        jobList: [],
      })
    const row = map.get(key)
    row.jobs += 1
    if (j.status === 'DONE') {
      row.done += 1
      row.customersAfter = j.afterCustomers
      for (const [k, q] of Object.entries(sumMaterials([j.afterMaterials]))) row.materials[k] = (row.materials[k] ?? 0) + q
    } else row.open += 1
    const by = j.createdBy?.name
    if (by && !row.people.includes(by)) row.people.push(by)
    const last = j.afterAt ?? j.beforeAt
    if (new Date(last) > new Date(row.lastAt)) row.lastAt = last
    row.jobList.push({ id: j.id, status: j.status, at: j.beforeAt, doneAt: j.afterAt ?? null, by })
  }
  return [...map.values()].sort((a, b) => new Date(b.lastAt) - new Date(a.lastAt))
}

export function createPowerJobService({ now = () => new Date() } = {}) {
  const sign = async (url) => (url && storage().readUrl ? storage().readUrl(url) : url)
  const shape = async (j) => ({ ...j, beforePhotoUrl: await sign(j.beforePhotoUrl), afterPhotoUrl: await sign(j.afterPhotoUrl) })
  const ownKey = (url) => {
    const key = url && storage().keyFromUrl?.(url)
    return key && key.startsWith(`${PHOTO_PREFIX}/`) ? key : null
  }
  const savePhoto = async (id, file) => {
    if (!file) throw ApiError.badRequest('Take the photo first (field name: file)')
    const { url } = await storage().save({ buffer: file.buffer, extension: EXT[file.mimetype], contentType: file.mimetype, prefix: `${PHOTO_PREFIX}/${id}` })
    return url
  }

  function scoped(actor) {
    const scope = scopeOf(actor)
    if (!scope) throw ApiError.forbidden('No power jobs for your role')
    return scope
  }
  async function visible(actor, id) {
    const j = await prisma.powerJob.findFirst({ where: { AND: [{ id }, scoped(actor)] }, include: INCLUDE })
    if (!j) throw ApiError.notFound('Job not found')
    return j
  }
  async function mine(actor, id) {
    const j = await visible(actor, id)
    if (j.createdById !== actor.id) throw ApiError.forbidden('Only the person who saved this job can change it')
    return j
  }
  /** A part may be corrected on the IST day it was saved. */
  function editable(j, phase) {
    const at = phase === 'BEFORE' ? j.beforeAt : j.afterAt
    if (!at) throw ApiError.conflict('The after part has not been added yet')
    if (istDay(at) !== istDay(now())) throw ApiError.conflict('A job can only be corrected on the day it was saved')
  }
  /** The building must be in one of the filer's zones. */
  async function buildingOf(actor, buildingId) {
    if (!buildingId) throw ApiError.badRequest('Pick the building')
    const b = await prisma.building.findUnique({ where: { id: buildingId }, select: { id: true, buildingName: true, zoneId: true, zone: { select: { operatorId: true } } } })
    if (!b || !b.zoneId || !(actor.zoneIds ?? []).includes(b.zoneId)) throw ApiError.notFound('Building not found in your zones')
    return b
  }

  return {
    materials: () => POWER_MATERIALS,

    async hint(actor, buildingId) {
      scoped(actor)
      const b = await buildingOf(actor, buildingId)
      return { customers: await prisma.customer.count({ where: { buildingId: b.id } }) }
    },

    async list(actor, { month, status } = {}) {
      const scope = scoped(actor)
      const rows = await prisma.powerJob.findMany({
        where: { AND: [month ? { beforeAt: monthRange(month) } : {}, status ? { status } : {}, scope] },
        include: INCLUDE,
        orderBy: { beforeAt: 'desc' },
        take: 1000,
      })
      return { rows }
    },

    async report(actor, { month }) {
      const scope = scoped(actor)
      const jobs = await prisma.powerJob.findMany({ where: { AND: [{ beforeAt: monthRange(month) }, scope] }, include: INCLUDE })
      return { month, ...buildReport(jobs) }
    },

    async get(actor, id) {
      return shape(await visible(actor, id))
    },

    async create(actor, body, file) {
      if (!FILERS.has(actor.role)) throw ApiError.forbidden('Only technicians and area heads save power jobs')
      const b = await buildingOf(actor, body.buildingId)
      const customers = count(body.customers)
      const materials = parseMaterials(body.materials)
      if (!file) throw ApiError.badRequest('Take the before photo first (field name: file)')
      const id = (await prisma.powerJob.create({
        data: { createdById: actor.id, buildingId: b.id, buildingName: b.buildingName, zoneId: b.zoneId, operatorId: b.zone?.operatorId ?? null, beforePhotoUrl: '', beforeMaterials: materials, beforeCustomers: customers, beforeAt: now() },
        select: { id: true },
      })).id
      try {
        const url = await savePhoto(id, file)
        return shape(await prisma.powerJob.update({ where: { id }, data: { beforePhotoUrl: url }, include: INCLUDE }))
      } catch (err) {
        await prisma.powerJob.delete({ where: { id } }).catch(() => {})
        throw err
      }
    },

    async addAfter(actor, id, body, file) {
      const j = await mine(actor, id)
      if (j.status !== 'OPEN') throw ApiError.conflict('The after part is already saved — correct it instead')
      const customers = count(body.customers)
      const materials = parseMaterials(body.materials)
      const url = await savePhoto(id, file)
      return shape(await prisma.powerJob.update({ where: { id }, data: { status: 'DONE', afterPhotoUrl: url, afterMaterials: materials, afterCustomers: customers, afterAt: now() }, include: INCLUDE }))
    },

    async update(actor, id, { phase, materials, customers }) {
      const j = await mine(actor, id)
      editable(j, phase)
      const p = phase === 'BEFORE' ? 'before' : 'after'
      const data = {}
      if (materials !== undefined) data[`${p}Materials`] = parseMaterials(materials)
      if (customers !== undefined) data[`${p}Customers`] = count(customers)
      return shape(await prisma.powerJob.update({ where: { id }, data, include: INCLUDE }))
    },

    async photo(actor, id, phase, file) {
      if (!['BEFORE', 'AFTER'].includes(phase)) throw ApiError.badRequest('Phase must be BEFORE or AFTER')
      const j = await mine(actor, id)
      editable(j, phase)
      const field = phase === 'BEFORE' ? 'beforePhotoUrl' : 'afterPhotoUrl'
      const url = await savePhoto(id, file)
      const oldKey = ownKey(j[field])
      const updated = await prisma.powerJob.update({ where: { id }, data: { [field]: url }, include: INCLUDE })
      if (oldKey) await storage().delete({ key: oldKey }).catch(() => {})
      return shape(updated)
    },

    async remove(actor, id) {
      const j = await visible(actor, id)
      await prisma.powerJob.delete({ where: { id } })
      for (const key of [ownKey(j.beforePhotoUrl), ownKey(j.afterPhotoUrl)].filter(Boolean)) await storage().delete({ key }).catch(() => {})
      return { id }
    },
  }
}

export const powerJobService = createPowerJobService()
