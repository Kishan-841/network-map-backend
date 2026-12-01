import { Router } from 'express'
import { validateBody } from '../../middleware/validate.js'
import { requireAuth } from '../../middleware/auth.js'
import { loginLimiter } from '../../middleware/rate-limit.js'
import { loginSchema } from './auth.schemas.js'
import { authController } from './auth.controller.js'

export const authRoutes = Router()

authRoutes.post('/login', loginLimiter, validateBody(loginSchema), authController.login)
authRoutes.post('/logout', requireAuth, authController.logout)
// The staff app renews its sign-in while it still works (audit, 1 Dec 2026).
authRoutes.post('/renew', requireAuth, (req, res, next) => {
  try {
    res.json({ success: true, data: authController.renew(req.user, req.get('Authorization').split(' ')[1]) })
  } catch (err) {
    next(err)
  }
})
authRoutes.get('/me', requireAuth, authController.me)
