import { Router } from 'express'
import { ApiError } from '../../lib/api-error.js'
import { requireAuth, requireRole } from '../../middleware/auth.js'
import { validateQuery } from '../../middleware/validate.js'
import { audit } from '../system-logs/audit.js'
import { attendanceService } from './attendance.service.js'
import { calendarQuerySchema, teamQuerySchema } from './attendance.schemas.js'

/** Attendance, read from the HRMS (spec docs/superpowers/specs/2026-12-29-hrms-attendance-design.md). */
export const attendanceRoutes = Router()
attendanceRoutes.use(requireAuth)

const wrap = (fn, status = 200) => async (req, res, next) => {
  try {
    res.status(status).json({ success: true, data: await fn(req) })
  } catch (err) {
    next(err)
  }
}

attendanceRoutes.get('/today', wrap((req) => attendanceService.today(req.user)))
attendanceRoutes.get('/calendar', validateQuery(calendarQuerySchema), wrap((req) => attendanceService.calendar(req.user, req.validatedQuery)))
attendanceRoutes.get('/team', validateQuery(teamQuerySchema), wrap((req) => attendanceService.team(req.user, req.validatedQuery)))
attendanceRoutes.get('/sync', requireRole('ADMIN'), wrap(() => attendanceService.syncStatus()))
attendanceRoutes.post('/sync', requireRole('ADMIN'), audit('Attendance', 'SyncHrms'), wrap(() => attendanceService.syncNow(), 202))

// Until 29 Dec 2026 a day was started, ended and marked here. App versions from before then still call these.
const gone = (req, res, next) => next(new ApiError(410, 'ATTENDANCE_IN_HRMS', 'Attendance is now taken from the HRMS. Punch in and out there.'))
for (const path of ['/selfie', '/start', '/end', '/holidays']) attendanceRoutes.post(path, gone)
for (const path of ['/override', '/settings']) attendanceRoutes.put(path, gone)
