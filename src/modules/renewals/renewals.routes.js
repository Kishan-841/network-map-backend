import { Router } from 'express'
import { z } from 'zod'
import { requireAuth, requireRole } from '../../middleware/auth.js'
import { validateBody, validateQuery } from '../../middleware/validate.js'
import { ApiError } from '../../lib/api-error.js'
import { audit } from '../system-logs/audit.js'
import { CALL_STATUSES, RENEWAL_ROLES, VIEWS, renewalsService as service } from './renewals.service.js'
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
