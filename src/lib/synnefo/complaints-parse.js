/**
 * Pure HTML readers for Synnefo's complaints (the "Manage All Complaints" grid and the
 * customer page that holds each complaint's remarks). No HTTP, no prisma.
 *
 * SAFETY: every complaint row also carries action links — Update, Add Remark, Regenerate PDF
 * and **Force Close** — as plain GET links. These readers return exactly one link per row: the
 * complaint-number link (a read-only page). Nothing else from the Operations cell is returned,
 * so nothing downstream can ever follow an action link.
 */
import { SynnefoLayoutError } from './errors.js'
import { attr, cleanText } from './parse.js'

/** The columns the poller relies on; anything missing means Synnefo's layout changed. */
export const COMPLAINT_REQUIRED_HEADERS = [
  'Complaint No',
  'Username',
  'Complaint Date',
  'Complaint Desc',
  'Modified On',
  'Complaint Status',
]

/** Columns never copied into a row (actions, the checkbox). */
const SKIP = new Set(['operations', ''])

const num = (v) => Number(v.replace(/,/g, ''))

/**
 * The complaints grid (`#complaint-grid`) as `{ total, from, to, headers, rows }`, rows keyed by
 * header text plus `internalId` (Synnefo's row id, from the checkbox) and `viewHref` (the
 * complaint-number link). `null` when the page has no complaint grid.
 */
export function parseComplaintGrid(html) {
  const start = html.search(/id\s*=\s*["']complaint-grid["']/i)
  if (start < 0) return null
  const grid = html.slice(start)

  // Only the first header row: the second holds the filter inputs.
  const thead = /<thead\b[\s\S]*?<\/thead>/i.exec(grid)?.[0] ?? ''
  const headRow = /<tr\b[^>]*>([\s\S]*?)<\/tr>/i.exec(thead)?.[1] ?? ''
  const headers = [...headRow.matchAll(/<th\b[^>]*>([\s\S]*?)<\/th>/gi)].map((m) => cleanText(m[1]))
  if (COMPLAINT_REQUIRED_HEADERS.some((h) => !headers.includes(h))) throw new SynnefoLayoutError()
  const noCol = headers.indexOf('Complaint No')

  const tbody = /<tbody\b[\s\S]*?<\/tbody>/i.exec(grid)?.[0] ?? ''
  const empty = /class\s*=\s*["']empty["']/i.test(tbody)
  const rows = []
  if (!empty) {
    for (const tr of tbody.matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr>/gi)) {
      const cells = [...tr[1].matchAll(/<td\b[^>]*>([\s\S]*?)<\/td>/gi)].map((m) => m[1])
      if (cells.length !== headers.length) throw new SynnefoLayoutError()
      const row = {}
      headers.forEach((h, i) => {
        if (!SKIP.has(h.toLowerCase())) row[h] = cleanText(cells[i])
      })
      const box = /<input\b[^>]*>/i.exec(cells.at(-1) ?? '')?.[0]
      row.internalId = box ? attr(box, 'value') : null
      const link = /<a\b[^>]*>/i.exec(cells[noCol] ?? '')?.[0]
      row.viewHref = link ? attr(link, 'href') : null
      rows.push(row)
    }
  }

  const summary = /<div\b[^>]*class\s*=\s*["']summary["'][^>]*>([\s\S]*?)<\/div>/i.exec(grid)
  const nums = summary
    ? /(\d{1,3}(?:,\d{3})+|\d+)\s*-\s*(\d{1,3}(?:,\d{3})+|\d+)\s+of\s+(\d{1,3}(?:,\d{3})+|\d+)/i.exec(cleanText(summary[1]))
    : null
  if (nums) return { total: num(nums[3]), from: num(nums[1]), to: num(nums[2]), headers, rows }
  // Without Synnefo's own "of N" a non-empty grid cannot be trusted.
  if (!empty) throw new SynnefoLayoutError()
  return { total: 0, from: 0, to: 0, headers, rows }
}

/**
 * One complaint's remarks from the customer page reached through its complaint-number link.
 * On that page each complaint row is followed by a collapsed `<tr id="allcomp…">` holding a
 * remarks table (Complaint Category, …, Remark Type, Remark Description, Added By, Added On).
 * Returns `{ found, remarks: [{ kind, text, by, at, category }] }` in page order.
 */
export function parseComplaintRemarks(html, complaintNo) {
  const safeNo = complaintNo.replace(/[^A-Za-z0-9]/g, '')
  const cells = [...html.matchAll(new RegExp(`<td\\b[^>]*>\\s*${safeNo}\\s*</td>`, 'gi'))]
  if (!cells.length) return { found: false, remarks: [] }

  // The number can appear more than once (a "Latest Complaint" summary box, then the history
  // table). Use the occurrence directly followed by its `allcomp` remarks row — with no other
  // complaint row in between.
  let block = null
  for (const cell of cells) {
    const after = html.slice(cell.index + cell[0].length)
    const next = /<tr\b[^>]*id\s*=\s*["']allcomp\d+["'][^>]*>([\s\S]*?)<\/table>/i.exec(after)
    if (!next) continue
    if (/<td\b[^>]*>\s*COMP\d+\s*<\/td>/i.test(after.slice(0, next.index))) continue
    block = next
    break
  }
  if (!block) return { found: true, remarks: [] }

  const table = block[1]
  const rowsHtml = [...table.matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr>/gi)].map((m) => m[1])
  const headers = [...(rowsHtml[0] ?? '').matchAll(/<th\b[^>]*>([\s\S]*?)<\/th>/gi)].map((m) => cleanText(m[1]))
  const col = (name) => headers.findIndex((h) => h.toLowerCase() === name)
  const idx = {
    kind: col('remark type'),
    text: col('remark description'),
    by: col('added by'),
    at: col('added on'),
    category: col('complaint category'),
  }
  if (idx.kind < 0 || idx.text < 0 || idx.at < 0) throw new SynnefoLayoutError()

  const remarks = []
  for (const r of rowsHtml.slice(1)) {
    const cells = [...r.matchAll(/<td\b[^>]*>([\s\S]*?)<\/td>/gi)].map((m) => cleanText(m[1]))
    if (!cells.length) continue
    remarks.push({
      kind: cells[idx.kind] ?? '',
      text: cells[idx.text] ?? '',
      by: idx.by >= 0 ? (cells[idx.by] ?? '') : '',
      at: cells[idx.at] ?? '',
      category: idx.category >= 0 ? (cells[idx.category] ?? '') : '',
    })
  }
  return { found: true, remarks }
}
