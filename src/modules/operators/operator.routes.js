import { Router } from 'express'
import { requireAuth, requireRole } from '../../middleware/auth.js'
import { validateBody, validateQuery } from '../../middleware/validate.js'
import { audit } from '../system-logs/audit.js'
import { operatorRepository } from './operator.repository.js'
import {
  createOperatorSchema,
  updateOperatorSchema,
  listOperatorsQuerySchema,
  operatorImportSchema,
} from './operator.schemas.js'
import { operatorController } from './operator.controller.js'

export const operatorRoutes = Router()

operatorRoutes.use(requireAuth)
operatorRoutes.get(
  '/',
  // SURVEYOR reads it too: a surveyor drawing a fiber picks the operator whose
  // network it belongs to. SALES_MANAGER reads it to filter the registry by
  // operator when assigning. An AREA_HEAD edits fibre details in the app (27 Nov 2026).
  // The list is names and cities, nothing sensitive.
  requireRole('ADMIN', 'MANAGER', 'SUPERVISOR', 'SURVEYOR', 'SALES_MANAGER', 'AREA_HEAD'),
  validateQuery(listOperatorsQuerySchema),
  operatorController.list,
)
operatorRoutes.post(
  '/import',
  requireRole('ADMIN'),
  audit('Operator', 'MappingImport', {
    describe: (req, old, body) =>
      body?.data
        ? `Operator mapping: ${body.data.operatorsCreated} operators, ${body.data.zonesCreated} zones, ${body.data.surveyorsUpdated.length} surveyors`
        : 'Operator mapping import',
  }),
  validateBody(operatorImportSchema),
  operatorController.import,
)
operatorRoutes.post(
  '/',
  requireRole('ADMIN'),
  audit('Operator', 'Create', {
    describe: (req) => `Operator '${req.body?.name ?? 'unknown'}' created`,
  }),
  validateBody(createOperatorSchema),
  operatorController.create,
)
operatorRoutes.patch(
  '/:id',
  requireRole('ADMIN'),
  audit('Operator', 'Update', {
    load: (req) => operatorRepository.findById(req.params.id),
    describe: (req, old) => `Operator '${old?.name ?? req.params.id}' updated`,
  }),
  validateBody(updateOperatorSchema),
  operatorController.update,
)
operatorRoutes.delete(
  '/:id',
  requireRole('ADMIN'),
  audit('Operator', 'Delete', {
    load: (req) => operatorRepository.findById(req.params.id),
    describe: (req, old) => `Operator '${old?.name ?? req.params.id}' deleted`,
  }),
  operatorController.remove,
)
