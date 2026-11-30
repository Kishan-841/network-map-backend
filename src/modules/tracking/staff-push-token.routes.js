import { Router } from 'express'
import { z } from 'zod'
import { requireAuth } from '../../middleware/auth.js'
import { validateBody } from '../../middleware/validate.js'
import { prisma } from '../../lib/prisma.js'

/** A staff member's phones for push notifications (staff app, 30 Nov 2026). */
export const staffPushTokenRoutes = Router()
staffPushTokenRoutes.use(requireAuth)

const token = z.string().trim().regex(/^ExponentPushToken\[.+\]$/, 'Not a push token')
const ok = (res) => res.json({ success: true, data: { ok: true } })

staffPushTokenRoutes.post('/', validateBody(z.object({ token, platform: z.enum(['android', 'ios']) })), async (req, res, next) => {
  try {
    // A phone that changes hands (sign-out, sign-in as someone else) moves to the new person.
    await prisma.staffPushToken.upsert({
      where: { token: req.body.token },
      create: { userId: req.user.id, token: req.body.token, platform: req.body.platform },
      update: { userId: req.user.id, platform: req.body.platform, lastSeenAt: new Date() },
    })
    ok(res)
  } catch (err) {
    next(err)
  }
})

staffPushTokenRoutes.delete('/', validateBody(z.object({ token })), async (req, res, next) => {
  try {
    await prisma.staffPushToken.deleteMany({ where: { token: req.body.token, userId: req.user.id } })
    ok(res)
  } catch (err) {
    next(err)
  }
})
