import { z } from 'zod'

const latitude = z.number({ invalid_type_error: 'Location is required' }).min(-90).max(90)
const longitude = z.number({ invalid_type_error: 'Location is required' }).min(-180).max(180)
const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD')

/** Start / End day: a camera selfie (already uploaded) + where the phone is. */
export const proofSchema = z.object({
  photoUrl: z.string().trim().min(1, 'A selfie is required'),
  latitude,
  longitude,
})

export const calendarQuerySchema = z.object({
  userId: z.string().min(1).optional(),
  month: z.string().regex(/^\d{4}-\d{2}$/, 'Use YYYY-MM'),
})

export const teamQuerySchema = z.object({ date: day.optional() })

export const overrideSchema = z.object({
  userId: z.string().min(1),
  date: day,
  /** null clears an earlier mark. */
  status: z.enum(['PRESENT', 'ABSENT']).nullable(),
  reason: z.string().trim().min(1, 'A reason is required').max(500),
})

export const holidaySchema = z.object({ date: day, name: z.string().trim().min(1).max(100) })

export const settingsSchema = z.object({
  weeklyOff: z.array(z.number().int().min(0).max(6)).max(7),
})
