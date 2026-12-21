import { z } from 'zod'

const blankToUndefined = (schema) => z.preprocess((v) => (v === '' || v === null ? undefined : v), schema)
const filterText = blankToUndefined(z.string().trim().max(200).optional())
const pageInt = (max) =>
  blankToUndefined(
    z.preprocess(
      (v) => (typeof v === 'string' && /^\d+$/.test(v.trim()) ? Number(v.trim()) : v),
      z.number().int().min(1).max(max).optional(),
    ),
  )

const istDayParam = blankToUndefined(z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD').optional())

/**
 * GET /complaints (spec 2026-10-26-complaints-design §7). `open` = Pending + Waiting for customer;
 * `today_or_open` = raised today (IST) OR still open, whenever raised (spec 2026-12-19 — the app tab's default);
 * `resolved_today` / `closed_today` / `done_today` = finished since IST midnight.
 * `done` = resolved or closed, whenever (spec 2026-12-21); `age` = hours open (`ageBucket` in the service).
 * `raisedFrom` / `raisedTo` = IST days (YYYY-MM-DD, inclusive) the complaint was raised on.
 */
export const listQuerySchema = z.object({
  status: blankToUndefined(z.enum(['open', 'today_or_open', 'all', 'done', 'done_today', 'resolved_today', 'closed_today', 'PENDING', 'WAITING_CUSTOMER', 'RESOLVED', 'CLOSED']).optional()).transform(
    (v) => v ?? 'open',
  ),
  q: filterText,
  zoneId: filterText,
  buildingId: filterText,
  customerId: filterText,
  type: filterText,
  raisedFrom: istDayParam,
  raisedTo: istDayParam,
  age: blankToUndefined(z.enum(['lt2', '2to4', '4to8', '8to12', '12to24', 'gt24']).optional()),
  page: pageInt(10_000).transform((v) => v ?? 1),
  pageSize: pageInt(100).transform((v) => v ?? 30),
})

/** A query-string coordinate: required, a real number in range (no '' → 0). */
const coord = (min, max) =>
  z.preprocess(
    (v) => (typeof v === 'string' && v.trim() !== '' ? Number(v.trim()) : v),
    z.number().finite().min(min).max(max),
  )

/** GET /complaints/:id/nearby-buildings (spec 2026-12-19 §3b). */
export const nearbyQuerySchema = z.object({
  latitude: coord(-90, 90),
  longitude: coord(-180, 180),
})

/** POST /complaints/:id/building — Fetch location → a new building (spec 2026-12-19 §4). */
export const createBuildingSchema = z.object({
  buildingName: z.string().trim().min(2, 'Name the building (2 letters or more)').max(120),
  latitude: z.number().finite().min(-90).max(90),
  longitude: z.number().finite().min(-180).max(180),
  accuracy: z.number().finite().min(0).optional(),
})
