import { Router } from 'express'
import { requireAuth, requireRole } from '../../middleware/auth.js'
import { validateBody, validateQuery } from '../../middleware/validate.js'
import { audit, createAudit } from '../system-logs/audit.js'
import { systemLogService } from '../system-logs/system-log.service.js'
import { listRunsQuerySchema, startRunsSchema } from './customer-sync.schemas.js'
import { customerSyncController } from './customer-sync.controller.js'

export const customerSyncRoutes = Router()

// Pulling from the billing admin is ADMIN-only, every route.
customerSyncRoutes.use(requireAuth, requireRole('ADMIN'))

customerSyncRoutes.get('/zones', customerSyncController.zones)

const auditStart = audit('CustomerSync', 'Start', {
  describe: (req) => `Fetch customers from Synnefo: ${(Array.isArray(req.body?.zoneNames) ? req.body.zoneNames : []).join(', ')}`,
  newValue: (req) => ({ zoneNames: Array.isArray(req.body?.zoneNames) ? req.body.zoneNames : [], dryRun: req.body?.dryRun === true }),
})

customerSyncRoutes.post(
  '/runs',
  // A dry run changes nothing, so it leaves no log entry.
  (req, res, next) => (req.body?.dryRun === true ? next() : auditStart(req, res, next)),
  validateBody(startRunsSchema),
  customerSyncController.start,
)

// A 200 reuses an existing save, so only new runs (202) and failures are logged.
const auditApply = createAudit((entry) => (entry.statusCode === 200 ? undefined : systemLogService.recordLog(entry)))

// Saves a preview's rows without reading Synnefo again.
customerSyncRoutes.post(
  '/runs/:id/apply',
  auditApply('CustomerSync', 'Start', {
    describe: (req, _old, body) => `Save Synnefo preview: ${body?.data?.runs?.[0]?.zoneName ?? req.params.id}`,
    recordId: (req, body) => body?.data?.runs?.[0]?.id ?? req.params.id,
    newValue: (req, body) => ({
      zoneNames: body?.data?.runs?.[0]?.zoneName ? [body.data.runs[0].zoneName] : [],
      dryRun: false,
      fromPreview: req.params.id,
    }),
  }),
  customerSyncController.apply,
)

customerSyncRoutes.get('/runs', validateQuery(listRunsQuerySchema), customerSyncController.list)
customerSyncRoutes.get('/runs/:id', customerSyncController.get)
