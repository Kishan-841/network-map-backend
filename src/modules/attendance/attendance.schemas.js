import { z } from 'zod'

export const calendarQuerySchema = z.object({
  userId: z.string().min(1).optional(),
  month: z.string().regex(/^\d{4}-\d{2}$/, 'Use YYYY-MM'),
})

export const teamQuerySchema = z.object({ date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD').optional() })
