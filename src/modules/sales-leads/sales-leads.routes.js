import { Router } from 'express'
import { z } from 'zod'
import { requireAuth } from '../../middleware/auth.js'
import { validateQuery } from '../../middleware/validate.js'
import { salesLeadsService as service } from './sales-leads.service.js'

/** Cold-call leads for sales (spec 2026-12-11-sales-daily-activities). Read-only. */
export const salesLeadRoutes = Router()
salesLeadRoutes.use(requireAuth)

const wrap = (fn) => async (req, res, next) => {
  try {
    res.json({ success: true, data: await fn(req) })
  } catch (err) {
    next(err)
  }
}
const int = (min, max) => z.preprocess((v) => (v === '' || v == null ? undefined : Number(v)), z.number().int().min(min).max(max).optional())
const realDay = (v) => {
  const d = new Date(`${v}T00:00:00Z`)
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === v
}
const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Day must look like 2026-12-11').refine(realDay, 'Not a real day').optional()
const userId = z.string().min(1).max(40).optional()

salesLeadRoutes.get(
  '/',
  validateQuery(z.object({ userId, day, stage: int(0, 20), q: z.string().trim().max(80).optional(), page: int(1, 10_000), pageSize: int(1, 50) })),
  wrap((req) => service.list(req.user, { ...req.validatedQuery, page: req.validatedQuery.page ?? 1, pageSize: req.validatedQuery.pageSize ?? 30 })),
)
salesLeadRoutes.get('/summary', validateQuery(z.object({ userId, day })), wrap((req) => service.summary(req.user, req.validatedQuery)))
