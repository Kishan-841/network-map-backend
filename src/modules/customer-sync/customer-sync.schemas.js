import { z } from 'zod'

export const startRunsSchema = z.object({
  zoneNames: z.array(z.string().trim().min(1).max(120)).min(1).max(20),
  dryRun: z.boolean().optional(),
})

export const listRunsQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(50).default(20),
})
