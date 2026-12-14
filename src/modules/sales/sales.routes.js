import { Router } from 'express'
import { requireAuth, requireRole } from '../../middleware/auth.js'
import { validateBody, validateQuery } from '../../middleware/validate.js'
import { audit } from '../system-logs/audit.js'
import {
  assignBuildingsSchema,
  historyQuerySchema,
  searchBuildingsQuerySchema,
  visitSearchQuerySchema,
  checkInSchema,
  visitActivitySchema,
  activityImageSchema,
  checkOutSchema,
  createInquirySchema,
  updateInquirySchema,
  activityQuerySchema,
  dashboardQuerySchema,
  createMeetingSchema,
  meetingsQuerySchema,
  teamLeaderZonesSchema,
} from './sales.schemas.js'
import { salesController } from './sales.controller.js'

export const salesRoutes = Router()

salesRoutes.use(requireAuth)

// Any sales user (or an admin) may read their scoped buildings and history.
const SALES_ANY = requireRole('ADMIN', 'SALES_MANAGER', 'TEAM_LEADER', 'SALES_EXECUTIVE')
// Only those who run people may assign — executives never do.
const ASSIGNER = requireRole('ADMIN', 'SALES_MANAGER', 'TEAM_LEADER')

salesRoutes.get('/buildings', SALES_ANY, salesController.myBuildings)

// Buildings for the map: manager/admin see the whole registry (each tagged
// whether it's assigned within their team); a leader/executive see only theirs.
salesRoutes.get('/map-buildings', SALES_ANY, salesController.mapBuildings)
// Daily activities: any approved building to visit (11 Dec 2026).
salesRoutes.get('/visit-search', SALES_ANY, validateQuery(visitSearchQuerySchema), salesController.visitSearch)

salesRoutes.get('/team', ASSIGNER, salesController.team)

// Team-leader zones: a manager gives their TLs zones to work (spec 2026-10-06).
salesRoutes.get('/team-leaders', requireRole('ADMIN', 'SALES_MANAGER'), salesController.teamLeaders)
salesRoutes.put(
  '/team-leaders/:id/zones',
  requireRole('ADMIN', 'SALES_MANAGER'),
  audit('User', 'TeamLeaderZones', {
    describe: (req, _old, body) =>
      body?.data
        ? `Zones for team leader '${body.data.email}' set (${body.data.assignedZones.length})`
        : 'Team leader zones set',
  }),
  validateBody(teamLeaderZonesSchema),
  salesController.setTeamLeaderZones,
)

// Registry search to assign from — a manager (or admin) only; a team leader
// distributes their own pool instead.
salesRoutes.get(
  '/search-buildings',
  requireRole('ADMIN', 'SALES_MANAGER'),
  validateQuery(searchBuildingsQuerySchema),
  salesController.searchBuildings,
)

// Manager / team-leader dashboard: team totals + per-person activity.
salesRoutes.get('/dashboard', ASSIGNER, validateQuery(dashboardQuerySchema), salesController.dashboard)

// Daily morning meetings. A TEAM_LEADER logs one (photo + forced location);
// a manager / admin (and the TL) read the scoped list.
salesRoutes.post(
  '/meetings',
  requireRole('TEAM_LEADER'),
  audit('TeamMeeting', 'RecordMeeting', { describe: () => "Logged the morning meeting" }),
  validateBody(createMeetingSchema),
  salesController.createMeeting,
)
salesRoutes.get('/meetings', ASSIGNER, validateQuery(meetingsQuerySchema), salesController.listMeetings)

salesRoutes.get('/assignments', SALES_ANY, validateQuery(historyQuerySchema), salesController.history)

salesRoutes.post(
  '/assignments',
  ASSIGNER,
  audit('BuildingAssignment', 'AssignBuildings', {
    describe: (req, _old, body) =>
      body?.data ? `${body.data.count} building(s) assigned` : 'Buildings assigned',
  }),
  validateBody(assignBuildingsSchema),
  salesController.assign,
)

// Field activity — any sales user (or admin) works a building in their scope;
// the service enforces the scope (404 otherwise).
salesRoutes.get('/visits', SALES_ANY, validateQuery(activityQuerySchema), salesController.listVisits)
salesRoutes.get('/visits/open', SALES_ANY, salesController.openVisit)
// After /visits/open so the literal path wins over :id.
salesRoutes.get('/visits/:id', SALES_ANY, salesController.getVisit)
salesRoutes.post(
  '/visits',
  SALES_ANY,
  audit('BuildingVisit', 'CheckIn', { describe: () => 'Checked in to a building' }),
  validateBody(checkInSchema),
  salesController.checkIn,
)
salesRoutes.post(
  '/visits/:id/activities',
  SALES_ANY,
  audit('VisitActivity', 'LogActivity', { describe: (req) => `${req.body?.type ?? 'Activity'} logged` }),
  validateBody(visitActivitySchema),
  salesController.addActivity,
)
salesRoutes.delete(
  '/visits/:id/activities/:type',
  SALES_ANY,
  audit('VisitActivity', 'UnlogActivity', { describe: (req) => `${req.params?.type ?? 'Activity'} removed` }),
  salesController.removeActivity,
)
// Proof photos of what was done for one activity — one URL per call. Adding or
// removing a photo only works while the visit is still open.
salesRoutes.post(
  '/visits/:id/activities/:type/images',
  SALES_ANY,
  audit('VisitActivity', 'AddActivityImage', { describe: (req) => `Photo added to ${req.params?.type ?? 'activity'}` }),
  validateBody(activityImageSchema),
  salesController.addActivityImage,
)
salesRoutes.delete(
  '/visits/:id/activities/:type/images',
  SALES_ANY,
  audit('VisitActivity', 'RemoveActivityImage', { describe: (req) => `Photo removed from ${req.params?.type ?? 'activity'}` }),
  validateBody(activityImageSchema),
  salesController.removeActivityImage,
)
salesRoutes.post(
  '/visits/:id/checkout',
  SALES_ANY,
  audit('BuildingVisit', 'CheckOut', { describe: () => 'Checked out of a building' }),
  validateBody(checkOutSchema),
  salesController.checkOut,
)

salesRoutes.get('/inquiries', SALES_ANY, validateQuery(activityQuerySchema), salesController.listInquiries)
salesRoutes.post(
  '/inquiries',
  SALES_ANY,
  audit('CustomerInquiry', 'CreateInquiry', {
    describe: (req) => `Inquiry for ${req.body?.customerName ?? 'a customer'}`,
  }),
  validateBody(createInquirySchema),
  salesController.createInquiry,
)
salesRoutes.patch(
  '/inquiries/:id',
  SALES_ANY,
  audit('CustomerInquiry', 'UpdateInquiry', {
    describe: (req) => `Lead status → ${req.body?.status ?? 'updated'}`,
  }),
  validateBody(updateInquirySchema),
  salesController.updateInquiry,
)
