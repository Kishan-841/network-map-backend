import { Router } from 'express'
import { requireAuth, requireRole } from '../../middleware/auth.js'
import { validateBody, validateQuery } from '../../middleware/validate.js'
import { audit } from '../system-logs/audit.js'
import { feasibilityLimiter } from '../../middleware/rate-limit.js'
import { createBuildingSchema, listQuerySchema, nearbyQuerySchema } from './complaints.schemas.js'
import { complaintsController } from './complaints.controller.js'

export const complaintRoutes = Router()

// Reads (spec 2026-10-26-complaints-design §7), plus Fetch location (spec 2026-12-19) below. Scope rides the customer's building read
// rule inside the service: out of scope → 404, a role with no scope → an empty list.
// Status changes come later, with the real complaints API.
complaintRoutes.use(requireAuth)

complaintRoutes.get('/', validateQuery(listQuerySchema), complaintsController.list)

// The tab badge (audit, 1 Dec 2026): one count instead of the whole list every minute.
complaintRoutes.get('/open-count', complaintsController.openCount)

// Before '/:id' so "sync-status" is not read as a complaint id.
complaintRoutes.get('/sync-status', requireRole('ADMIN'), complaintsController.syncStatus)

// Hour-wise chart of today's complaints (spec 2026-12-19 §2). Before '/:id'.
complaintRoutes.get('/hourly', complaintsController.hourly)

complaintRoutes.get('/:id', complaintsController.get)

// Fetch location (spec 2026-12-19 §3–5). No role list: whoever can read the complaint may (the scope inside the service
// answers 404 otherwise); READ_ONLY never gets here for the write (src/lib/read-only.js refuses non-GETs).
// Rate-limited like the partner building search (feasibilityLimiter: 60 / 15 min per IP) — it names buildings.
complaintRoutes.get('/:id/nearby-buildings', feasibilityLimiter, validateQuery(nearbyQuerySchema), complaintsController.nearbyBuildings)

complaintRoutes.post(
  '/:id/building',
  // Logged against the complaint (recordId); buildingId = the new building, so a failure never names a building.
  audit('Complaint', 'CreateBuilding', {
    describe: (req, _old, body) =>
      `Building '${req.body?.buildingName ?? '?'}' added from complaint ${req.params.id}` +
      (body?.data?.customerId ? ` (customer ${body.data.customerId} put under it)` : ''),
    buildingId: (_req, body) => body?.data?.building?.id ?? null,
    newValue: (req, body) => ({
      complaintId: req.params.id,
      customerId: body?.data?.customerId ?? null,
      buildingName: req.body?.buildingName ?? null,
      latitude: req.body?.latitude ?? null,
      longitude: req.body?.longitude ?? null,
      accuracy: req.body?.accuracy ?? null,
    }),
  }),
  validateBody(createBuildingSchema),
  complaintsController.createBuilding,
)
