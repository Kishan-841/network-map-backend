import { Router } from 'express'
import { z } from 'zod'
import { requireAuth } from '../../middleware/auth.js'
import { validateQuery } from '../../middleware/validate.js'
import { enquiriesService as service } from './enquiries.service.js'

/** Open Synnefo enquiries, read-only (spec 2026-12-02-synnefo-enquiries-design). */
export const enquiryRoutes = Router()
enquiryRoutes.use(requireAuth)

const wrap = (fn) => async (req, res, next) => {
  try {
    res.json({ success: true, data: await fn(req) })
  } catch (err) {
    next(err)
  }
}
const int = (min, max) => z.preprocess((v) => (v === '' || v == null ? undefined : Number(v)), z.number().int().min(min).max(max).optional())

enquiryRoutes.get(
  '/',
  validateQuery(z.object({ stage: int(0, 20), q: z.string().trim().max(80).optional(), page: int(1, 10_000), pageSize: int(1, 50) })),
  wrap((req) => service.list(req.user, { ...req.validatedQuery, page: req.validatedQuery.page ?? 1, pageSize: req.validatedQuery.pageSize ?? 30 })),
)
enquiryRoutes.get('/count', wrap((req) => service.count(req.user)))
// After '/count', so that is not read as an enquiry number.
enquiryRoutes.get('/:externalNo', wrap((req) => service.get(req.user, String(req.params.externalNo).slice(0, 40))))
