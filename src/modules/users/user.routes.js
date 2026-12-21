import { Router } from 'express'
import { requireAuth, requireRole } from '../../middleware/auth.js'
import { validateBody, validateQuery } from '../../middleware/validate.js'
import {
  createUserSchema,
  updateUserSchema,
  listUsersQuerySchema,
  bulkZoneAssignSchema,
  bulkCreateUsersSchema,
  userAccessSchema,
  employeeIdImportSchema,
} from './user.schemas.js'
import { userController } from './user.controller.js'
import { audit } from '../system-logs/audit.js'
import { userRepository } from './user.repository.js'

export const userRoutes = Router()

userRoutes.use(requireAuth)
userRoutes.post(
  '/',
  requireRole('ADMIN', 'ACQUISITION_LEAD', 'MANAGER'),
  audit('User', 'Create', {
    describe: (req) => `User '${req.body?.email ?? 'unknown'}' created`,
  }),
  validateBody(createUserSchema),
  userController.create,
)
userRoutes.post(
  '/bulk-zones',
  requireRole('ADMIN'),
  audit('User', 'BulkZoneAssign', {
    describe: (req, old, body) =>
      body?.data
        ? `Bulk zone assignment: ${body.data.updated.length} updated, ${body.data.skipped.length} skipped`
        : 'Bulk zone assignment',
  }),
  validateBody(bulkZoneAssignSchema),
  userController.bulkZones,
)
userRoutes.post(
  '/bulk',
  requireRole('ADMIN'),
  audit('User', 'BulkCreate', {
    describe: (req, old, body) =>
      body?.data
        ? `Bulk user create: ${body.data.created.length} created, ${body.data.errors.length} error(s)`
        : 'Bulk user create',
  }),
  validateBody(bulkCreateUsersSchema),
  userController.bulkCreate,
)
// Employee IDs from a sheet of names (spec 2026-12-21). Before any '/:id' route.
userRoutes.post(
  '/employee-ids',
  requireRole('ADMIN'),
  audit('User', 'EmployeeIdImport', {
    describe: (req, old, body) => {
      const s = body?.data?.summary
      if (!s) return 'Employee ID import'
      const what = req.body?.apply ? `applied to ${body.data.applied} login(s)` : 'preview'
      return `Employee ID import (${what}): ${s.set} set, ${s.unchanged} unchanged, ${s.not_found} not found, ${s.taken} taken, ${s.conflict} conflict, ${s.invalid} invalid`
    },
    // A whole sheet is too big for the log: keep what was decided, not every row.
    newValue: (req, body) => ({ apply: req.body?.apply === true, rows: req.body?.rows?.length ?? 0, summary: body?.data?.summary ?? null, applied: body?.data?.applied ?? null }),
  }),
  validateBody(employeeIdImportSchema),
  userController.importEmployeeIds,
)
userRoutes.get(
  '/',
  // An area head's directory is their own technicians (the service scopes it).
  requireRole('ADMIN', 'MANAGER', 'ACQUISITION_LEAD', 'AREA_HEAD'),
  validateQuery(listUsersQuerySchema),
  userController.list,
)
userRoutes.patch(
  '/:id',
  requireRole('ADMIN', 'ACQUISITION_LEAD', 'MANAGER'),
  audit('User', 'Update', {
    load: (req) => userRepository.findById(req.params.id),
    describe: (req, old) => `User '${old?.email ?? req.params.id}' updated`,
  }),
  validateBody(updateUserSchema),
  userController.update,
)
userRoutes.patch(
  '/:id/access',
  requireRole('ADMIN'),
  audit('User', 'AccessChange', {
    load: (req) => userRepository.findById(req.params.id),
    describe: (req, old) => {
      const who = old?.email ?? req.params.id
      const said = (key, label) =>
        req.body?.[key] === undefined
          ? null
          : `${label} ${req.body[key] === true ? 'given to' : 'removed from'} '${who}'`
      return (
        [said('canManageFiber', 'Fiber access'), said('canEditBuildings', 'Building editing')]
          .filter(Boolean)
          .join('; ') || `Access changed for '${who}'`
      )
    },
  }),
  validateBody(userAccessSchema),
  userController.setAccess,
)
