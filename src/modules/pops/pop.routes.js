import { Router } from 'express'
import { requireAuth, requireRole, requireFiberWrite } from '../../middleware/auth.js'
import { validateBody } from '../../middleware/validate.js'
import { audit } from '../system-logs/audit.js'
import { popRepository } from './pop.repository.js'
import {
  createPopSchema,
  updatePopSchema,
  createOltSchema,
  updateOltSchema,
  createPopDeviceSchema,
  updatePopDeviceSchema,
} from './pop.schemas.js'
import { popController } from './pop.controller.js'

export const popRoutes = Router()

popRoutes.use(requireAuth)
// TEAM_LEADER reads (never writes) the network in the zones their manager gave
// them; the zone scope in lib/visibility.js does the filtering.
const READ = requireRole('ADMIN', 'MANAGER', 'SURVEYOR', 'SUPERVISOR', 'TEAM_LEADER', 'AREA_HEAD', 'TECHNICIAN')
// POPs are part of building the fiber network, so they follow the same
// per-user grant as fibers and closures rather than a role of their own.
const WRITE = requireFiberWrite

popRoutes.get('/', READ, popController.list)
popRoutes.get('/:id', READ, popController.get)
popRoutes.post(
  '/',
  WRITE,
  audit('Pop', 'Create', {
    describe: (req) => `POP '${req.body?.name ?? 'unknown'}' created`,
  }),
  validateBody(createPopSchema),
  popController.create,
)
popRoutes.patch(
  '/:id',
  WRITE,
  audit('Pop', 'Update', {
    load: (req) => popRepository.findById(req.params.id),
    describe: (req, old) => `POP '${old?.name ?? req.params.id}' updated`,
  }),
  validateBody(updatePopSchema),
  popController.update,
)
popRoutes.delete(
  '/:id',
  WRITE,
  audit('Pop', 'Delete', {
    load: (req) => popRepository.findById(req.params.id),
    describe: (req, old) => `POP '${old?.name ?? req.params.id}' deleted`,
  }),
  popController.remove,
)
popRoutes.post(
  '/:id/olts',
  WRITE,
  audit('Pop', 'OltCreate', {
    recordId: (req) => req.params.id,
    describe: (req) => `OLT '${req.body?.name}' added`,
  }),
  validateBody(createOltSchema),
  popController.createOlt,
)
popRoutes.patch(
  '/:id/olts/:oltId',
  WRITE,
  audit('Pop', 'OltUpdate', { recordId: (req) => req.params.id }),
  validateBody(updateOltSchema),
  popController.updateOlt,
)
popRoutes.delete(
  '/:id/olts/:oltId',
  WRITE,
  audit('Pop', 'OltDelete', { recordId: (req) => req.params.id }),
  popController.deleteOlt,
)

// Switches, Mikrotiks and FMS units — one route family, the kind is in the body.
popRoutes.post(
  '/:id/devices',
  WRITE,
  audit('Pop', 'DeviceCreate', {
    recordId: (req) => req.params.id,
    describe: (req) => `${req.body?.kind ?? 'Device'} '${req.body?.label ?? req.body?.ipAddress ?? ''}' added`,
  }),
  validateBody(createPopDeviceSchema),
  popController.addDevice,
)
popRoutes.patch(
  '/:id/devices/:deviceId',
  WRITE,
  audit('Pop', 'DeviceUpdate', { recordId: (req) => req.params.id }),
  validateBody(updatePopDeviceSchema),
  popController.updateDevice,
)
popRoutes.delete(
  '/:id/devices/:deviceId',
  WRITE,
  audit('Pop', 'DeviceDelete', { recordId: (req) => req.params.id }),
  popController.deleteDevice,
)
