/**
 * Whose attendance we show, and India-time helpers. Attendance itself comes from the HRMS since 29 Dec 2026
 * (lib/hrms, spec docs/superpowers/specs/2026-12-29-hrms-attendance-design.md).
 * All times are India time (IST, UTC+05:30, no daylight saving).
 */
export const ATTENDANCE_ROLES = new Set(['TECHNICIAN', 'AREA_HEAD', 'SALES_EXECUTIVE', 'TEAM_LEADER'])

/** Minutes after midnight IST: until then someone without a punch is "not punched in yet", not absent. */
export const DAY_END = 18 * 60 // 18:00

const IST_MS = (5 * 60 + 30) * 60_000

/** The IST calendar date of an instant, 'YYYY-MM-DD'. */
export function istDay(date) {
  return new Date(date.getTime() + IST_MS).toISOString().slice(0, 10)
}

/** Minutes after IST midnight of an instant. */
export function istMinutes(date) {
  const d = new Date(date.getTime() + IST_MS)
  return d.getUTCHours() * 60 + d.getUTCMinutes()
}
