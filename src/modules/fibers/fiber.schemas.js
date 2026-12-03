import { z } from 'zod'
import { RATIO_PORTS, closureCablesSchema, closureImagesSchema } from '../closures/closure.schemas.js'
import { CORE_COUNTS, FIBER_TYPES } from '../../lib/fiber-constants.js'

// Shared with the closure schemas — see lib/fiber-constants.js for why.
export { CORE_COUNTS, FIBER_TYPES } from '../../lib/fiber-constants.js'

// Numbers arrive from HTML forms as strings; a blank field means "not supplied",
// not "zero". z.coerce would turn '' into 0, so preprocess to undefined instead.
const num = (schema) => z.preprocess((v) => (v === '' || v === null ? undefined : v), schema)

const pointSchema = z
  .object({
    type: z.enum(['WAYPOINT', 'POP', 'CLOSURE', 'BUILDING', 'SPLITTER']).default('WAYPOINT'),
    latitude: z.number().min(-90).max(90),
    longitude: z.number().min(-180).max(180),
    popId: z.string().nullish(),
    closureId: z.string().nullish(),
    buildingId: z.string().nullish(),
    splitterId: z.string().nullish(),
    // A closure dropped while drawing is minted through this payload, so it
    // has to carry the same survey sheet the closure form asks for — otherwise
    // what the card collected is quietly thrown away.
    newClosure: z
      .object({
        kind: z.string().trim().max(50).nullish(),
        notes: z.string().trim().max(500).nullish(),
        fiberType: z.enum(FIBER_TYPES).nullish(),
        tubeCount: num(z.number().int().min(0).max(4).nullish()),
        inCoreCount: num(z.number().int().nullish()).refine(
          (v) => v == null || CORE_COUNTS.includes(v),
          'Cores must be one of 2, 4, 6, 12, 24, 48',
        ),
        outCoreCount: num(z.number().int().nullish()).refine(
          (v) => v == null || CORE_COUNTS.includes(v),
          'Cores must be one of 2, 4, 6, 12, 24, 48',
        ),
        images: closureImagesSchema,
        cables: closureCablesSchema,
      })
      .nullish(),
    newPop: z.object({ name: z.string().trim().min(1).max(100) }).nullish(),
    // A splitter dropped straight onto the line: no closure, its own S-code.
    newSplitter: z
      .object({
        ratio: z.enum(Object.keys(RATIO_PORTS)),
        fiberType: z.enum(['MAIN', 'SUB']).nullish(),
        location: z.enum(['S1', 'S2', 'S3']).default('S1'),
      })
      .nullish(),
  })
  .superRefine((p, ctx) => {
    const has = {
      POP: p.popId || p.newPop,
      CLOSURE: p.closureId || p.newClosure,
      BUILDING: p.buildingId,
      SPLITTER: p.splitterId || p.newSplitter,
    }
    if (p.type !== 'WAYPOINT' && !has[p.type]) {
      ctx.addIssue({ code: 'custom', message: `${p.type} point needs its reference` })
    }
  })

const fiberFields = z
  .object({
    name: z.string().trim().min(1).max(100).optional(),
    coreCount: z.number().refine((n) => CORE_COUNTS.includes(n), 'coreCount must be one of 2,4,6,12,24,48'),
    cableType: z.enum(FIBER_TYPES).nullish(),
    status: z.enum(['PLANNED', 'LIVE', 'CUT']).default('PLANNED'),
    oltId: z.string().nullish(),
    ponPort: num(z.number().int().min(1).max(256).nullish()),
    cableTag: z.string().trim().max(100).nullish(),
    placement: z.enum(['IN', 'OUT']).nullish(),
    operatorId: z.string().nullish(),
    zoneId: z.string().min(1),
    notes: z.string().trim().max(500).nullish(),
    images: z.array(z.string()).max(20).nullish(),
    fromSplitterOutput: z.object({ splitterId: z.string(), portNo: z.number().int().min(1) }).nullish(),
    points: z.array(pointSchema).min(2).max(200),
    segmentLaidMeters: z.array(num(z.number().min(0).nullable())).nullish(),
  })

// Zod 4 refuses `.partial()` on an object that already carries refinements, so
// the cross-field rules cannot be shared with the partial variant. That suits the
// semantics anyway: a PATCH carries a fragment, so `{ ponPort: 5 }` is legal when
// the stored fiber already has an OLT. The service re-checks both rules against
// the merged values once it has loaded the existing row.
// zoneId is required here and optional in the partial below: every NEW fiber
// must say where it runs, or the map's zone filter quietly lies.
export const createFiberSchema = fiberFields.superRefine((f, ctx) => {
  if ((f.oltId == null) !== (f.ponPort == null)) {
    ctx.addIssue({ code: 'custom', message: 'oltId and ponPort go together' })
  }
  if (f.fromSplitterOutput && f.oltId) {
    ctx.addIssue({ code: 'custom', message: 'A fiber fed by a splitter has no OLT port of its own' })
  }
})

export const updateFiberSchema = fiberFields.partial()

export const segmentLaidSchema = z.object({ fiberLaidMeters: num(z.number().min(0).nullable()) })

export const cutSchema = z.object({ segmentId: z.string(), note: z.string().trim().max(300).nullish() })

/**
 * GET /fibers options (spec 2026-11-06 fibres-by-area). One of:
 *   ?bbox=west,south,east,north  → fibres whose box intersects it
 *   ?zoneId=<id>                 → that zone's fibres
 *   ?search=<text>&limit=1..50   → slim rows by name or zone name ('' = newest first)
 * none → the whole list, as before. Returns null when the query is malformed.
 */
export function parseFiberListQuery(query = {}) {
  // view=list: the app's Network list — row fields + counts, no points (audit, 1 Dec 2026).
  if (query.view !== undefined) return query.view === 'list' ? { view: 'list' } : null
  if (query.search !== undefined) {
    const limit = query.limit === undefined ? 50 : Number(query.limit)
    if (!Number.isInteger(limit) || limit < 1 || limit > 50) return null
    return { search: String(query.search).trim(), limit }
  }
  if (query.bbox !== undefined) {
    const parts = String(query.bbox).split(',').map((v) => (v.trim() === '' ? NaN : Number(v)))
    if (parts.length !== 4 || !parts.every(Number.isFinite)) return null
    const [west, south, east, north] = parts
    if (west > east || south > north) return null
    return { bbox: { west, south, east, north } }
  }
  if (query.zoneId !== undefined) {
    const zoneId = String(query.zoneId).trim()
    return zoneId ? { zoneId } : null
  }
  return {}
}
