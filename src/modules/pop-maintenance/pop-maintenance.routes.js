import { Router } from 'express'
import multer from 'multer'
import { z } from 'zod'
import { requireAuth, requireRole } from '../../middleware/auth.js'
import { validateBody, validateQuery } from '../../middleware/validate.js'
import { ApiError } from '../../lib/api-error.js'
import { uploadLimiter } from '../../middleware/rate-limit.js'
import { audit } from '../system-logs/audit.js'
import { popMaintenanceService as service } from './pop-maintenance.service.js'

/** POP maintenance (spec docs/superpowers/specs/2026-11-27-technicians-03-pop-maintenance-design.md). */
export const popMaintenanceRoutes = Router()
popMaintenanceRoutes.use(requireAuth)

const wrap = (fn, status = 200) => async (req, res, next) => {
  try {
    res.status(status).json({ success: true, data: await fn(req) })
  } catch (err) {
    next(err)
  }
}
const month = z.string().regex(/^\d{4}-\d{2}$/, 'Use YYYY-MM')
const photoUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024 },
  fileFilter: (req, file, cb) =>
    ['image/jpeg', 'image/png', 'image/webp'].includes(file.mimetype) ? cb(null, true) : cb(ApiError.badRequest('Only JPEG, PNG or WebP photos')),
})
const coord = (v) => (v === undefined || v === '' ? undefined : Number.isFinite(Number(v)) ? Number(v) : NaN)

popMaintenanceRoutes.get('/pops', validateQuery(z.object({ month: month.optional() })), wrap((req) => service.pops(req.user, req.validatedQuery)))
popMaintenanceRoutes.get(
  '/',
  validateQuery(z.object({ month: month.optional(), status: z.enum(['DRAFT', 'SUBMITTED', 'APPROVED', 'REJECTED']).optional(), popId: z.string().optional() })),
  wrap((req) => service.list(req.user, req.validatedQuery)),
)
popMaintenanceRoutes.post(
  '/',
  validateBody(z.object({ popId: z.string().min(1) })),
  audit('PopMaintenance', 'Start'),
  async (req, res, next) => {
    try {
      const { report, created } = await service.start(req.user, req.body)
      res.status(created ? 201 : 200).json({ success: true, data: report })
    } catch (err) {
      next(err)
    }
  },
)
popMaintenanceRoutes.get('/:id', wrap((req) => service.get(req.user, req.params.id)))
popMaintenanceRoutes.patch(
  '/:id',
  validateBody(z.object({ rackSizeU: z.number().int().min(1).max(60).nullable() })),
  wrap((req) => service.update(req.user, req.params.id, req.body)),
)
popMaintenanceRoutes.post(
  '/:id/photos',
  uploadLimiter,
  photoUpload.single('file'),
  wrap((req) => {
    const latitude = coord(req.body.latitude)
    const longitude = coord(req.body.longitude)
    if (Number.isNaN(latitude) || Number.isNaN(longitude)) throw ApiError.badRequest('Bad location')
    return service.addPhoto(req.user, req.params.id, { item: req.body.item, phase: req.body.phase, latitude, longitude }, req.file)
  }, 201),
)
popMaintenanceRoutes.delete('/:id/photos/:photoId', wrap((req) => service.removePhoto(req.user, req.params.id, req.params.photoId)))
popMaintenanceRoutes.post('/:id/submit', audit('PopMaintenance', 'Submit'), wrap((req) => service.submit(req.user, req.params.id)))
popMaintenanceRoutes.post('/:id/approve', requireRole('ADMIN'), audit('PopMaintenance', 'Approve'), wrap((req) => service.approve(req.user, req.params.id)))
popMaintenanceRoutes.post(
  '/:id/reject',
  requireRole('ADMIN'),
  validateBody(z.object({ reason: z.string().trim().min(1, 'A reason is required').max(500) })),
  audit('PopMaintenance', 'Reject'),
  wrap((req) => service.reject(req.user, req.params.id, req.body)),
)
