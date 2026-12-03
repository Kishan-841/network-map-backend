import { Router } from 'express'
import multer from 'multer'
import { ApiError } from '../../lib/api-error.js'
import { uploadLimiter } from '../../middleware/rate-limit.js'
import { requireAuth, requireRole } from '../../middleware/auth.js'
import { validateBody, validateQuery } from '../../middleware/validate.js'
import { audit } from '../system-logs/audit.js'
import { attendanceService } from './attendance.service.js'
import { calendarQuerySchema, holidaySchema, overrideSchema, proofSchema, settingsSchema, teamQuerySchema } from './attendance.schemas.js'

/** Start / End day + attendance (spec docs/superpowers/specs/2026-11-27-technicians-02-attendance-design.md). */
export const attendanceRoutes = Router()
attendanceRoutes.use(requireAuth)

const wrap = (fn, status = 200) => async (req, res, next) => {
  try {
    res.status(status).json({ success: true, data: await fn(req) })
  } catch (err) {
    next(err)
  }
}

// The selfie upload for Start / End day: images only, filed under the person's own folder.
const selfie = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024 },
  fileFilter: (req, file, cb) =>
    ['image/jpeg', 'image/png', 'image/webp'].includes(file.mimetype) ? cb(null, true) : cb(ApiError.badRequest('Only JPEG, PNG or WebP photos')),
})
attendanceRoutes.post('/selfie', uploadLimiter, selfie.single('file'), wrap((req) => attendanceService.saveSelfie(req.user, req.file), 201))

attendanceRoutes.get('/today', wrap((req) => attendanceService.today(req.user)))
attendanceRoutes.post('/start', audit('Attendance', 'StartDay'), validateBody(proofSchema), wrap((req) => attendanceService.start(req.user, req.body), 201))
attendanceRoutes.post('/end', audit('Attendance', 'EndDay'), validateBody(proofSchema), wrap((req) => attendanceService.end(req.user, req.body)))
attendanceRoutes.get('/calendar', validateQuery(calendarQuerySchema), wrap((req) => attendanceService.calendar(req.user, req.validatedQuery)))
attendanceRoutes.get('/team', validateQuery(teamQuerySchema), wrap((req) => attendanceService.team(req.user, req.validatedQuery)))
attendanceRoutes.put('/override', audit('Attendance', 'MarkDay'), validateBody(overrideSchema), wrap((req) => attendanceService.override(req.user, req.body)))

// Off days are the admin's choice (owner, 27 Nov 2026); anyone signed in may read them.
attendanceRoutes.get('/holidays', wrap(() => attendanceService.holidays()))
attendanceRoutes.post('/holidays', requireRole('ADMIN'), audit('Attendance', 'AddHoliday'), validateBody(holidaySchema), wrap((req) => attendanceService.addHoliday(req.body), 201))
attendanceRoutes.delete('/holidays/:id', requireRole('ADMIN'), audit('Attendance', 'DeleteHoliday'), wrap((req) => attendanceService.deleteHoliday(req.params.id)))
attendanceRoutes.get('/settings', wrap(() => attendanceService.settings()))
attendanceRoutes.put('/settings', requireRole('ADMIN'), audit('Attendance', 'WeeklyOff'), validateBody(settingsSchema), wrap((req) => attendanceService.saveSettings(req.body)))
