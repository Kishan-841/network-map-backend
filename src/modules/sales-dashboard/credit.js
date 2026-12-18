import { addDays, istDay } from '../../lib/visit-plan.js'
import { nameKey } from '../../lib/synnefo-name.js'

/**
 * The name that credits an activation to a sales user: Synnefo's "Sales person", or — when that is blank — its "Added by"
 * (owner, 18 Dec 2026: team leaders who enter their own sales type themselves there and leave Sales person blank).
 */
export const salesKeyOf = (a) => a.salesPersonKey ?? nameKey(a.addedBy)

/**
 * Sales credit (owner, 18 Dec 2026), in this order:
 *  1. "User Added By" is a TEAM_LEADER's Name in Synnefo → the team leader's, whoever the Sales person is (team leaders
 *     enter their own activations and type themselves there);
 *  2. else "Sales person";
 *  3. else (Sales person blank) the "User Added By" name.
 * A row whose Added-by name a technician holds never goes by Added by: most rows with no Sales person are technicians'
 * own, and a technician may share a sales person's name (review I1), so nothing counts on both sides.
 * `salesClaims` carry `user.role`.
 */
export function salesCredit(activations, salesClaims, techClaims) {
  const addedKey = (a) => nameKey(a.addedBy)
  const techHeld = new Set([...creditFor(activations, techClaims, addedKey).byUser.values()].flat())
  const added = (a) => (techHeld.has(a) ? null : addedKey(a))
  const leaders = salesClaims.filter((c) => c.user?.role === 'TEAM_LEADER')
  const leaderHeld = new Set([...creditFor(activations, leaders, added).byUser.values()].flat())
  return creditFor(activations, salesClaims, (a) => (leaderHeld.has(a) ? added(a) : (a.salesPersonKey ?? added(a))))
}

/**
 * Who gets credit for an activation (spec docs/superpowers/specs/2026-12-09-sales-activation-dashboard-design.md §5):
 * the user whose Synnefo-name claim has the activation's key — `keyOf`: salesPersonKey for sales, the "Added by" name
 * for technicians (spec 2026-12-15-technician-activations) — and whose window [validFrom, validTo) holds its activatedAt. Blank or unclaimed → nobody (the admin's Unassigned list).
 */
export function creditFor(activations, claims, keyOf = salesKeyOf) {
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
