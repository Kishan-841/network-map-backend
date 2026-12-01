import { Router } from 'express'
import { requireAuth, requireRole } from '../../middleware/auth.js'
import { validateQuery } from '../../middleware/validate.js'
import { listQuerySchema } from './complaints.schemas.js'
import { complaintsController } from './complaints.controller.js'

export const complaintRoutes = Router()

// Reads only (spec 2026-10-26-complaints-design §7). Scope rides the customer's building read
// rule inside the service: out of scope → 404, a role with no scope → an empty list.
// Status changes come later, with the real complaints API.
complaintRoutes.use(requireAuth)

complaintRoutes.get('/', validateQuery(listQuerySchema), complaintsController.list)

// The tab badge (audit, 1 Dec 2026): one count instead of the whole list every minute.
complaintRoutes.get('/open-count', complaintsController.openCount)

// Before '/:id' so "sync-status" is not read as a complaint id.
complaintRoutes.get('/sync-status', requireRole('ADMIN'), complaintsController.syncStatus)

complaintRoutes.get('/:id', complaintsController.get)
