import { Router } from 'express'
import multer from 'multer'
import { z } from 'zod'
import { requireAuth, requireRole } from '../../middleware/auth.js'
import { validateBody, validateQuery } from '../../middleware/validate.js'
import { ApiError } from '../../lib/api-error.js'
import { uploadLimiter } from '../../middleware/rate-limit.js'
import { audit } from '../system-logs/audit.js'
import { fiberCutService as service } from './fiber-cuts.service.js'

/** Fibre cut reports (spec docs/superpowers/specs/2026-11-27-technicians-04-fibre-cuts-design.md). */
export const fiberCutRoutes = Router()
fiberCutRoutes.use(requireAuth)

const wrap = (fn, status = 200) => async (req, res, next) => {
  try {
    res.status(status).json({ success: true, data: await fn(req) })
  } catch (err) {
    next(err)
  }
}
const photoUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024 },
  fileFilter: (req, file, cb) =>
    ['image/jpeg', 'image/png', 'image/webp'].includes(file.mimetype) ? cb(null, true) : cb(ApiError.badRequest('Only JPEG, PNG or WebP photos')),
})
const fields = {
  zoneId: z.string().min(1),
  fiberId: z.string().min(1).nullish(),
  routeName: z.string().trim().max(200).optional(),
  coreCount: z.number().int().optional(),
  details: z.string().trim().max(1000).nullish(),
  cutFiberLabel: z.string().trim().max(100).nullish(),
}

fiberCutRoutes.get('/', validateQuery(z.object({ status: z.enum(['DRAFT', 'REPORTED', 'APPROVED', 'REJECTED', 'CLOSED']).optional() })), wrap((req) => service.list(req.user, req.validatedQuery)))
fiberCutRoutes.post('/', validateBody(z.object(fields)), audit('FiberCut', 'Create'), wrap((req) => service.create(req.user, req.body), 201))
fiberCutRoutes.get('/:id', wrap((req) => service.get(req.user, req.params.id)))
fiberCutRoutes.patch('/:id', validateBody(z.object(fields).partial()), wrap((req) => service.update(req.user, req.params.id, req.body)))
fiberCutRoutes.post('/:id/photo', uploadLimiter, photoUpload.single('file'), wrap((req) => service.photo(req.user, req.params.id, req.body.phase, req.file), 201))
fiberCutRoutes.post('/:id/report', audit('FiberCut', 'Report'), wrap((req) => service.report(req.user, req.params.id)))
fiberCutRoutes.post('/:id/approve', requireRole('ADMIN'), audit('FiberCut', 'Approve'), wrap((req) => service.approve(req.user, req.params.id)))
fiberCutRoutes.post(
  '/:id/reject',
  requireRole('ADMIN'),
  validateBody(z.object({ reason: z.string().trim().min(1, 'A reason is required').max(500) })),
  audit('FiberCut', 'Reject'),
  wrap((req) => service.reject(req.user, req.params.id, req.body)),
)
fiberCutRoutes.post('/:id/close', validateBody(
    z.object({
      afterNote: z.string().trim().max(1000).optional(),
      repairFiberLabel: z.string().trim().max(100).optional(),
      repairCoreCount: z.number().int().optional(),
    }),
  ), audit('FiberCut', 'Close'), wrap((req) => service.close(req.user, req.params.id, req.body)))
