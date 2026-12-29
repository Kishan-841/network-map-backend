/**
 * What an HRMS day means (spec 2026-12-29-hrms-attendance-design). Pure. The HRMS decides late, early, absent, leave
 * and off; this only names it. `items` are the HRMS's own words, e.g. ['In:10:04 AM', 'Out:06:54 PM', 'InOut:P'].
 */
import { DAY_END } from '../attendance.js'

const STATUS = { ACCEPT: 'approved', SUBMIT: 'requested', CANCEL: 'cancelled' }
/** Leave the HRMS has already settled shows as a status code, sometimes with no leave entry beside it. */
const LEAVE_CODES = ['PL', 'CL', 'COL']

/** 'HH:MM AM' on an IST day → the instant. */
function instant(day, text) {
  const m = /^(\d{1,2}):(\d{2}) ?([AP])M$/i.exec(text ?? '')
  if (!m) return null
  const h = (Number(m[1]) % 12) + (m[3].toUpperCase() === 'P' ? 12 : 0)
  return new Date(`${day}T${String(h).padStart(2, '0')}:${m[2]}:00+05:30`)
}

/**
 * Punch times. Out earlier than In is the next morning (night work); Out equal to In is one punch seen twice, so
 * nobody has punched out; an Out still in the future is not one.
 */
export function punchTimes(day, items, now = new Date()) {
  const value = (key) => items.find((i) => i.startsWith(`${key}:`))?.slice(key.length + 1).trim()
  const inAt = instant(day, value('In'))
  let outAt = instant(day, value('Out'))
  if (inAt && outAt) {
    if (outAt < inAt) outAt = new Date(outAt.getTime() + 86400_000)
    if (outAt.getTime() === inAt.getTime() || outAt > now) outAt = null
  }
  return { inAt, outAt }
}

/** The day's words, sorted: status codes, leave, weekly-off and correction requests, marks. */
export function readItems(items) {
  const out = { codes: new Set(), leaves: [], offs: [], corrections: [], late: false, leftEarly: false, holidayName: null, shift: null }
  for (const item of items) {
    const [, key, rest] = /^\+? ?([\w ]+?):(.*)$/.exec(item) ?? []
    if (!key) continue
    const text = rest.trim()
    if (key === 'InOut') out.codes.add(text)
    else if (key === 'l_t_m_k') out.late = true
    else if (key === 'e_d_m_k') out.leftEarly = true
    else if (key === 'Holiday') out.holidayName = text
    else if (key === 'Shift') out.shift = text
    else if (key === 'Leave' || key === 'AR') {
      // One item may hold several, joined with " + ".
      for (const part of `${key}:${text}`.split(' + ')) {
        const m = /^(Leave|AR):(.*?) ?\[(\w+)(?:\([^)]*\))?\]$/.exec(part.trim())
        if (!m) continue
        const request = { type: m[2].trim(), status: STATUS[m[3].toUpperCase()] ?? m[3].toLowerCase() }
        if (m[1] === 'Leave') out.leaves.push(request)
        else if (/^WEO\b/.test(request.type)) out.offs.push(request)
        else out.corrections.push(request)
      }
    }
  }
  return out
}

/** One line each for what was asked in the HRMS: "Leave (PL) approved". */
const notesOf = (r) => [
  ...r.leaves.map((l) => `Leave (${l.type}) ${l.status}`),
  ...r.offs.map((o) => `Weekly off ${o.status}`),
  ...r.corrections.map((c) => `Correction ${c.status}`),
]

function stateOf({ day, today, nowMinutes, inAt, outAt, r }) {
  const has = (list, status) => list.some((x) => x.status === status)
  const offDay = r.codes.has('WEO') || r.codes.has('PHY')
  if (inAt) {
    // Until the day is over the HRMS says half day / absent for someone at work (29 Dec 2026).
    if (day === today && !outAt) return 'WORKING'
    if (day < today && r.codes.has('A') && !offDay && !r.codes.has('P')) return 'ABSENT'
    if (!outAt) return 'NOT_ENDED'
    if (day < today && r.codes.has('ABSHD')) return 'HALF_DAY'
    return r.late ? 'LATE' : r.leftEarly ? 'LEFT_EARLY' : 'PRESENT'
  }
  if (has(r.leaves, 'approved') || LEAVE_CODES.some((c) => r.codes.has(c))) return 'LEAVE'
  if (has(r.offs, 'approved') || r.codes.has('WEO')) return 'OFF'
  if (r.codes.has('PHY')) return 'HOLIDAY'
  if (has(r.leaves, 'requested')) return 'LEAVE_REQUESTED'
  if (has(r.offs, 'requested')) return 'OFF_REQUESTED'
  if (day > today) return r.holidayName ? 'HOLIDAY' : 'NONE'
  if (r.codes.has('P')) return 'PRESENT'
  if (day === today && (nowMinutes < DAY_END || !r.codes.size)) return 'NOT_STARTED'
  if (r.codes.has('ABSHD')) return 'HALF_DAY'
  if (r.codes.has('A')) return 'ABSENT'
  if (r.holidayName) return 'HOLIDAY'
  return r.codes.size ? 'OTHER' : 'NONE'
}

/** `row` is an HrmsDay (or null: nothing copied for that day). */
export function hrmsDay({ day, row, today, nowMinutes }) {
  if (!row) return { state: day === today ? 'NOT_STARTED' : 'NONE', late: false, leftEarly: false, holidayName: null, shift: null, notes: [], inAt: null, outAt: null }
  const r = readItems(row.items)
  const { inAt, outAt } = row
  return { state: stateOf({ day, today, nowMinutes, inAt, outAt, r }), late: r.late, leftEarly: r.leftEarly, holidayName: r.holidayName, shift: r.shift, notes: notesOf(r), inAt, outAt }
}
