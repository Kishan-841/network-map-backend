import { Router } from 'express'
import { z } from 'zod'
import { requireAuth, requireRole } from '../../middleware/auth.js'
import { validateBody, validateQuery } from '../../middleware/validate.js'
import { ApiError } from '../../lib/api-error.js'
import { audit } from '../system-logs/audit.js'
import { CALL_STATUSES, RENEWAL_ROLES, REPORT_MAX_DAYS, VIEWS, dayCount, istDayOf, renewalsService as service } from './renewals.service.js'
import { getRenewalSync } from './renewal-sync.runtime.js'

/**
 * Renewal calls (spec docs/superpowers/specs/2026-12-19-renewal-calls-design.md): deactivated customers whose plan
 * expired in the last 150 days, called by technicians / area heads, one caller per customer. Not on the READ_ONLY
 * allow-list, so that login gets 403 before reaching here.
 */
export const renewalRoutes = Router()
renewalRoutes.use(requireAuth, requireRole(...RENEWAL_ROLES))

const wrap = (fn) => async (req, res, next) => {
  try {
    res.json({ success: true, data: await fn(req) })
  } catch (err) {
    next(err)
  }
}
const int = (min, max) => z.preprocess((v) => (v === '' || v == null ? undefined : Number(v)), z.number().int().min(min).max(max).optional())
const date = z.preprocess(
  (v) => (v === '' || v == null ? undefined : typeof v === 'string' ? new Date(v) : v),
  z.date({ message: 'Invalid date' }).refine((d) => !Number.isNaN(d.getTime()), 'Invalid date').optional(),
)

renewalRoutes.get(
  '/',
  validateQuery(z.object({
    view: z.enum(VIEWS).optional(),
    q: z.string().trim().max(80).optional(),
    zoneId: z.string().trim().min(1).max(40).optional(),
    page: int(1, 10_000),
    pageSize: int(1, 100),
  })),
  wrap((req) => service.list(req.user, { ...req.validatedQuery, view: req.validatedQuery.view ?? 'todo', page: req.validatedQuery.page ?? 1, pageSize: req.validatedQuery.pageSize ?? 30 })),
)

// A calendar date 'YYYY-MM-DD' that really exists (no 30 Feb).
const ymd = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD').refine((s) => {
  const t = Date.parse(`${s}T00:00:00Z`)
  return !Number.isNaN(t) && new Date(t).toISOString().slice(0, 10) === s
}, 'Invalid date').optional()

/** The report's date rules: IST days, default today..today, from ≤ to, at most REPORT_MAX_DAYS. */
function reportRange({ from: f, to: t }) {
  const to = t ?? istDayOf(new Date())
  const from = f ?? to
  if (from > to) throw ApiError.badRequest('From must be on or before To')
  if (dayCount(from, to) > REPORT_MAX_DAYS) throw ApiError.badRequest(`Pick at most ${REPORT_MAX_DAYS} days`)
  return { from, to }
}

// Calls per person and IST day (spec 2026-12-21-deactivation-calls-report-design). Before '/:id'.
renewalRoutes.get(
  '/calls-report',
  validateQuery(z.object({ from: ymd, to: ymd, userId: z.string().trim().min(1).max(60).optional() })),
  wrap((req) => service.callsReport(req.user, { ...reportRange(req.validatedQuery), userId: req.validatedQuery.userId })),
)

// Which customers one person called (same spec, Addendum). Before '/:id'.
renewalRoutes.get(
  '/calls-report/calls',
  validateQuery(z.object({ from: ymd, to: ymd, userId: z.string().trim().min(1).max(60) })),
  wrap((req) => service.callList(req.user, { ...reportRange(req.validatedQuery), userId: req.validatedQuery.userId })),
)

// Before '/:id', so "sync" is not read as a lead id.
renewalRoutes.post(
  '/sync',
  requireRole('ADMIN'),
  audit('RenewalLead', 'Sync', { recordId: () => null }),
  wrap(() => {
    const sync = getRenewalSync()
    if (!sync.enabled) throw ApiError.serviceUnavailable('Synnefo is not set up on this server')
    return sync.start()
  }),
)

renewalRoutes.get('/:id', wrap((req) => service.get(req.user, req.params.id)))
renewalRoutes.post('/:id/claim', audit('RenewalLead', 'Claim'), wrap((req) => service.claim(req.user, req.params.id)))
renewalRoutes.patch(
  '/:id/status',
  validateBody(z.object({
    callStatus: z.enum(CALL_STATUSES),
    note: z.string().trim().max(500).nullish(),
    callbackAt: date.nullable(),
  })),
  audit('RenewalLead', 'Status'),
  wrap((req) => service.setStatus(req.user, req.params.id, { ...req.body, callbackAt: req.body.callbackAt ?? undefined })),
)
renewalRoutes.post('/:id/release', audit('RenewalLead', 'Release'), wrap((req) => service.release(req.user, req.params.id)))
