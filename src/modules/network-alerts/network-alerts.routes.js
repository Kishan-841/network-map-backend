import { Router } from 'express'
import { z } from 'zod'
import { requireAuth } from '../../middleware/auth.js'
import { validateQuery } from '../../middleware/validate.js'
import { getPortalClient } from '../../lib/network-alerts/portal-client.js'
import { createNetworkAlertsService } from './network-alerts.service.js'
import { createFlapsService } from './flaps.service.js'

const service = createNetworkAlertsService({ client: getPortalClient() })
const flaps = createFlapsService({ client: getPortalClient() })

/** The OLT portal's incidents, linked to our customers / buildings / POPs (spec 2026-12-04). ADMIN only, read-only. */
export const networkAlertRoutes = Router()
networkAlertRoutes.use(requireAuth)

const wrap = (fn) => async (req, res, next) => {
  try {
    res.json({ success: true, data: await fn(req) })
  } catch (err) {
    next(err)
  }
}
const int = (min, max) => z.preprocess((v) => (v === '' || v == null ? undefined : Number(v)), z.number().int().min(min).max(max).optional())
const text = (max) => z.string().trim().min(1).max(max).optional()

networkAlertRoutes.get(
  '/',
  validateQuery(
    z.object({
      state: z.enum(['open', 'resolved']).optional(),
      cause: text(30),
      kind: text(40),
      zone: text(120),
      q: text(80),
      day: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
      page: int(1, 10_000),
      pageSize: int(1, 200),
    }),
  ),
  wrap((req) => service.list(req.user, { ...req.validatedQuery, page: req.validatedQuery.page ?? 1, pageSize: req.validatedQuery.pageSize ?? 30 })),
)
networkAlertRoutes.get('/count', wrap((req) => service.count(req.user)))
// Flapping ONUs / MACs, live from the portal (spec 2026-12-08). Before '/:id', which would swallow it.
networkAlertRoutes.get(
  '/flaps',
  validateQuery(z.object({ type: z.enum(['onu', 'mac']).optional() })),
  wrap((req) => flaps.list(req.user, { type: req.validatedQuery.type ?? 'onu' })),
)
networkAlertRoutes.get('/:id', wrap((req) => service.get(req.user, req.params.id)))
