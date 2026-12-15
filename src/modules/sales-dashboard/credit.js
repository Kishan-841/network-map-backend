import { addDays, istDay } from '../../lib/visit-plan.js'

/**
 * Who gets credit for an activation (spec docs/superpowers/specs/2026-12-09-sales-activation-dashboard-design.md §5):
 * the user whose Synnefo-name claim has the activation's key — `keyOf`: salesPersonKey for sales, the "Added by" name
 * for technicians (spec 2026-12-15-technician-activations) — and whose window [validFrom, validTo) holds its activatedAt. Blank or unclaimed → nobody (the admin's Unassigned list).
 */
export function creditFor(activations, claims, keyOf = (a) => a.salesPersonKey) {
  const byKey = new Map()
  for (const c of claims) {
    if (!byKey.has(c.nameKey)) byKey.set(c.nameKey, [])
    byKey.get(c.nameKey).push(c)
  }
  const byUser = new Map()
  const unassigned = []
  for (const a of activations) {
    const t = a.activatedAt.getTime()
    const holder = (byKey.get(keyOf(a)) ?? []).find(
      (c) => c.validFrom.getTime() <= t && (c.validTo == null || t < c.validTo.getTime()),
    )
    if (!holder) {
      unassigned.push(a)
      continue
    }
    if (!byUser.has(holder.userId)) byUser.set(holder.userId, [])
    byUser.get(holder.userId).push(a)
  }
  return { byUser, unassigned }
}

const lastDay = (month) => {
  const [y, m] = month.split('-').map(Number)
  return new Date(Date.UTC(y, m, 0)).getUTCDate()
}
const nextMonth = (month) => {
  const [y, m] = month.split('-').map(Number)
  return m === 12 ? `${y + 1}-01` : `${y}-${String(m + 1).padStart(2, '0')}`
}

/** The IST calendar month as a Prisma date range. */
export function monthBounds(month) {
  return { gte: new Date(`${month}-01T00:00:00+05:30`), lt: new Date(`${nextMonth(month)}-01T00:00:00+05:30`) }
}

/**
 * Activations per IST day of `month`, up to `today` for the current month (whole month for a past one, none for a
 * future one): "12 of 21 days" counts only days that have happened.
 */
export function dayCounts(activations, month, today) {
  const counts = new Map()
  for (const a of activations) {
    const d = istDay(a.activatedAt)
    counts.set(d, (counts.get(d) ?? 0) + 1)
  }
  const out = []
  const last = today.slice(0, 7) === month ? Number(today.slice(8, 10)) : today.slice(0, 7) > month ? lastDay(month) : 0
  for (let day = `${month}-01`, i = 1; i <= last; i++, day = addDays(day, 1)) out.push({ day, count: counts.get(day) ?? 0 })
  return out
}
