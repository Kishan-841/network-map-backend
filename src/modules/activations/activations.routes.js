import { Router } from 'express'
import { z } from 'zod'
import { requireAuth } from '../../middleware/auth.js'
import { validateQuery } from '../../middleware/validate.js'
import { getStorageProvider } from '../../lib/storage/index.js'
import { buildingRepository } from '../buildings/building.repository.js'
import { createBuildingService } from '../buildings/building.service.js'
import { customerRepository } from '../customers/customer.repository.js'
import { createCustomerScope } from '../customers/customer-scope.js'
import { operatorRepository } from '../operators/operator.repository.js'
import { userRepository } from '../users/user.repository.js'
import { zoneRepository } from '../zones/zone.repository.js'
import { createActivationsService, MAX_RANGE_DAYS } from './activations.service.js'

// Customer reads ride the buildings read rule: the buildings service is assembled as complaints.controller.js does.
const buildingService = createBuildingService({ buildingRepository, storage: getStorageProvider(), userRepository, zoneRepository, operatorRepository })
const service = createActivationsService({ customerScope: createCustomerScope({ buildingService, customerRepository }) })

/** Customers by activation day, traced to their Synnefo enquiry (owner, 4 Dec 2026). Read-only. */
export const activationRoutes = Router()
activationRoutes.use(requireAuth)

const wrap = (fn) => async (req, res, next) => {
  try {
    res.json({ success: true, data: await fn(req) })
  } catch (err) {
    next(err)
  }
}
const int = (min, max) => z.preprocess((v) => (v === '' || v == null ? undefined : Number(v)), z.number().int().min(min).max(max).optional())
const daysBetween = (a, b) => Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86_400_000)
const text = (max) => z.string().trim().min(1).max(max).optional()

activationRoutes.get(
  '/',
  validateQuery(
    z
      .object({
        day: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
        month: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/).optional(),
        from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
        to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
        zone: text(120),
        leadSource: text(120),
        salesExecutive: text(120),
        // A team leader's / area head's user id, or 'unlinked' (17 Dec 2026).
        team: text(64),
        // A person's user id: only activations credited to them (18 Dec 2026).
        doneBy: text(64),
        source: z.enum(['enquiry', 'none']).optional(),
        q: text(80),
        page: int(1, 10_000),
        pageSize: int(1, 50),
      })
      .refine((v) => [v.day, v.month, v.from || v.to].filter(Boolean).length <= 1, { message: 'Pick a day, a month or a range' })
      .refine((v) => !v.from === !v.to, { message: 'A range needs both from and to' })
      .refine((v) => !v.from || (v.from <= v.to && daysBetween(v.from, v.to) < MAX_RANGE_DAYS), {
        message: `A range runs forwards and covers at most ${MAX_RANGE_DAYS} days`,
      }),
  ),
  wrap((req) => service.list(req.user, { ...req.validatedQuery, page: req.validatedQuery.page ?? 1, pageSize: req.validatedQuery.pageSize ?? 30 })),
)
activationRoutes.get('/count', wrap((req) => service.count(req.user)))
