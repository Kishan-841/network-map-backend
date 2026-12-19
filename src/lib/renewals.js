/**
 * Renewal calls (spec docs/superpowers/specs/2026-12-19-renewal-calls-design.md): pure helpers — the 150-day window,
 * Synnefo grid row → lead fields, and which grid rows become leads. No prisma, no HTTP.
 */
import { normaliseMobile } from './customers.js'
import { toImportFields } from './synnefo/map-rows.js'
import { istDay } from './visit-plan.js'

/** "Not renewed in the last five months" (owner, 19 Dec 2026). */
export const RENEWAL_WINDOW_DAYS = 150
const DAY_MS = 86_400_000
const istMidnight = (day) => new Date(`${day}T00:00:00+05:30`)

/** IST midnight of the IST day 150 days before `now`'s IST day. */
export function windowStart(now = new Date()) {
  return istMidnight(istDay(new Date(now.getTime() - RENEWAL_WINDOW_DAYS * DAY_MS)))
}

/** Expired (≤ now) and on or after the window start. */
export function inWindow(expiresAt, now = new Date()) {
  if (!(expiresAt instanceof Date) || Number.isNaN(expiresAt.getTime())) return false
  return expiresAt.getTime() >= windowStart(now).getTime() && expiresAt.getTime() <= now.getTime()
}

/** Whole IST calendar days from the expiry day to today (0 = expired today). */
export function daysSinceExpiry(expiresAt, now = new Date()) {
  if (!expiresAt) return null
  return Math.round((istMidnight(istDay(now)).getTime() - istMidnight(istDay(new Date(expiresAt))).getTime()) / DAY_MS)
}

const isActive = (status) => String(status ?? '').trim().toLowerCase() === 'active'

/** One customer-grid row → the RenewalLead fields Synnefo owns (never the call fields). */
export function toLeadFields(gridRow, index) {
  const f = toImportFields(gridRow, index)
  return {
    username: f.username,
    name: f.name || f.username,
    mobile: normaliseMobile(f.mobile) ?? '',
    address: f.address,
    zoneName: f.networkZone,
    buildingText: f.buildingName,
    planName: f.planName,
    planExpiresAt: f.planExpiresAt,
    synnefoStatus: f.status ?? '',
  }
}

/**
 * Non-Active grid rows → `seen` (every username read, any expiry) and `inWindow` (expiry in the last 150 days), one per
 * username (the later row wins), with counts.
 */
export function collectLapsed(gridRows, now = new Date()) {
  const breakdown = { read: gridRows.length, active: 0, noUsername: 0, duplicate: 0, inWindow: 0 }
  const seen = new Map()
  const lapsed = new Map()
  gridRows.forEach((gridRow, index) => {
    if (isActive(gridRow.Status)) {
      breakdown.active += 1
      return
    }
    const fields = toLeadFields(gridRow, index)
    if (!fields.username) {
      breakdown.noUsername += 1
      return
    }
    if (seen.has(fields.username)) breakdown.duplicate += 1
    seen.set(fields.username, fields)
    if (inWindow(fields.planExpiresAt, now)) lapsed.set(fields.username, fields)
    else lapsed.delete(fields.username)
  })
  breakdown.inWindow = lapsed.size
  return { seen, inWindow: lapsed, breakdown }
}

/** Most leads one sync may mark renewed: 200, or 5 % of stored leads if more — beyond that something is off. */
export const renewedCap = (storedCount) => Math.max(200, Math.ceil(0.05 * storedCount))
