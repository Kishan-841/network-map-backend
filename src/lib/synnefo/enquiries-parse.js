/**
 * Pure HTML reader for Synnefo's "Enquiry Management" grid (`#crminquiry-grid`, recon 2 Dec 2026).
 * No HTTP, no prisma. Read-only: no link of a row is returned (the Operations cell has action
 * links), and Campaign / IVR / Customer Reference / Added By are never copied. Username IS copied since
 * 4 Dec 2026: it is how an activated customer is traced back to its enquiry (owner).
 *
 * Two columns are both called "Comment": the FIRST holds the last update ("Feasibility: Yes
 * comment: : 02-12-2026 11:38:56"), so cells are read by position, not by header name.
 */
import { SynnefoLayoutError } from './errors.js'
import { cleanText } from './parse.js'

export const ENQUIRY_REQUIRED_HEADERS = ['Inquiry No.', 'Customer Name', 'Mobile No', 'Zone', 'Comment', 'Current status', 'Sub Category', 'Created On']

const IST_OFFSET_MS = (5 * 60 + 30) * 60_000

/** "02-12-2026 11:38:56" or "02-12-2026" (India time) → Date; anything else → null. */
export function istDateTime(text) {
  const m = /(\d{2})-(\d{2})-(\d{4})(?:\s+(\d{2}):(\d{2})(?::(\d{2}))?)?/.exec(text ?? '')
  if (!m) return null
  const [, d, mo, y, h = '00', mi = '00', s = '00'] = m
  const t = Date.UTC(+y, +mo - 1, +d, +h, +mi, +s) - IST_OFFSET_MS
  return Number.isNaN(t) ? null : new Date(t)
}

const value = (v) => {
  const t = (v ?? '').trim()
  return t === '' || t === '--' ? null : t
}

/** The grid as `{ total, rows }`; null when the page has no enquiry grid. */
export function parseEnquiryGrid(html) {
  const start = html.search(/id\s*=\s*["']crminquiry-grid["']/i)
  if (start < 0) return null
  const grid = html.slice(start)

  // Only the first header row: the second holds the filter inputs.
  const thead = /<thead\b[\s\S]*?<\/thead>/i.exec(grid)?.[0] ?? ''
  const headRow = /<tr\b[^>]*>([\s\S]*?)<\/tr>/i.exec(thead)?.[1] ?? ''
  const headers = [...headRow.matchAll(/<th\b[^>]*>([\s\S]*?)<\/th>/gi)].map((m) => cleanText(m[1]))
  if (ENQUIRY_REQUIRED_HEADERS.some((h) => !headers.includes(h))) throw new SynnefoLayoutError()
  const col = (h) => headers.indexOf(h) // first column of that name

  const summary = /class\s*=\s*["']summary["'][^>]*>([\s\S]*?)<\/div>/i.exec(grid)?.[1] ?? ''
  const total = Number(/of\s+([\d,]+)\s+result/i.exec(cleanText(summary))?.[1]?.replace(/,/g, '') ?? 0)

  const tbody = /<tbody\b[\s\S]*?<\/tbody>/i.exec(grid)?.[0] ?? ''
  const rows = []
  if (!/class\s*=\s*["']empty["']/i.test(tbody)) {
    for (const tr of tbody.matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr>/gi)) {
      const cells = [...tr[1].matchAll(/<td\b[^>]*>([\s\S]*?)<\/td>/gi)].map((m) => cleanText(m[1]))
      if (cells.length !== headers.length) throw new SynnefoLayoutError()
      const at = (h) => value(cells[col(h)])
      const externalNo = at('Inquiry No.')
      if (!externalNo) continue
      rows.push({
        externalNo,
        stageText: at('Current status'),
        subCategory: at('Sub Category'),
        customerName: at('Customer Name'),
        mobile: at('Mobile No'),
        pinCode: at('Pin Code'),
        address: at('Address'),
        building: at('Building'),
        connectionsNeeded: at('Connections Needed'),
        zoneName: at('Zone'),
        leadSource: at('Lead Source'),
        followUpAt: istDateTime(at('Follow Up Date')),
        lastUpdateAt: istDateTime(at('Comment')),
        createdOnAt: istDateTime(at('Created On')),
        salesExecutive: at('Sales Executive'),
        salesTl: at('Sales TL'),
        username: at('Username'),
      })
    }
  }
  return { total, rows }
}
