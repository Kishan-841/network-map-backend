/**
 * A Synnefo complaints-grid row → the fields we store on a Complaint. Pure, no prisma.
 *
 * Synnefo shows times as IST wall-clock ("2026-10-26 13:27:29"); we store UTC instants.
 * Rows we cannot trust (no complaint number, no username, unreadable date) are refused with a
 * fixed reason — never with the row's data, which holds names and phone numbers.
 */
import { normaliseMobile } from '../customers.js'

/** Open first, then done; UNKNOWN for a word Synnefo adds later. */
export const COMPLAINT_STATUSES = ['PENDING', 'WAITING_CUSTOMER', 'RESOLVED', 'CLOSED', 'UNKNOWN']
/** Statuses that still need someone to act. */
export const OPEN_STATUSES = ['PENDING', 'WAITING_CUSTOMER']

const STATUS_WORDS = {
  pending: 'PENDING',
  resolved: 'RESOLVED',
  closed: 'CLOSED',
  'waiting for customer response': 'WAITING_CUSTOMER',
}

export function complaintStatus(text) {
  return STATUS_WORDS[String(text ?? '').trim().toLowerCase()] ?? 'UNKNOWN'
}

const IST_OFFSET_MS = 330 * 60_000

/** "YYYY-MM-DD HH:MM:SS" in IST → Date (UTC); null for anything else. */
export function parseIstDateTime(value) {
  const m = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2})$/.exec(String(value ?? '').trim())
  if (!m) return null
  const [y, mo, d, h, mi, s] = m.slice(1).map(Number)
  if (mo < 1 || mo > 12 || d < 1 || d > 31 || h > 23 || mi > 59 || s > 59) return null
  const utc = Date.UTC(y, mo - 1, d, h, mi, s) - IST_OFFSET_MS
  const date = new Date(utc)
  // Reject dates that rolled over (e.g. 31 Feb).
  const back = new Date(utc + IST_OFFSET_MS)
  if (back.getUTCDate() !== d || back.getUTCMonth() !== mo - 1) return null
  return date
}

/** Trimmed text, or null when empty. */
const text = (v) => {
  const t = String(v ?? '').trim()
  return t ? t : null
}

/**
 * @param {Record<string, string>} row a parsed grid row (header → text)
 * @returns {{ ok: true, fields: object } | { ok: false, reason: string }}
 */
export function toComplaintFields(row) {
  const externalNo = text(row['Complaint No'])
  if (!externalNo || !/^COMP\d+$/.test(externalNo)) return { ok: false, reason: 'no complaint number' }
  const username = text(row.Username)
  if (!username) return { ok: false, reason: 'no username' }
  const raisedAt = parseIstDateTime(row['Complaint Date'])
  if (!raisedAt) return { ok: false, reason: 'bad complaint date' }
  const assigned = text(row['Assigned To'])
  const statusText = text(row['Complaint Status']) ?? ''

  return {
    ok: true,
    fields: {
      externalNo,
      externalId: text(row.internalId),
      username,
      customerName: text(row.Name),
      mobile: normaliseMobile(row['Mobile No']),
      flatNo: text(row['Flat No']),
      address: text(row.Address),
      buildingText: text(row['Building Name']),
      networkZone: text(row['Zone Name']),
      operatorName: text(row['Operator Name']),
      description: text(row['Complaint Desc']) ?? '',
      type: text(row['Complaint type']),
      channel: text(row['Complaint Source']),
      assignedTo: assigned && assigned.toLowerCase() !== 'not assigned' && assigned.toUpperCase() !== 'NULL' ? assigned : null,
      addedBy: text(row['Added By']),
      raisedAt,
      modifiedBy: text(row['Modified By']),
      modifiedAt: parseIstDateTime(row['Modified On']) ?? raisedAt,
      status: complaintStatus(statusText),
      statusText,
      openFor: text(row['Pending/Closing Time']),
    },
  }
}
