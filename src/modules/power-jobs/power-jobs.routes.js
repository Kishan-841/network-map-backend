import { Router } from 'express'
import multer from 'multer'
import { z } from 'zod'
import { requireAuth, requireRole } from '../../middleware/auth.js'
import { validateBody, validateQuery } from '../../middleware/validate.js'
import { ApiError } from '../../lib/api-error.js'
import { uploadLimiter } from '../../middleware/rate-limit.js'
import { audit } from '../system-logs/audit.js'
import { powerJobService as service } from './power-jobs.service.js'

/** Power jobs (spec docs/superpowers/specs/2026-11-28-technicians-06-power-jobs-design.md). */
export const powerJobRoutes = Router()
powerJobRoutes.use(requireAuth)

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
const MONTH = z.string().regex(/^\d{4}-\d{2}$/)

powerJobRoutes.get('/materials', wrap(() => service.materials()))
powerJobRoutes.get('/hint', validateQuery(z.object({ buildingId: z.string().min(1) })), wrap((req) => service.hint(req.user, req.validatedQuery.buildingId)))
powerJobRoutes.get('/', validateQuery(z.object({ month: MONTH.optional(), status: z.enum(['OPEN', 'DONE']).optional() })), wrap((req) => service.list(req.user, req.validatedQuery)))
powerJobRoutes.get('/report', validateQuery(z.object({ month: MONTH })), wrap((req) => service.report(req.user, req.validatedQuery)))
powerJobRoutes.get('/:id', wrap((req) => service.get(req.user, req.params.id)))
powerJobRoutes.post('/', uploadLimiter, photoUpload.single('file'), audit('PowerJob', 'Create'), wrap((req) => service.create(req.user, req.body, req.file), 201))
powerJobRoutes.post('/:id/after', uploadLimiter, photoUpload.single('file'), audit('PowerJob', 'After'), wrap((req) => service.addAfter(req.user, req.params.id, req.body, req.file), 201))
powerJobRoutes.patch(
  '/:id',
  validateBody(z.object({ phase: z.enum(['BEFORE', 'AFTER']), materials: z.array(z.object({ key: z.string(), qty: z.number() })).optional(), customers: z.number().optional() })),
  audit('PowerJob', 'Edit'),
  wrap((req) => service.update(req.user, req.params.id, req.body)),
)
powerJobRoutes.post('/:id/photo', uploadLimiter, photoUpload.single('file'), wrap((req) => service.photo(req.user, req.params.id, req.body.phase, req.file), 201))
powerJobRoutes.delete('/:id', requireRole('ADMIN'), audit('PowerJob', 'Delete'), wrap((req) => service.remove(req.user, req.params.id)))
