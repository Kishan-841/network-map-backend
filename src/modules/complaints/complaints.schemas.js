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
 * `resolved_today` / `closed_today` / `done_today` = finished since IST midnight.
 * `raisedFrom` / `raisedTo` = IST days (YYYY-MM-DD, inclusive) the complaint was raised on.
 */
export const listQuerySchema = z.object({
  status: blankToUndefined(z.enum(['open', 'all', 'done_today', 'resolved_today', 'closed_today', 'PENDING', 'WAITING_CUSTOMER', 'RESOLVED', 'CLOSED']).optional()).transform(
    (v) => v ?? 'open',
  ),
  q: filterText,
  zoneId: filterText,
  buildingId: filterText,
  customerId: filterText,
  type: filterText,
  raisedFrom: istDayParam,
  raisedTo: istDayParam,
  page: pageInt(10_000).transform((v) => v ?? 1),
  pageSize: pageInt(100).transform((v) => v ?? 30),
})
