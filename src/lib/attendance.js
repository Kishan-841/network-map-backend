/**
 * Attendance rules — pure (spec docs/superpowers/specs/2026-11-27-technicians-02-attendance-design.md).
 * A day's state is COMPUTED when read, never stored (like visit-task status), so a holiday
 * or weekly off added afterwards changes old days correctly.
 * All times are India time (IST, UTC+05:30, no daylight saving).
 */

/** Who starts and ends a working day (owner, 27 Nov 2026). */
export const ATTENDANCE_ROLES = new Set(['TECHNICIAN', 'AREA_HEAD', 'SALES_EXECUTIVE', 'TEAM_LEADER'])

/** Minutes after midnight IST. */
export const DAY_START = 9 * 60 + 30 // 09:30
export const ON_TIME_BY = 10 * 60 // 10:00 — the half-hour buffer
export const DAY_END = 18 * 60 // 18:00
/** The app's Start-day gate opens at 09:00. */
export const GATE_FROM = 9 * 60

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

/** 'HOLIDAY' | 'OFF' | null — what the admin chose for this date. */
export function isOffDay(day, { weeklyOff = [], holidays = new Map() } = {}) {
  if (holidays.has(day)) return 'HOLIDAY'
  const weekday = new Date(`${day}T00:00:00Z`).getUTCDay()
  return weeklyOff.includes(weekday) ? 'OFF' : null
}

/**
 * The state of one person's day. `record` is the AttendanceDay row or null; `off` is
 * isOffDay's answer; `today` / `nowMinutes` are IST. First match wins (spec "Rules").
 * Returns { state, late, leftEarly }.
 */
export function dayState({ day, record, today, nowMinutes, off }) {
  const started = record?.startedAt ? istMinutes(record.startedAt) : null
  const ended = record?.endedAt ? istMinutes(record.endedAt) : null
  const late = started != null && started > ON_TIME_BY
  const leftEarly = ended != null && ended < DAY_END
  const out = (state) => ({ state, late, leftEarly })

  if (record?.overrideStatus === 'PRESENT') return out('MARKED_PRESENT')
  if (record?.overrideStatus === 'ABSENT') return out('MARKED_ABSENT')
  if (day > today) return out('NONE')
  if (started == null) {
    if (off) return out(off)
    if (day < today || nowMinutes >= DAY_END) return out('ABSENT')
    return out('NOT_STARTED')
  }
  if (ended == null) return out(day < today ? 'NOT_ENDED' : 'WORKING')
  return out(late ? 'LATE' : leftEarly ? 'LEFT_EARLY' : 'PRESENT')
}

/** Must this person start their day before using the app right now? */
export function needsStart({ role, record, off, nowMinutes }) {
  if (!ATTENDANCE_ROLES.has(role) || off) return false
  if (record?.startedAt || record?.overrideStatus) return false
  return nowMinutes >= GATE_FROM && nowMinutes < DAY_END
}
