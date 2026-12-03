import { ApiError } from '../../lib/api-error.js'
import { homePassTier, HOME_PASS_TIERS } from '../../lib/home-pass-tier.js'
import { haversineMeters, boundingBox } from '../../lib/geo.js'
import { isSimilarName } from '../../lib/name-similarity.js'
import { PERMISSION_STATUSES } from './building.schemas.js'
import { normaliseWings, wingSetErrors, isComplete, deriveTotals } from '../../lib/building-wings.js'
import { diffPermissionEdit } from './permission-edit-diff.js'
import { COVERAGE_REGISTRY, APPROVED_SOCIETY, VISIBLE_BUILDING, isVisibleBuilding } from '../../lib/building-source.js'
import { readsByZone } from '../../lib/zone-scope-roles.js'
import {
  approvalTransition,
  transitionData,
  transitionVisit,
  assertStatusUnlocked,
} from '../permission-buildings/approval.js'

/**
 * The most rows one export will carry. Well beyond the current registry, and
 * the response says when it bites rather than silently handing back a short
 * file that looks complete.
 */
const EXPORT_LIMIT = 10000

/**
 * The pincode for an export row.
 *
 * `Building.pincode` is only ever set on ACQUISITION rows — coverage
 * buildings are located by zone instead — so on the coverage registry the
 * stored field is empty for every row. Where the address came from Google it
 * ends in a real 6-digit code, and reading it back off that building's own
 * address is recovery, not a guess about which pincode it might be.
 *
 * Anchored to where a postcode actually sits in a Google address — last, or
 * second-to-last before the country ("…, Maharashtra 411045, India") — so a
 * plot or survey number earlier in the line cannot be mistaken for one.
 * Requiring a leading 1-9 rules out the rest: no Indian pincode starts at 0.
 */
const PINCODE_AT_END = /\b([1-9][0-9]{5})\b(?:,[^,]*)?\s*$/

export const exportPincode = (building) => {
  if (building.pincode) return building.pincode
  return building.formattedAddress?.match(PINCODE_AT_END)?.[1] ?? ''
}

/** The note every society-permission change carries (first add, visit, edit). */
export function requireRemark(remark) {
  const text = typeof remark === 'string' ? remark.trim() : ''
  if (!text) throw ApiError.badRequest('A remark is required — say what happened at this society')
  return text
}

export function createBuildingService({ buildingRepository, storage, userRepository, zoneRepository, operatorRepository }) {
  // Stored URLs are rendered as <a href>/<img src> — only accept files that
  // came from our own uploads API (blocks javascript:/foreign URLs).
  function assertOwnedUrl(url) {
    if (!storage?.keyFromUrl(url)) {
      throw ApiError.badRequest('File URL must come from the uploads API')
    }
  }

  /**
   * Edits echo back the signed URLs we served. Store the canonical form so a
   * row never holds a link that expires.
   */
  const canonical = (url) => (storage?.canonicalUrl && url ? storage.canonicalUrl(url) : url)

  /**
   * Stored URLs are the object's identity, not a readable link — the bucket is
   * private. Swap them for short-lived signed links on the way out, so nothing
   * that leaves this service can be opened by anyone who merely has the URL.
   * Applied only where photos are actually included (list rows carry none).
   */
  /**
   * Home-pass tier travels with the row, derived not stored — a stored copy
   * would drift the moment a tier boundary moved, and it is the API that owns
   * the definition, not each client.
   */
  const withTier = (building) =>
    building && { ...building, homePassTier: homePassTier(building.details?.homePass) }

  const signOne = async (url) => (storage?.readUrl && url ? storage.readUrl(url) : url)

  async function signUrls(building) {
    if (!building || !storage?.readUrl) return building
    const [photos, documentUrl] = await Promise.all([
      building.photos
        ? Promise.all(
            building.photos.map(async (photo) => ({
              ...photo,
              url: await signOne(photo.url),
            })),
          )
        : building.photos,
      signOne(building.permission?.documentUrl),
    ])
    return {
      ...building,
      ...(photos ? { photos } : {}),
      ...(building.permission ? { permission: { ...building.permission, documentUrl } } : {}),
    }
  }

  /**
   * THE filter rule for building lists. Shared by listBuildings and the bulk
   * status update so "mark everything in this filter live" acts on exactly the
   * rows the list showed — if these ever drift, users would flip buildings
   * they never saw.
   */
  async function buildListWhere(filters = {}, actor) {
    const {
      source,
      pincode,
      zoneId,
      operatorId,
      cityId,
      status,
      createdById,
      dateFrom,
      dateTo,
      search,
      tier,
      isLive,
    } = filters
    const where = {}
    if (isLive !== undefined) where.isLive = isLive
    // --- Acquisition visibility: agents see ONLY their own rows; leads see
    // the whole acquisition registry and never the coverage one.
    if (actor?.role === 'ACQUISITION_AGENT') {
      where.createdById = actor.id
      where.source = 'ACQUISITION'
    } else if (actor?.role === 'ACQUISITION_LEAD') {
      where.source = 'ACQUISITION'
      if (createdById) where.createdById = createdById
    } else if (source === 'PERMISSION') {
      // The admin's "Societies" filter: approved ones only — the rest live in
      // /permission-buildings and never in this list.
      Object.assign(where, APPROVED_SOCIETY)
    } else if (source) {
      where.source = source
    }
    const andWhere = []
    // The coverage team's views exclude acquisition rows unless explicitly
    // asked for. SUPERVISOR is deliberately absent: it spans both registries,
    // so it gets no default and sees everything. Settled here, before the city
    // filter reads it — that filter behaves differently per registry.
    // SALES_MANAGER browses the coverage registry to assign it to their team
    // (read-only; writes are blocked elsewhere), so they get the same
    // coverage-only default as the coverage roles.
    // A Permission Executive sees only the societies they added themselves —
    // their own PERMISSION registry, approved or not.
    if (actor?.role === 'PERMISSION_EXECUTIVE') {
      delete where.permissionApproval
      where.source = 'PERMISSION'
      where.createdById = actor.id
    }
    // The coverage registry is COVERAGE rows plus societies an ADMIN approved
    // (society permissions, phase 2). Pushed into AND: `search` owns the
    // top-level OR. An explicit source the client sent still wins.
    if (!where.source && ['ADMIN', 'MANAGER', 'SURVEYOR', 'SALES_MANAGER'].includes(actor?.role)) {
      andWhere.push(COVERAGE_REGISTRY)
    } else if (!where.source) {
      // Everyone else (SUPERVISOR, and any role without a default) sees every
      // registry but a not-yet-approved society: those live in /permission-buildings.
      andWhere.push(VISIBLE_BUILDING)
    }

    if (pincode) where.pincode = pincode
    if (zoneId) where.zoneId = zoneId
    // Building → Operator → City are derived through the zone.
    if (operatorId) where.zone = { operatorId }
    // Acquisition buildings carry cityId directly; coverage buildings reach
    // their city through zone → operator. A viewer spanning both registries
    // means either mapping, or a city filter would silently drop half the map.
    if (cityId) {
      if (where.source === 'ACQUISITION') where.cityId = cityId
      else if (actor?.role === 'SUPERVISOR') {
        andWhere.push({ OR: [{ cityId }, { zone: { operator: { cityId } } }] })
      } else where.zone = { ...where.zone, operator: { cityId } }
    }
    if (status) where.feasibleStatus = status
    if (createdById && !where.createdById) where.createdById = createdById
    // Tier is a home-pass range, resolved from the shared definition. Pushed
    // into AND because `search` owns the top-level OR, and UNRATED is itself
    // an OR (no details row at all, or a details row with no figure).
    if (tier === 'UNRATED') {
      andWhere.push({ OR: [{ details: { is: null } }, { details: { homePass: null } }] })
    } else if (tier) {
      const range = HOME_PASS_TIERS.find((t) => t.key === tier)
      if (range) {
        andWhere.push({
          details: { homePass: { gte: range.min, ...(range.max !== null && { lte: range.max }) } },
        })
      }
    }
    // Surveyors and managers see their assigned zones plus their own buildings
    // — via AND because `search` below owns the top-level OR (spec 2026-08-14;
    // managers since 2026-10-10). No zones means own rows only, never everything.
    if (readsByZone(actor?.role)) {
      const assigned = await userRepository.assignedZoneIds(actor.id)
      andWhere.push({ OR: [{ zoneId: { in: assigned } }, { createdById: actor.id }] })
    }
    if (andWhere.length) where.AND = andWhere
    if (dateFrom || dateTo) {
      where.createdAt = {}
      if (dateFrom) where.createdAt.gte = new Date(dateFrom)
      if (dateTo) where.createdAt.lte = new Date(`${dateTo}T23:59:59.999Z`)
    }
    if (search) {
      where.OR = [
        { buildingName: { contains: search, mode: 'insensitive' } },
        { formattedAddress: { contains: search, mode: 'insensitive' } },
        { zone: { name: { contains: search, mode: 'insensitive' } } },
      ]
    }

    return where
  }

  /**
   * THE read rule for a single building — every endpoint that hands one back
   * must go through this, or roles drift apart per endpoint (they did: /nearby
   * and the photo routes each carried their own half-rule).
   *
   * Resolves the actor's scope once and answers synchronously, so /nearby can
   * check a whole candidate list without a query per building. Fails closed:
   * an unrecognised role sees nothing.
   */
  async function readScope(actor) {
    // requireAuth already loaded the signed-in person's zones (req.user.zoneIds): no second query.
    const assignedZoneIds = readsByZone(actor?.role) ? (actor.zoneIds ?? (await userRepository.assignedZoneIds(actor.id))) : []
    return (building) => {
      // A society-permission row is the executive's own and the admin's —
      // hidden from every other role, even ones that read the whole registry —
      // until an ADMIN approves it; then the normal rules below apply.
      if (!isVisibleBuilding(building)) {
        return actor?.role === 'ADMIN' ||
          (actor?.role === 'PERMISSION_EXECUTIVE' && building.createdById === actor.id)
      }
      switch (actor?.role) {
        case 'ADMIN':
        case 'SUPERVISOR':
          return true
        // A manager works only the zones an admin gave them (spec 2026-10-10).
        case 'SURVEYOR':
        case 'MANAGER':
        // Technicians and their area heads: the zones an admin gave them (27 Nov 2026).
        case 'AREA_HEAD':
        case 'TECHNICIAN':
          return building.createdById === actor.id || assignedZoneIds.includes(building.zoneId)
        case 'ACQUISITION_AGENT':
          return building.createdById === actor.id
        case 'ACQUISITION_LEAD':
          return building.source === 'ACQUISITION'
        case 'PERMISSION_EXECUTIVE':
          // A permission executive reads only the societies they added — the
          // same scope their list uses, so the edit page can open its own row.
          return building.createdById === actor.id
        default:
          return false
      }
    }
  }

  /**
   * Writing to a building (photos) is stricter than reading it: field roles
   * may only touch what they logged themselves, even inside a zone they can
   * otherwise read.
   */
  async function assertMayModify(building, actor) {
    if (['SURVEYOR', 'ACQUISITION_AGENT'].includes(actor?.role)) {
      if (building.createdById !== actor.id) {
        throw ApiError.forbidden('You can only change photos on your own buildings')
      }
      return
    }
    const canRead = await readScope(actor)
    if (!canRead(building)) throw ApiError.forbidden('You cannot change this building')
  }

  // A manager works only in the zones they were given (spec 2026-10-10).
  async function assertManagerZone(actor, zoneId) {
    if (actor?.role !== 'MANAGER') return
    const assigned = await userRepository.assignedZoneIds(actor.id)
    if (!zoneId || !assigned.includes(zoneId)) throw ApiError.badRequest('Pick one of your zones')
  }

  /**
   * Delete one building — shared by the single delete and the bulk delete.
   * Throws (404 / 409) rather than swallowing, so the single route reports the
   * exact reason and the bulk route can record it as a skip.
   */
  async function removeOneBuilding(id) {
    const building = await buildingRepository.findById(id)
    if (!building) throw ApiError.notFound('Building not found')
    // A FiberPoint→Building reference is RESTRICT at the DB level, so an
    // unguarded delete would fail with an opaque foreign-key error.
    const fiberNames = await buildingRepository.fiberNamesAttachedTo(id)
    if (fiberNames.length) {
      throw ApiError.conflict(`Attached to fiber ${fiberNames.join(', ')} — retype that point first`)
    }
    // Every stored file, before the row (and its cascaded photo/permission
    // children) disappears; the Set dedupes a permission letter held twice.
    const urls = new Set(building.photos?.map((photo) => photo.url) ?? [])
    if (building.permission?.documentUrl) urls.add(building.permission.documentUrl)
    await buildingRepository.delete(id)
    // File removal is best-effort — the record is gone either way.
    for (const url of urls) {
      const key = storage?.keyFromUrl(url)
      if (!key) continue
      try {
        await storage.delete({ key })
      } catch (err) {
        console.error('File deletion failed (row removed):', err.message)
      }
    }
    return building
  }

  /**
   * The single-photo routes on a society, in order: out of scope is the 404 a
   * read gives; a society not yet approved is changed only from Edit details;
   * the permission letter IS Permission.documentUrl, so it changes only
   * through the logged society edit, for everyone; an approved society is
   * locked for its executive. Other photos on an approved society then follow
   * the normal building rules.
   */
  async function guardSocietyPhoto(building, type, actor) {
    const canRead = await readScope(actor)
    if (!canRead(building)) throw ApiError.notFound('Building not found')
    if (!isVisibleBuilding(building)) throw ApiError.badRequest('Change photos from Edit details')
    if (type === 'PERMISSION_LETTER') throw ApiError.badRequest('Change the permission letter from Edit details')
    if (actor?.role === 'PERMISSION_EXECUTIVE') throw ApiError.badRequest("Approved societies can't be edited")
  }

  /**
   * A details edit on a society (PERMISSION building). Only its executive or
   * an ADMIN; a remark is compulsory; the fields that actually changed are
   * written to its history in the same statement as the edit, and an edit
   * that changes nothing is refused (a visit update is the way to add a note).
   */
  async function updatePermissionBuilding(existing, { details, permission, contact, photos, remark, building }, actor) {
    const isExecutive = actor?.role === 'PERMISSION_EXECUTIVE'
    if (isExecutive) {
      // Out of scope is a 404, like every read of another executive's society.
      if (existing.createdById !== actor.id) throw ApiError.notFound('Building not found')
      // Approved = locked: visit notes only (phase 2).
      if (existing.permissionApproval === 'APPROVED') {
        throw ApiError.badRequest("Approved societies can't be edited")
      }
      if (building.isLive !== undefined) {
        throw ApiError.forbidden('Only admins or managers can mark a building live')
      }
    } else if (actor?.role !== 'ADMIN') {
      // A waiting society is hidden from every other role — the same 404 a
      // read gives them. An approved one they can read, but only an admin edits it.
      if (existing.permissionApproval === 'APPROVED') {
        throw ApiError.forbidden('Only an admin can edit an approved society')
      }
      throw ApiError.notFound('Building not found')
    }
    const note = requireRemark(remark)
    if (permission?.permissionStatus != null && !PERMISSION_STATUSES.includes(permission.permissionStatus)) {
      throw ApiError.badRequest(`Permission status must be one of ${PERMISSION_STATUSES.join(', ')}`)
    }
    if (building.zoneId && building.zoneId !== existing.zoneId) {
      const zone = await zoneRepository.findById(building.zoneId)
      if (!zone) throw ApiError.badRequest('Zone does not exist')
    }
    const nextPhotos = photos?.map((photo) => {
      assertOwnedUrl(photo.url)
      return { type: photo.type, url: canonical(photo.url) }
    })

    // The diff runs against the row as it stands once locked, so the history
    // row's "before" (and the photo plan) cannot be stale against a
    // concurrent edit or visit; throwing inside rolls the whole edit back.
    let photoPlan = null
    const updated = await buildingRepository.updateWithLock(existing.id, (fresh) => {
      const current = fresh.permission?.permissionStatus ?? null
      // Re-checked under the lock: an approval may have landed since the read above.
      if (isExecutive && fresh.permissionApproval === 'APPROVED') {
        throw ApiError.badRequest("Approved societies can't be edited")
      }
      assertStatusUnlocked({
        approval: fresh.permissionApproval,
        current,
        next: permission?.permissionStatus,
        isExecutive: false,
      })
      const diff = diffPermissionEdit(fresh, { building, details, permission, contact, photos: nextPhotos })
      if (diff.changes.length === 0) {
        throw ApiError.badRequest('Nothing changed — use Add visit update to record a visit')
      }
      photoPlan = diff.photoPlan
      const data = editData(diff)
      // Approval follows the status the edit leaves behind (phase 2).
      const statusAfter = permission?.permissionStatus !== undefined ? permission.permissionStatus : current
      const transition = approvalTransition({ approval: fresh.permissionApproval, statusAfter })
      const at = new Date()
      Object.assign(data, transitionData(transition, at))
      const edit = data.permissionVisits.create
      edit.createdAt = at
      const follow = transitionVisit(transition, { userId: actor.id, remark: note, at })
      if (follow) data.permissionVisits = { create: [edit, follow] }
      return data
    })

    // Files of removed photos go after the row change — best-effort, as elsewhere.
    for (const url of photoPlan?.removeUrls ?? []) {
      const key = storage?.keyFromUrl(url)
      if (!key) continue
      try {
        await storage.delete({ key })
      } catch (err) {
        console.error('File deletion failed (row removed):', err.message)
      }
    }
    return signUrls(updated)

    function editData({ changes, statusBefore, statusAfter, photoPlan }) {
    const data = { ...building }
    if (details) data.details = { upsert: { create: details, update: details } }
    const patch = permission ? { ...permission } : {}
    if (patch.permissionDate !== undefined) {
      patch.permissionDate = patch.permissionDate ? new Date(patch.permissionDate) : null
    }
    if (patch.renewalDate !== undefined) {
      patch.renewalDate = patch.renewalDate ? new Date(patch.renewalDate) : null
    }
    // The permission letter photo IS the permission document (as addPhoto keeps it).
    if (photoPlan && photoPlan.documentUrl !== undefined) patch.documentUrl = photoPlan.documentUrl
    if (Object.keys(patch).length) data.permission = { upsert: { create: patch, update: patch } }
    if (contact) {
      const c = {
        contactName: contact.contactName,
        contactPhone: contact.contactPhone,
        contactEmail: contact.contactEmail ?? null,
        designation: contact.designation,
        designationOther: contact.designation === 'OTHER' ? contact.designationOther ?? null : null,
      }
      data.contact = { upsert: { create: c, update: c } }
    }
    if (photoPlan) {
      data.photos = {
        ...(photoPlan.removeIds.length && { deleteMany: { id: { in: photoPlan.removeIds } } }),
        ...(photoPlan.add.length && { create: photoPlan.add }),
      }
    }
    data.permissionVisits = {
      create: { userId: actor.id, remark: note, kind: 'EDIT', changes, statusBefore, statusAfter },
    }
    return data
    }
  }

  /**
   * A new society's PERMISSION fields: its ADDED history row and, when it is
   * added as Accepted, the approval request (phase 2) — one statement, so a
   * society never exists without either.
   */
  function societyCreate(userId, remark, status) {
    const at = new Date()
    const transition = approvalTransition({ approval: null, statusAfter: status })
    const follow = transitionVisit(transition, { userId, remark, at })
    const added = { userId, remark, kind: 'ADDED', statusBefore: null, statusAfter: status, createdAt: at }
    return {
      source: 'PERMISSION',
      ...transitionData(transition, at),
      permissionVisits: { create: follow ? [added, follow] : [added] },
    }
  }

  return {
    // The one building read rule, for lists that ride it (customers, spec 2026-10-21).
    readScope,

    async createBuilding(input, createdById, actor) {
      // eslint-disable-next-line prefer-const -- photos is normalised below
      let { details, permission, photos, contact, remark, ...building } = input
      // A Permission Executive's first visit needs its note; checked before any
      // other rule so the form hears about it straight away.
      const peRemark = actor?.role === 'PERMISSION_EXECUTIVE' ? requireRemark(remark) : null
      photos?.forEach((photo) => assertOwnedUrl(photo.url))
      if (permission?.documentUrl) assertOwnedUrl(permission.documentUrl)
      photos = photos?.map((photo) => ({ ...photo, url: canonical(photo.url) }))
      if (permission?.documentUrl) permission.documentUrl = canonical(permission.documentUrl)

      // --- Acquisition agents: contact person + proof photos are mandatory,
      // territory comes from their pincode assignment (never the client).
      if (actor?.role === 'ACQUISITION_AGENT') {
        if (!contact) throw ApiError.badRequest('Contact person details are required')
        const hasType = (type) => photos?.some((photo) => photo.type === type)
        if (!hasType('SELFIE')) throw ApiError.badRequest('A selfie photo is required')
        if (!hasType('CONTACT_PERSON')) {
          throw ApiError.badRequest('A photo of the contact person is required')
        }
        const assigned = await userRepository.assignedPincodes(actor.id)
        if (assigned.length === 0) {
          throw ApiError.forbidden('No pincodes are assigned to you yet')
        }
        const match = assigned.find((a) => a.pincode === building.pincode)
        if (!match) throw ApiError.forbidden('That pincode is not assigned to you')
        const created = await buildingRepository.create({
          ...building,
          pincode: match.pincode,
          cityId: match.cityId,
          zoneId: null, // acquisition buildings live outside coverage zones
          source: 'ACQUISITION',
          createdById,
          feasibleStatus: 'SURVEY_PENDING',
          surveyStatus: 'COMPLETED',
          isLive: false,
          details: details ? { create: details } : undefined,
          contact: { create: contact },
          photos: photos?.length ? { create: photos } : undefined,
        })
        return signUrls(created)
      }
      if (contact && actor?.role !== 'PERMISSION_EXECUTIVE') {
        throw ApiError.badRequest('Contact details are only captured by acquisition agents')
      }
      // Everything below this line writes a COVERAGE building. Leads run the
      // acquisition team and can't even read the coverage registry, so they
      // must not be able to silently write into it.
      if (actor?.role === 'ACQUISITION_LEAD') {
        throw ApiError.forbidden('Acquisition leads cannot add coverage buildings')
      }
      // Coverage buildings normally belong to a zone; a Permission Executive
      // captures societies without one (user's choice — no zone is asked of them).
      if (!building.zoneId && actor?.role !== 'PERMISSION_EXECUTIVE') {
        throw ApiError.badRequest('Zone is required')
      }

      // The same building may exist under more than one zone — two operators
      // can serve it — so the clash we care about is one per PLACE PER ZONE.
      // Checked here for a readable message; the database index is what makes
      // it race-safe when two people submit at once.
      if (building.placeId) {
        const clash = await buildingRepository.findByPlaceIdInZone(
          building.placeId,
          building.zoneId,
        )
        if (clash) {
          const zone = await zoneRepository?.findById(building.zoneId)
          throw ApiError.conflict(
            `This building is already added under ${zone?.name ?? 'that zone'}. ` +
              'Pick a different zone to add it again.',
          )
        }
      }
      // Permission records are legal artifacts — surveyors may not set them, the
      // same rule addPhoto enforces for permission letters.
      if (actor?.role === 'SURVEYOR') {
        if (permission) {
          throw ApiError.forbidden('Only admins or managers can set permission details')
        }
        if (photos?.some((photo) => photo.type === 'PERMISSION_LETTER')) {
          throw ApiError.forbidden('Only admins or managers can upload permission letters')
        }
        const assigned = await userRepository.assignedZoneIds(actor.id)
        if (!assigned.includes(building.zoneId)) {
          throw ApiError.forbidden('You are not assigned to this zone')
        }
      }
      await assertManagerZone(actor, building.zoneId)
      const created = await buildingRepository.create({
        ...building,
        createdById,
        // A Permission Executive's society lives in its own registry, with
        // its history starting at this first visit — written in the same
        // statement, so a society never exists without its ADDED row.
        ...(peRemark && societyCreate(createdById, peRemark, permission?.permissionStatus ?? null)),
        // A surveyor adding a building means: surveyed, and viable for fiber
        // (user decision — ease of use over a manual status step).
        feasibleStatus: 'FEASIBLE',
        surveyStatus: 'COMPLETED',
        isLive: building.isLive ?? false, // green when live, red when not
        details: details ? { create: details } : undefined,
        permission: permission ? { create: permission } : undefined,
        // A Permission Executive records the person they met on the society;
        // every other coverage role is rejected above before reaching here.
        contact: contact ? { create: contact } : undefined,
        photos: photos?.length ? { create: photos } : undefined,
      })
      return signUrls(created)
    },

    /**
     * The building list as a spreadsheet.
     *
     * Runs through `buildListWhere`, the same predicate the on-screen list
     * uses, so the file contains exactly the rows the filter shows and nothing
     * an actor could not already see. An export that quietly widens the scope
     * hands somebody a file full of buildings they are not entitled to.
     *
     * `page`/`pageSize` are deliberately ignored: they describe the screen, not
     * the file. Capped all the same, because an unbounded query against a
     * growing registry is a memory problem waiting to happen.
     */
    async exportBuildings(filters = {}, actor) {
      const where = await buildListWhere(filters, actor)
      const found = await buildingRepository.listForExport(where, { take: EXPORT_LIMIT })

      // Operator is appended rather than slotted beside Zone: anyone already
      // working from an exported file keeps their column positions.
      return {
        columns: ['Building name', 'Address', 'Pincode', 'Home pass', 'Zone', 'Operator', 'Live', 'Latitude', 'Longitude'],
        rows: found.map((b) => [
          // Blank, never the string "null" — a spreadsheet cell with nothing
          // in it reads as nothing; one containing "null" reads as data.
          b.buildingName ?? '',
          b.formattedAddress ?? '',
          // An identifier, not a quantity: as a number it would lose a
          // leading zero and be right-aligned beside real figures.
          exportPincode(b),
          // Home pass stays numeric so the column can be summed and sorted.
          b.details?.homePass ?? '',
          b.zone?.name ?? '',
          // Reached through the zone — a building has no operator of its own,
          // and a zone may not have one assigned yet.
          b.zone?.operator?.name ?? '',
          // The status the exporter filtered on, spelled out for the reader.
          b.isLive ? 'Live' : 'Not live',
          // Coordinates stay numeric, so the columns can be mapped/sorted.
          b.latitude,
          b.longitude,
        ]),
        truncated: found.length === EXPORT_LIMIT,
      }
    },

    /**
     * Every building the actor may see, as map pins.
     *
     * Same `buildListWhere` as the list, so the map and the list never
     * disagree about which buildings exist — a surveyor sees the same rows in
     * both. `page`/`pageSize` are accepted (the list query schema is shared)
     * and ignored: the map has no pages, and paginating it is what hid 655 of
     * 1155 buildings.
     */
    async listMarkers(filters = {}, actor) {
      const where = await buildListWhere(filters, actor)
      // Only the acquisition map's card needs contact/city/home passes.
      const acquisition = ['ACQUISITION_AGENT', 'ACQUISITION_LEAD'].includes(actor?.role)
      return buildingRepository.listMarkers(where, { acquisition })
    },

    async listBuildings(filters = {}, actor) {
      const { latitude, longitude, radius, page = 1, pageSize = 20 } = filters
      const where = await buildListWhere(filters, actor)
      const paginate = (total) => ({
        page,
        pageSize,
        total,
        totalPages: Math.max(1, Math.ceil(total / pageSize)),
      })

      const hasRadius = latitude !== undefined && longitude !== undefined && radius !== undefined
      if (hasRadius) {
        // Radius needs an exact haversine pass after the bounding-box query, so
        // pagination happens in memory over the filtered set (map-scale only).
        const box = boundingBox(latitude, longitude, radius)
        where.latitude = { gte: box.minLat, lte: box.maxLat }
        where.longitude = { gte: box.minLon, lte: box.maxLon }

        const candidates = await buildingRepository.list(where, { skip: 0, take: 500 })
        const filtered = candidates.filter(
          (b) => haversineMeters(latitude, longitude, b.latitude, b.longitude) <= radius,
        )
        const start = (page - 1) * pageSize
        return {
          items: filtered.slice(start, start + pageSize).map(withTier),
          pagination: paginate(filtered.length),
        }
      }

      const [total, items] = await Promise.all([
        buildingRepository.count(where),
        buildingRepository.list(where, { skip: (page - 1) * pageSize, take: pageSize }),
      ])
      return { items: items.map(withTier), pagination: paginate(total) }
    },

    /** May this actor read this building? THE read rule, for other modules (a splitter going in it). */
    async canReadBuilding(id, actor) {
      const building = await buildingRepository.findById(id)
      return Boolean(building) && (await readScope(actor))(building)
    },

    async getBuilding(id, actor) {
      const building = await buildingRepository.findById(id)
      if (!building) throw ApiError.notFound('Building not found')
      // 404 (not 403) for out-of-scope buildings: don't leak existence.
      const canRead = await readScope(actor)
      if (!canRead(building)) throw ApiError.notFound('Building not found')
      return signUrls(withTier(building))
    },

    async updateBuilding(id, { details, permission, contact, photos, remark, ...building }, actor) {
      const existing = await buildingRepository.findById(id)
      if (!existing) throw ApiError.notFound('Building not found')
      // A manager edits only what it can read — its zones plus its own rows;
      // anything else is the same 404 a read gives (societies included).
      if (actor?.role === 'MANAGER') {
        const canRead = await readScope(actor)
        if (!canRead(existing)) throw ApiError.notFound('Building not found')
      }
      // Wings (spec 2026-10-14): the wing count may not drop below the wings
      // placed (a cleared count, null, counts as 0), and once every wing is
      // placed home pass and Live are theirs, not typed. Runs before the
      // society branch so societies obey it too.
      const placed = existing.wings?.length ?? 0
      const setsWingCount = details != null && Object.hasOwn(details, 'wings')
      if (setsWingCount && (details.wings ?? 0) < placed) {
        throw ApiError.badRequest(`${placed} wings are located — delete one first`)
      }
      const wingsComplete = isComplete(placed, setsWingCount ? details.wings : (existing.details?.wings ?? null))
      // Complete: the request's home pass AND Live are ignored — the derived
      // values win (the single Live toggle and bulk Live are the ways to switch
      // a complete building, and they cascade to its wings). Copy — never
      // mutate the caller's object.
      let derivedLive
      if (wingsComplete) {
        const totals = deriveTotals(existing.wings)
        details = { ...(details ?? {}), homePass: totals.homePass }
        const { isLive: _ignored, ...rest } = building
        building = rest
        derivedLive = totals.isLive
      }
      if (existing.source === 'PERMISSION') {
        const adminLive = actor?.role === 'ADMIN' && derivedLive !== undefined
        return updatePermissionBuilding(
          existing,
          { details, permission, contact, photos, remark, building: adminLive ? { ...building, isLive: derivedLive } : building },
          actor,
        )
      }
      if (contact || photos) {
        throw ApiError.badRequest('Contact and photos are edited this way only on a society')
      }
      if (Object.keys(building).length === 0 && !details && !permission) {
        throw ApiError.badRequest('Provide at least one field to update')
      }
      // ...and may move a building only into one of its own zones.
      if (actor?.role === 'MANAGER' && building.zoneId && building.zoneId !== existing.zoneId) {
        await assertManagerZone(actor, building.zoneId)
      }
      // A granted surveyor edits what they logged and nothing else. The route
      // has already checked the grant; this is the row-level half of it, and
      // it mirrors the rules that applied when they created the building.
      if (actor?.role === 'SURVEYOR') {
        if (existing.createdById !== actor.id) {
          throw ApiError.forbidden('You can only edit buildings you added')
        }
        if (permission) {
          throw ApiError.forbidden('Only admins or managers can set permission details')
        }
        if (building.isLive !== undefined) {
          throw ApiError.forbidden('Only admins or managers can mark a building live')
        }
        if (building.zoneId && building.zoneId !== existing.zoneId) {
          const assigned = await userRepository.assignedZoneIds(actor.id)
          if (!assigned.includes(building.zoneId)) {
            throw ApiError.forbidden('You are not assigned to this zone')
          }
        }
      }
      // A Permission Executive edits only their own society; permission is
      // theirs to change (unlike a surveyor), but they may not mark it live.
      if (actor?.role === 'PERMISSION_EXECUTIVE') {
        if (existing.createdById !== actor.id) {
          throw ApiError.forbidden('You can only edit societies you added')
        }
        if (building.isLive !== undefined) {
          throw ApiError.forbidden('Only admins or managers can mark a building live')
        }
      }
      if (building.zoneId && building.zoneId !== existing.zoneId) {
        const zone = await zoneRepository.findById(building.zoneId)
        if (!zone) throw ApiError.badRequest('Zone does not exist')
      }
      const data = { ...building }
      if (derivedLive !== undefined && existing.isLive !== derivedLive) data.isLive = derivedLive
      // Older buildings may lack the child rows — upsert instead of update.
      if (details) data.details = { upsert: { create: details, update: details } }
      if (permission) {
        const patch = { ...permission }
        if (patch.permissionDate !== undefined) {
          patch.permissionDate = patch.permissionDate ? new Date(patch.permissionDate) : null
        }
        if (patch.renewalDate !== undefined) {
          patch.renewalDate = patch.renewalDate ? new Date(patch.renewalDate) : null
        }
        data.permission = { upsert: { create: patch, update: patch } }
      }
      return signUrls(await buildingRepository.update(id, data))
    },

    /**
     * Who may change a building's wings: whoever may edit the building —
     * a society only by an ADMIN; otherwise an ADMIN or SUPERVISOR, a manager
     * inside its read scope (else 404), a granted surveyor only on buildings
     * they added. Every other role is refused (mirrors canEditBuilding).
     */
    async assertCanEditWings(existing, actor) {
      if (existing.source === 'PERMISSION') {
        if (actor?.role !== 'ADMIN') throw ApiError.forbidden('Only an admin edits a society')
        return
      }
      switch (actor?.role) {
        case 'ADMIN':
        case 'SUPERVISOR':
          return
        case 'MANAGER': {
          const canRead = await readScope(actor)
          if (!canRead(existing)) throw ApiError.notFound('Building not found')
          return
        }
        case 'SURVEYOR':
          // The surveyor who added the building — edit tick or not (15 Oct).
          if (existing.createdById !== actor.id) throw ApiError.forbidden('You can only edit buildings you added')
          return
        default:
          // e.g. a Permission Executive or acquisition role: not their building to edit.
          throw ApiError.forbidden('You cannot edit this building\'s wings')
      }
    },

    /**
     * Replace the building's wings; derive its totals when every wing is
     * placed. `wingCount` (optional) sets the building's wing count in the
     * same save — it can't be below the wings being saved.
     */
    async replaceWings(id, rawWings, actor, { wingCount: newWingCount } = {}) {
      const existing = await buildingRepository.findById(id)
      if (!existing) throw ApiError.notFound('Building not found')
      await this.assertCanEditWings(existing, actor)
      // Whoever may save the wings sets their Live too — including the
      // surveyor who added the building (owner's call, 15 Oct).
      const wings = normaliseWings(rawWings)
      const wingCount = newWingCount ?? existing.details?.wings ?? null
      const errors = wingSetErrors(wings, wingCount)
      if (errors.length) throw ApiError.badRequest(errors[0])
      const known = new Set(existing.wings.map((w) => w.id))
      if (wings.some((w) => w.id && !known.has(w.id))) throw ApiError.badRequest('A wing does not belong to this building')
      const complete = isComplete(wings.length, wingCount)
      await buildingRepository.replaceWings(id, wings, actor?.id, complete ? deriveTotals(wings) : null, newWingCount ?? null)
      const saved = await buildingRepository.findById(id)
      return {
        wings: saved.wings,
        complete,
        isLive: saved.isLive,
        homePass: saved.details?.homePass ?? null,
        wingCount: saved.details?.wings ?? null,
      }
    },

    /**
     * Flip isLive on many buildings at once.
     *
     * `filter` is resolved server-side through the very same where-builder the
     * list uses, so "select all in Zone A" covers every match — not just the
     * page the client happened to load. `ids` is scoped by that builder too, so
     * a caller can never reach a row their role could not list.
     */
    async bulkSetLive({ ids, filter, isLive }, actor) {
      const scope = await buildListWhere(filter ?? {}, actor)
      const where = ids ? { AND: [scope, { id: { in: ids } }] } : scope
      // Resolve ids FIRST: a filter on isLive stops matching once it is updated.
      const matched = await buildingRepository.idsWhere(where)
      const { count } = await buildingRepository.updateMany(where, { isLive })
      await buildingRepository.setWingsLive(matched, isLive)
      return { count, isLive }
    },

    /**
     * Map the ticked buildings to one OLT + PON port (olt-mapping.md). The zone
     * rule is the point of the feature: a non-admin may only map buildings that
     * all sit in ONE zone, to an OLT that belongs to that same zone. An ADMIN
     * may cross zones. Whatever the UI sends, this is where it is enforced.
     */
    async bulkAssignOlt({ ids, oltId, ponPorts }, actor) {
      const olt = await buildingRepository.findOltWithZone(oltId)
      if (!olt) throw ApiError.badRequest('That OLT does not exist')
      const ports = [...new Set(ponPorts)]
      if (ports.some((p) => !Number.isInteger(p) || p < 1 || p > olt.ponPortCount)) {
        throw ApiError.badRequest(`PON ports must be between 1 and ${olt.ponPortCount}`)
      }
      // An OLT now serves several zones (its POP's zones); any of them counts.
      const oltZoneIds = (olt.pop?.zones ?? []).map((z) => z.id)

      // Only the buildings this actor may touch — the same scope the list uses.
      const scope = await buildListWhere({}, actor)
      const where = { AND: [scope, { id: { in: ids } }] }
      const rows = await buildingRepository.findManyScoped(where)
      if (rows.length === 0) throw ApiError.badRequest('None of those buildings are available to you')

      if (actor?.role !== 'ADMIN') {
        const zones = new Set(rows.map((row) => row.zoneId))
        if (zones.size > 1) {
          throw ApiError.badRequest('Select buildings from the same zone to assign an OLT')
        }
        if (!oltZoneIds.includes(rows[0].zoneId)) {
          throw ApiError.badRequest('That OLT is in a different zone from the selected buildings')
        }
      }

      const { count } = await buildingRepository.updateMany(where, { oltId, ponPorts: ports })
      return { count, oltId, ponPorts: ports }
    },

    async updateStatus(id, { feasibleStatus, surveyStatus, isLive }, actor) {
      const building = await buildingRepository.findById(id)
      if (!building) throw ApiError.notFound('Building not found')
      // A society not yet approved has no coverage status to set — not even
      // for an admin; its status lives in the permission record. Once approved
      // it is a building like any other.
      if (!isVisibleBuilding(building)) throw ApiError.notFound('Building not found')
      // Out of the actor's read scope (a manager outside its zones) is a 404.
      const canRead = await readScope(actor)
      if (!canRead(building)) throw ApiError.notFound('Building not found')
      const updated = await buildingRepository.update(id, {
        ...(feasibleStatus && { feasibleStatus }),
        ...(surveyStatus && { surveyStatus }),
        ...(isLive !== undefined && { isLive }),
      })
      if (isLive !== undefined) await buildingRepository.setWingsLive([id], isLive)
      return updated
    },

    async findNearby({ latitude, longitude, radiusMeters, name, placeId }, actor) {
      const box = boundingBox(latitude, longitude, radiusMeters)
      // Societies are a duplicate only for whoever may read them (the
      // executive who added them, an admin); for everyone else they are not
      // part of the registry at all — not even as a masked "one exists here".
      const includePermission = ['ADMIN', 'PERMISSION_EXECUTIVE'].includes(actor?.role)
      const canRead = await readScope(actor)
      const candidates = (await buildingRepository.findWithinBounds(box, { includePermission })).filter(
        (b) => isVisibleBuilding(b) || canRead(b),
      )

      const withinRadius = candidates
        .map((building) => ({
          ...building,
          distanceMeters: Math.round(
            haversineMeters(latitude, longitude, building.latitude, building.longitude),
          ),
        }))
        .filter((building) => building.distanceMeters <= radiusMeters)

      // An exact placeId match is a duplicate no matter how far the GPS drifted.
      if (placeId && !withinRadius.some((b) => b.placeId === placeId)) {
        const found = await buildingRepository.findByPlaceId(placeId, { includePermission })
        const exact = found && (isVisibleBuilding(found) || canRead(found)) ? found : null
        if (exact) {
          withinRadius.push({
            ...exact,
            distanceMeters: Math.round(
              haversineMeters(latitude, longitude, exact.latitude, exact.longitude),
            ),
          })
        }
      }

      return withinRadius
        .map((building) => {
          // Duplicate signals are computed from the real record first.
          const samePlaceId = Boolean(placeId) && building.placeId === placeId
          const similarName = name ? isSimilarName(name, building.buildingName) : false
          // Anyone who could not open this building must not learn ANYTHING
          // about it beyond "one exists here" — only distance + duplicate
          // signals, never name / address / coordinates / details / owner.
          // /nearby is unauthenticated-by-scope otherwise: a caller could walk
          // a grid of radius queries and rebuild the whole registry.
          if (!canRead(building)) {
            return {
              id: building.id,
              distanceMeters: building.distanceMeters,
              buildingName: null,
              formattedAddress: null,
              samePlaceId,
              similarName,
              masked: true,
            }
          }
          return { ...building, samePlaceId, similarName }
        })
        .sort((a, b) => a.distanceMeters - b.distanceMeters)
    },

    async addPhoto(buildingId, { type, url }, user) {
      const building = await buildingRepository.findById(buildingId)
      if (building?.source === 'PERMISSION') await guardSocietyPhoto(building, type, user)
      // Permission letters feed the legal permission record — surveyors may not set them.
      if (type === 'PERMISSION_LETTER' && !['ADMIN', 'MANAGER', 'SUPERVISOR'].includes(user?.role)) {
        throw ApiError.forbidden('Only admins or managers can upload permission letters')
      }
      if (!building) throw ApiError.notFound('Building not found')
      await assertMayModify(building, user)
      // A building has exactly one entrance photo and one permission letter;
      // only ADDITIONAL photos are unlimited. Delete the existing one to replace.
      if (type !== 'ADDITIONAL' && building.photos?.some((photo) => photo.type === type)) {
        const label = type === 'ENTRANCE' ? 'An entrance photo' : 'A permission letter'
        throw ApiError.conflict(`${label} already exists — delete it first to replace it`)
      }
      assertOwnedUrl(url)
      const storedUrl = canonical(url)

      const photo = await buildingRepository.createPhoto({ buildingId, type, url: storedUrl })
      if (type === 'PERMISSION_LETTER') {
        await buildingRepository.upsertPermissionDocument(buildingId, storedUrl)
      }
      return { ...photo, url: await signOne(photo.url) }
    },

    async removePhoto(buildingId, photoId, user) {
      const photo = await buildingRepository.findPhotoById(photoId)
      if (!photo || photo.buildingId !== buildingId) throw ApiError.notFound('Photo not found')

      // Field roles may manage photos on their OWN buildings (so they can fix a
      // wrong entrance/selfie upload); admins/managers may manage any. Without
      // this the delete also destroys the file in object storage.
      const building = await buildingRepository.findById(buildingId)
      if (!building) throw ApiError.notFound('Photo not found')
      if (building.source === 'PERMISSION') await guardSocietyPhoto(building, photo.type, user)
      await assertMayModify(building, user)

      await buildingRepository.deletePhoto(photoId)
      if (photo.type === 'PERMISSION_LETTER') {
        await buildingRepository.clearPermissionDocument(buildingId, photo.url)
      }

      // File removal is best-effort — the record is gone either way.
      const key = storage?.keyFromUrl(photo.url)
      if (key) {
        try {
          await storage.delete({ key })
        } catch (err) {
          console.error('File deletion failed (row removed):', err.message)
        }
      }
    },

    /**
     * Admin bulk import: create-or-skip per row so re-uploading the same
     * sheet is idempotent. Missing zones/operators are created on the fly
     * (zone city defaults to 'Unknown' — editable later), mirroring the
     * operator-mapping import. Rich fields (floors, wings, …) arrive later
     * via the normal Update building flow.
     */
    async bulkCreateBuildings(rows, createdById) {
      const zonesByName = new Map(
        (await zoneRepository.listAll()).map((zone) => [zone.name.trim().toLowerCase(), zone]),
      )
      const operatorsByName = new Map(
        (await operatorRepository.listAll()).map((op) => [op.name.trim().toLowerCase(), op]),
      )
      const created = []
      const skipped = []
      let zonesCreated = 0
      let operatorsCreated = 0
      const seenInFile = new Set()

      for (const [index, row] of rows.entries()) {
        const rowNo = index + 1
        // 1. Operator (optional) — reuse or create.
        let operatorId = null
        const operatorName = row.operator?.trim()
        if (operatorName) {
          const key = operatorName.toLowerCase()
          let operator = operatorsByName.get(key)
          if (!operator) {
            operator = await operatorRepository.create({ name: operatorName })
            operatorsByName.set(key, operator)
            operatorsCreated++
          }
          operatorId = operator.id
        }

        // 2. Zone — reuse or create; link a fresh/unlinked zone to the operator.
        const zoneKey = row.zone.trim().toLowerCase()
        let zone = zonesByName.get(zoneKey)
        if (!zone) {
          zone = await zoneRepository.create({
            name: row.zone.trim(),
            city: 'Unknown',
            ...(operatorId && { operatorId }),
          })
          zonesByName.set(zoneKey, zone)
          zonesCreated++
        } else if (operatorId && !zone.operatorId) {
          zone = await zoneRepository.update(zone.id, { operatorId })
          zonesByName.set(zoneKey, zone)
        }

        // 3. Building — skip duplicates (same name in the same zone).
        const dupKey = `${zoneKey}|${row.buildingName.trim().toLowerCase()}`
        if (seenInFile.has(dupKey)) {
          skipped.push({ row: rowNo, buildingName: row.buildingName, reason: 'duplicate in file' })
          continue
        }
        seenInFile.add(dupKey)
        const existing = await buildingRepository.findByNameInZone(row.buildingName.trim(), zone.id)
        if (existing) {
          skipped.push({ row: rowNo, buildingName: row.buildingName, reason: 'already exists in zone' })
          continue
        }

        const hasDetails = row.homePass != null || row.remark
        const building = await buildingRepository.create({
          buildingName: row.buildingName.trim(),
          formattedAddress: row.buildingName.trim(),
          latitude: row.latitude,
          longitude: row.longitude,
          zoneId: zone.id,
          createdById,
          feasibleStatus: 'FEASIBLE',
          surveyStatus: 'COMPLETED',
          isLive: false,
          ...(hasDetails && {
            details: {
              create: {
                ...(row.homePass != null && { homePass: row.homePass }),
                ...(row.remark && { remarks: row.remark }),
              },
            },
          }),
        })
        created.push(building.id)
      }

      return {
        createdCount: created.length,
        skipped,
        zonesCreated,
        operatorsCreated,
        total: rows.length,
      }
    },

    async deleteBuilding(id) {
      await removeOneBuilding(id)
    },

    // ADMIN-only bulk delete of the ticked rows. Each is deleted with the very
    // same guard as the single delete, so a building still on a fiber is
    // skipped (with a reason) rather than force-deleted into an orphan — the
    // caller gets counts, not an all-or-nothing failure.
    async bulkDeleteBuildings({ ids }) {
      const deleted = []
      const skipped = []
      for (const id of ids) {
        const existing = await buildingRepository.findById(id)
        const name = existing?.buildingName ?? id
        try {
          await removeOneBuilding(id)
          deleted.push({ id, name })
        } catch (err) {
          skipped.push({ id, name, reason: err.message })
        }
      }
      return { deletedCount: deleted.length, deleted, skipped }
    },
  }
}
