import { getStorageProvider } from '../../lib/storage/index.js'
import { createSynnefoComplaintSource } from '../../lib/complaints/synnefo-source.js'
import { buildingRepository } from '../buildings/building.repository.js'
import { createBuildingService } from '../buildings/building.service.js'
import { customerRepository } from '../customers/customer.repository.js'
import { operatorRepository } from '../operators/operator.repository.js'
import { userRepository } from '../users/user.repository.js'
import { zoneRepository } from '../zones/zone.repository.js'
import { complaintsRepository } from './complaints.repository.js'
import { createComplaintsService } from './complaints.service.js'

// Reads ride the buildings read rule, so the buildings service is assembled exactly as
// building.controller.js does (same repositories and storage provider).
const buildingService = createBuildingService({
  buildingRepository,
  storage: getStorageProvider(),
  userRepository,
  zoneRepository,
  operatorRepository,
})

// The source behind remarks; tests swap in a fake so no test can reach the real Synnefo.
const realSource = createSynnefoComplaintSource()
let source = realSource
/** Swap the complaints source in tests; null restores the real one. */
export function setComplaintSourceForTests(fake) {
  source = fake ?? realSource
}

export const complaintsService = createComplaintsService({
  complaintsRepository,
  customerRepository,
  buildingService,
  getSource: () => source,
})

const handle = (fn) => async (req, res, next) => {
  try {
    res.json({ success: true, data: await fn(req) })
  } catch (err) {
    next(err)
  }
}

export const complaintsController = {
  list: handle((req) => complaintsService.listComplaints(req.validatedQuery, req.user)),
  openCount: handle((req) => complaintsService.openCount(req.user)),
  get: handle((req) => complaintsService.getComplaint(req.params.id, req.user)),
  syncStatus: handle(() => complaintsService.syncStatus()),
  hourly: handle((req) => complaintsService.hourly(req.user)),
  nearbyBuildings: handle((req) => complaintsService.nearbyBuildings(req.params.id, req.validatedQuery, req.user)),
  createBuilding: async (req, res, next) => {
    try {
      res.status(201).json({ success: true, data: await complaintsService.createBuildingFromComplaint(req.params.id, req.body, req.user) })
    } catch (err) {
      next(err)
    }
  },
}
