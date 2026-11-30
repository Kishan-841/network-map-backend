import { Router } from 'express'
import { requireAuth } from '../../middleware/auth.js'
import { fieldTodayService as service } from './field-today.service.js'

/** The web Today page for admins and area heads (owner, 30 Nov 2026). */
export const fieldTodayRoutes = Router()
fieldTodayRoutes.use(requireAuth)

const wrap = (fn) => async (req, res, next) => {
  try {
    res.json({ success: true, data: await fn(req) })
  } catch (err) {
    next(err)
  }
}
fieldTodayRoutes.get('/', wrap((req) => service.summary(req.user)))
fieldTodayRoutes.get('/badge', wrap((req) => service.badge(req.user)))
