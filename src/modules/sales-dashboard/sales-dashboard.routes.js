import { Router } from 'express'
import { z } from 'zod'
import { requireAuth } from '../../middleware/auth.js'
import { validateBody, validateQuery } from '../../middleware/validate.js'
import { ApiError } from '../../lib/api-error.js'
import { audit } from '../system-logs/audit.js'
import { getActivationSync } from './activation-sync.runtime.js'
import { SALES_SIDE, TECH_SIDE, salesDashboardService as service, technicianDashboardService } from './sales-dashboard.service.js'

/**
 * Sales activation dashboard (spec docs/superpowers/specs/2026-12-09-sales-activation-dashboard-design.md §6.4).
 * Who may see what is decided in the service (404 out of scope, 403 other roles); writes are ADMIN only.
 */

const wrap = (fn) => async (req, res, next) => {
  try {
    res.json({ success: true, data: await fn(req) })
  } catch (err) {
    next(err)
  }
}
const month = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/, 'Month must look like 2026-12').optional()
const id = z.string().trim().min(1).max(64)
const adminOnly = (req, _res, next) => next(req.user?.role === 'ADMIN' ? undefined : ApiError.forbidden('Only an admin can do that'))

/**
 * The routes both sides share (spec 2026-12-15-technician-activations-design): the month, the summary, the team,
 * targets and Synnefo names, on the side's own service. Sales adds Unassigned and the backfill below.
 */
function dashboardRoutes(service, side, label) {
  const r = Router()
  r.use(requireAuth)
  const targetSetters = (req, _res, next) => next(side.targetSetters.includes(req.user?.role) ? undefined : ApiError.forbidden(side.targetSetterError))

  r.get('/', validateQuery(z.object({ month, userId: id.optional() })), wrap((req) => service.dashboard(req.user, req.validatedQuery)))
  r.get('/summary', validateQuery(z.object({ month, userId: id.optional() })), wrap((req) => service.summary(req.user, req.validatedQuery)))
  r.get('/team', validateQuery(z.object({ month, teamLeaderId: id.optional() })), wrap((req) => service.team(req.user, req.validatedQuery)))
  r.get('/synnefo-names', validateQuery(z.object({ userId: id })), wrap((req) => service.synnefoNames(req.user, req.validatedQuery)))

  r.put(
    '/targets',
    // Role gate and validation BEFORE the audit, so the System log only ever sees allowed roles and checked values.
    targetSetters,
    validateBody(
      z.object({
        userId: id,
        month: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/),
        activations: z.number().int().min(0).max(1000),
        // ₹ before GST, paise at most; null clears it (spec 2026-12-14-sales-dashboard-tab).
        revenue: z
          .number()
          .min(0)
          .max(10_000_000)
          .refine((n) => Math.abs(Math.round(n * 100) - n * 100) < 1e-6, 'At most 2 decimals')
          .nullable()
          .optional(),
      }),
    ),
    audit(label.targetEntity, 'Set', {
      describe: (req) =>
        `Target ${req.body?.activations}${req.body?.revenue != null ? ` / ₹${req.body.revenue}` : ''} for ${req.body?.month} set for user ${req.body?.userId}`,
    }),
    wrap((req) => service.setTarget(req.user, req.body)),
  )

  r.patch(
    '/users/:id/synnefo-name',
    adminOnly,
    audit('User', 'SynnefoName', {
      describe: (req) => `Synnefo name for user ${req.params.id} ${req.body?.synnefoName ? `set to '${req.body.synnefoName}'${req.body?.handOver ? ' (handed over)' : ''}` : 'cleared'}${req.body?.mistake ? ' — previous name removed as a mistake' : ''}`,
    }),
    validateBody(z.object({ synnefoName: z.string().trim().min(1).max(80).nullable(), handOver: z.boolean().optional(), mistake: z.boolean().optional() })),
    wrap((req) => service.setSynnefoName(req.user, { userId: req.params.id, ...req.body })),
  )
  return r
}

export const salesDashboardRoutes = dashboardRoutes(service, SALES_SIDE, { targetEntity: 'SalesTarget' })
salesDashboardRoutes.get('/unassigned', validateQuery(z.object({ month })), wrap((req) => service.unassigned(req.user, req.validatedQuery)))

/** Technicians and area heads, credited by Synnefo's "Added by" (spec 2026-12-15-technician-activations-design). */
export const technicianDashboardRoutes = dashboardRoutes(technicianDashboardService, TECH_SIDE, { targetEntity: 'TechnicianTarget' })

/** One-time history load (3 months before this one), in the background; the sync runs one pass at a time. */
salesDashboardRoutes.post(
  '/backfill',
  adminOnly,
  audit('SalesActivations', 'Backfill', { describe: () => 'Loaded 3 months of Synnefo activations' }),
  wrap(async () => {
    const sync = getActivationSync()
    if (sync.isRunning()) throw ApiError.conflict('A Synnefo read is running — try again in a minute')
    sync.runBackfill({ months: 3 }).catch(() => {})
    return { started: true }
  }),
)
