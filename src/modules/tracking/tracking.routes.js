import { Router } from 'express'
import { z } from 'zod'
import { requireAuth } from '../../middleware/auth.js'
import { validateBody, validateQuery } from '../../middleware/validate.js'
import { trackingService as service } from './tracking.service.js'

/** Technician tracking (spec docs/superpowers/specs/2026-11-30-technicians-07-tracking-design.md). */
export const trackingRoutes = Router()
trackingRoutes.use(requireAuth)

const wrap = (fn, status = 200) => async (req, res, next) => {
  try {
    res.status(status).json({ success: true, data: await fn(req) })
  } catch (err) {
    next(err)
  }
}
const point = z.object({ at: z.string().datetime(), latitude: z.number().min(-90).max(90), longitude: z.number().min(-180).max(180), accuracy: z.number().min(0).max(100000).nullish() })
const event = z.object({ at: z.string().datetime(), kind: z.enum(['GPS_OFF', 'GPS_ON']) })

trackingRoutes.post('/points', validateBody(z.object({ sentAt: z.string().datetime().optional(), points: z.array(point).max(200).default([]), events: z.array(event).max(50).default([]) })), wrap((req) => service.savePoints(req.user, req.body), 201))
trackingRoutes.get('/team', wrap((req) => service.team(req.user)))
trackingRoutes.get('/day', validateQuery(z.object({ userId: z.string().min(1), date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/) })), wrap((req) => service.day(req.user, req.validatedQuery)))
