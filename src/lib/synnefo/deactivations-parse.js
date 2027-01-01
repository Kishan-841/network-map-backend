/**
 * Pure HTML readers for Synnefo's "Deactivation categories" (recon 1 Jan 2027): a dashboard table, one expiry month at a
 * time, whose counts link to a list of customers (`#allsubscribersdata-grid`, 50 a page). No HTTP, no prisma.
 */
import { SynnefoLayoutError } from './errors.js'
import { nextPageLink } from './activations-parse.js'
import { attr, cleanText } from './parse.js'

/** The list's columns → the customer grid's names, so both go through the same toImportFields. */
const RENAME = {
  'Contact No.': 'Mobile No', Address: 'Installation Address', Operator: 'Operator Name', Zone: 'Zone Name',
  'Plan Activation Date': 'Activation Date', 'Plan Expiry Date': 'Expiry Date',
}
const REQUIRED = ['Username', 'Name', 'Contact No.', 'Zone', 'Plan Expiry Date', 'Status']

/** The dashboard address the month picker opens (without its query), or a layout error. */
export function parseDeactivationMonthUrl(html) {
  const m = /dashboard_url\s*=\s*["']([^"'?]+)\?month_value1=/.exec(html)
  if (!m) throw new SynnefoLayoutError()
  return m[1]
}

/** The table as `{ month: 'YYYY-MM', categories: Map(name → { count, href }) }`. */
export function parseDeactivationTable(html) {
  const start = html.search(/Deactivation categories/i)
  if (start < 0) throw new SynnefoLayoutError()
  const end = html.indexOf('</table>', start)
  const part = html.slice(start, end < 0 ? undefined : end)
  const input = [...part.matchAll(/<input\b[^>]*>/gi)].map((m) => m[0]).find((t) => attr(t, 'name') === 'month1')
  const month = input ? attr(input, 'value') : null
  const categories = new Map()
  for (const tr of part.matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr>/gi)) {
    const cells = [...tr[1].matchAll(/<td\b[^>]*>([\s\S]*?)<\/td>/gi)].map((m) => m[1])
    if (cells.length !== 2) continue
    const count = cleanText(cells[1]).replace(/,/g, '')
    const link = /<a\b[^>]*>/i.exec(cells[1])
    if (/^\d+$/.test(count)) categories.set(cleanText(cells[0]), { count: Number(count), href: link ? attr(link[0], 'href') : null })
  }
  if (!month || !categories.size) throw new SynnefoLayoutError()
  return { month, categories }
}

/** One page of a category's list: `{ total, rows, next }`, rows keyed like the customer grid. */
export function parseDeactivationList(html) {
  const start = html.search(/id\s*=\s*["']allsubscribersdata-grid["']/i)
  if (start < 0) throw new SynnefoLayoutError()
  const grid = html.slice(start)
  const thead = /<thead\b[\s\S]*?<\/thead>/i.exec(grid)?.[0] ?? ''
  const headRow = /<tr\b[^>]*>([\s\S]*?)<\/tr>/i.exec(thead)?.[1] ?? ''
  const headers = [...headRow.matchAll(/<th\b[^>]*>([\s\S]*?)<\/th>/gi)].map((m) => cleanText(m[1]))
  if (REQUIRED.some((h) => !headers.includes(h))) throw new SynnefoLayoutError()
  const tbody = /<tbody\b[\s\S]*?<\/tbody>/i.exec(grid)?.[0] ?? ''
  if (/class\s*=\s*["']empty["']/i.test(tbody)) return { total: 0, rows: [], next: null }
  const rows = [...tbody.matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr>/gi)].map((tr) => {
    const cells = [...tr[1].matchAll(/<td\b[^>]*>([\s\S]*?)<\/td>/gi)].map((m) => cleanText(m[1]))
    if (cells.length !== headers.length) throw new SynnefoLayoutError()
    return Object.fromEntries(headers.map((h, i) => [RENAME[h] ?? h, cells[i]]))
  })
  const summary = cleanText(/class\s*=\s*["']summary["'][^>]*>([\s\S]*?)<\/div>/i.exec(grid)?.[1] ?? '')
  const total = /of\s+([\d,]+)\s+result/i.exec(summary)?.[1]
  if (!total) throw new SynnefoLayoutError()
  return { total: Number(total.replace(/,/g, '')), rows, next: nextPageLink(grid) }
}
