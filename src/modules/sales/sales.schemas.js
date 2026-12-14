import { ACTIVITY_TYPES } from '../../lib/visit-activities.js'
import { z } from 'zod'

// Assign / distribute a batch of buildings to one sales user. Ids only — the
// server decides everything else (who may assign, whose pool, history).
export const assignBuildingsSchema = z.object({
  buildingIds: z.array(z.string().min(1)).min(1, 'Select at least one building').max(500),
  assignedToId: z.string().min(1, 'Choose who to assign to'),
})

export const historyQuerySchema = z.object({
  buildingId: z.string().min(1),
})

export const searchBuildingsQuerySchema = z.object({
  q: z.string().trim().min(2, 'Type at least two characters').max(120),
})

const latitude = z.number({ invalid_type_error: 'Location is required' }).min(-90).max(90)
const longitude = z.number({ invalid_type_error: 'Location is required' }).min(-180).max(180)

// A team leader's daily morning meeting: a photo + the location (forced).
export const createMeetingSchema = z.object({
  photoUrl: z.string().trim().min(1, 'A photo is required'),
  latitude,
  longitude,
  note: z.string().trim().max(500).optional(),
})

// Meetings list: an optional date range (from/to, ISO) + pagination.
export const meetingsQuerySchema = z.object({
  from: z.string().optional(),
  to: z.string().optional(),
  page: z.coerce.number().int().positive().optional(),
  pageSize: z.coerce.number().int().positive().max(100).optional(),
})

// Check IN: location is forced (both coords required) and a selfie is required.
export const checkInSchema = z.object({
  buildingId: z.string().min(1),
  checkInLat: latitude,
  checkInLng: longitude,
  selfieUrl: z.string().trim().min(1, 'A selfie is required'),
  note: z.string().trim().max(500).optional(),
  // A team leader records who they went with (their own executives) or solo.
  companionIds: z.array(z.string().min(1)).max(50).optional(),
  wentSolo: z.boolean().optional(),
})

export const visitActivitySchema = z.object({
  type: z.enum(ACTIVITY_TYPES),
})

// The most proof photos one activity can keep (mirrored in the open-visit card).
export const MAX_ACTIVITY_IMAGES = 10

// Add / remove ONE proof photo on an activity: the upload-API URL. The service
// checks it is ours and turns it into the permanent form before storing.
export const activityImageSchema = z.object({
  url: z.string().trim().min(1, 'An image is required'),
})

// Check OUT also forces the location.
export const checkOutSchema = z.object({
  checkOutLat: latitude,
  checkOutLng: longitude,
})

export const INQUIRY_STATUSES = ['NOT_CONTACTED', 'FOLLOW_UP', 'COMPLETED', 'NOT_INTERESTED']
const inquiryStatus = z.enum(INQUIRY_STATUSES)

// A FOLLOW_UP lead must carry a follow-up time; any other status must not — the
// service also clears it, but rejecting a mismatch keeps the API honest.
const followUpRule = (data, ctx) => {
  if (data.status === 'FOLLOW_UP' && data.followUpAt == null) {
    ctx.addIssue({ code: 'custom', path: ['followUpAt'], message: 'Pick a follow-up date and time' })
  }
}

// Kept deliberately simple — the calling team collects the detail later.
export const createInquirySchema = z
  .object({
    buildingId: z.string().min(1),
    customerName: z.string().trim().min(1, 'Customer name is required').max(120),
    phone: z.string().trim().min(6, 'Enter a valid phone number').max(20),
    // Optional: '' from the form becomes undefined, otherwise a real email.
    email: z.preprocess((v) => (v === '' || v == null ? undefined : v), z.string().trim().email().optional()),
    // Links the inquiry to the actor's open visit, when raised during one.
    visitId: z.string().min(1).optional(),
    status: inquiryStatus.default('NOT_CONTACTED'),
    followUpAt: z.coerce.date().optional(),
  })
  .superRefine(followUpRule)

// Update a lead's progress after calling the customer.
export const updateInquirySchema = z
  .object({
    status: inquiryStatus,
    followUpAt: z.coerce.date().optional(),
  })
  .superRefine(followUpRule)

// Filters shared by the activity lists and the dashboard: a date range, and a
// narrowing to one team member or building. Dates arrive as ISO strings.
export const activityQuerySchema = z.object({
  buildingId: z.string().min(1).optional(),
  userId: z.string().min(1).optional(),
  from: z.coerce.date().optional(),
  to: z.coerce.date().optional(),
  // Inquiry list only: narrow to one lead status. Ignored by the visit list.
  status: inquiryStatus.optional(),
})

export const dashboardQuerySchema = activityQuerySchema

// Replace a team leader's zones. Empty is allowed (takes every zone away).
export const teamLeaderZonesSchema = z.object({
  zoneIds: z.array(z.string().min(1)).max(200),
})

// Daily activities: building search to visit (11 Dec 2026).
export const visitSearchQuerySchema = z.object({ q: z.string().trim().min(2).max(80) })
