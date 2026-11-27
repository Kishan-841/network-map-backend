import { Router } from 'express'
import { requireAuth, requireRole, requireFiberWrite, requireFiberWriteOrCreator } from '../../middleware/auth.js'
import { validateBody } from '../../middleware/validate.js'
import { audit } from '../system-logs/audit.js'
import { closureRepository } from './closure.repository.js'
import { createBuildingSplitterSchema, updateSplitterSchema, setOutputSchema } from './closure.schemas.js'
import { splitterController } from './closure.controller.js'

export const splitterRoutes = Router()

splitterRoutes.use(requireAuth)
// Same readers as closures; writing still needs the fiber tick.
// Fibre plant is for the coverage team; a TEAM_LEADER sees only POPs (12 Oct).
const READ = requireRole('ADMIN', 'MANAGER', 'SURVEYOR', 'SUPERVISOR', 'AREA_HEAD', 'TECHNICIAN')
const WRITE = requireFiberWrite

splitterRoutes.get('/', READ, splitterController.list)
splitterRoutes.get('/:id', READ, splitterController.get)
// A splitter fitted inside a building, at the pin the user dropped (24 Nov 2026).
splitterRoutes.post(
  '/',
  WRITE,
  audit('Splitter', 'Create', {
    describe: (req, old, body) => `Splitter '${body?.data?.code ?? 'unknown'}' added in a building`,
  }),
  validateBody(createBuildingSplitterSchema),
  splitterController.create,
)

splitterRoutes.patch(
  '/:id',
  // The tick, or the person who created this splitter (6 Nov 2026).
  requireFiberWriteOrCreator(closureRepository.splitterCreatorId),
  audit('Splitter', 'Update', {
    load: (req) => closureRepository.findSplitterById(req.params.id),
    describe: (req, old) => `Splitter '${old?.id ?? req.params.id}' updated`,
  }),
  validateBody(updateSplitterSchema),
  splitterController.update,
)
splitterRoutes.delete(
  '/:id',
  WRITE,
  audit('Splitter', 'Delete', {
    load: (req) => closureRepository.findSplitterById(req.params.id),
    describe: (req, old) => `Splitter '${old?.id ?? req.params.id}' deleted`,
  }),
  splitterController.remove,
)
splitterRoutes.patch(
  '/:id/outputs/:portNo',
  WRITE,
  audit('Splitter', 'OutputUpdate', {
    recordId: (req) => req.params.id,
    describe: (req) => `Splitter '${req.params.id}' output ${req.params.portNo} updated`,
  }),
  validateBody(setOutputSchema),
  splitterController.setOutput,
)
