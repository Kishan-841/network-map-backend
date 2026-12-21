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
fiberCutRoutes.delete('/:id/photo', wrap((req) => service.removePhoto(req.user, req.params.id, req.body?.phase ?? req.query.phase, req.body?.url ?? req.query.url)))
fiberCutRoutes.post('/:id/report', audit('FiberCut', 'Report'), wrap((req) => service.report(req.user, req.params.id)))
fiberCutRoutes.post('/:id/approve', requireRole('ADMIN'), audit('FiberCut', 'Approve'), wrap((req) => service.approve(req.user, req.params.id)))
fiberCutRoutes.post(
  '/:id/reject',
  requireRole('ADMIN'),
  validateBody(z.object({ reason: z.string().trim().min(1, 'A reason is required').max(500) })),
  audit('FiberCut', 'Reject'),
  wrap((req) => service.reject(req.user, req.params.id, req.body)),
)
/** Indian mobile: 10 digits starting 6-9; "+91", "91", "0", spaces and dashes are dropped. Returns the 10 digits or null. */
export function indianMobile(raw) {
  const digits = String(raw ?? '').replace(/[\s-]/g, '').replace(/^\+91/, '').replace(/^91(?=\d{10}$)/, '').replace(/^0(?=\d{10}$)/, '')
  return /^[6-9]\d{9}$/.test(digits) ? digits : null
}
const closeSchema = z
  .object({
    afterNote: z.string().trim().max(1000).optional(),
    repairFiberLabel: z.string().trim().max(100).optional(),
    repairCoreCount: z.number().int().optional(),
    // Optional so old app builds (no "who fixed it" step) can still close.
    fixedBy: z.enum(['OWN_TEAM', 'VENDOR']).optional(),
    vendorName: z.string().trim().nullish(),
    vendorPhone: z.string().nullish(),
  })
  .superRefine((b, ctx) => {
    if (b.fixedBy !== 'VENDOR') return
    if (!b.vendorName) ctx.addIssue({ code: 'custom', path: ['vendorName'], message: "Type the vendor's name" })
    else if (b.vendorName.length < 2 || b.vendorName.length > 80) ctx.addIssue({ code: 'custom', path: ['vendorName'], message: "The vendor's name must be 2 to 80 characters" })
    if (!b.vendorPhone?.trim()) ctx.addIssue({ code: 'custom', path: ['vendorPhone'], message: "Type the vendor's phone number" })
    else if (!indianMobile(b.vendorPhone)) ctx.addIssue({ code: 'custom', path: ['vendorPhone'], message: "The vendor's phone must be a 10-digit mobile number" })
  })
  .transform((b) => (b.fixedBy === 'VENDOR' ? { ...b, vendorPhone: indianMobile(b.vendorPhone) } : { ...b, vendorName: null, vendorPhone: null }))
fiberCutRoutes.post('/:id/close', validateBody(closeSchema), audit('FiberCut', 'Close'), wrap((req) => service.close(req.user, req.params.id, req.body)))
