import { Router } from 'express'
import { requireAuth, requireRole } from '../../middleware/auth.js'
import { validateQuery } from '../../middleware/validate.js'
import { audit } from '../system-logs/audit.js'
import { listRunsQuerySchema } from './customer-sync.schemas.js'
import { customerSyncController } from './customer-sync.controller.js'

export const customerSyncRoutes = Router()

// Pulling from the billing admin is ADMIN-only, every route.
customerSyncRoutes.use(requireAuth, requireRole('ADMIN'))

// "Fetch now": one run over every Active Synnefo customer (spec 2026-12-03); the nightly run uses the same path.
customerSyncRoutes.post(
  '/runs',
  audit('CustomerSync', 'Start', { describe: () => 'Fetch every Active customer from Synnefo', newValue: () => ({ zoneName: '*' }) }),
  customerSyncController.start,
)
customerSyncRoutes.get('/runs', validateQuery(listRunsQuerySchema), customerSyncController.list)
customerSyncRoutes.get('/runs/:id', customerSyncController.get)
