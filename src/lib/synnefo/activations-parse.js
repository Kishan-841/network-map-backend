import { attr, cleanText } from './parse.js'
import { istDateTime } from './enquiries-parse.js'
import { SynnefoLayoutError } from './errors.js'

/**
 * Synnefo's "Renewal/Activation Report" (User Reports), read-only (spec
 * docs/superpowers/specs/2026-12-09-sales-activation-dashboard-design.md §3, checked live 9 Dec 2026):
 * tab links "Users Renewal" / "Users Activation" / "Users Renewal/Activation"; the Activation tab's GET form
 * `#yw0` takes from_date / to_date; its summary's "Total = N" links to the detail list of the whole range.
 * All links are per-session tokens — use them, never store them.
 */
export const ACTIVATION_DETAIL_HEADERS = [
  'Sr.no', 'Operator Name', 'Username', 'Zone', 'Name', 'Contact No.', 'Plan Name', 'Pin Sellingprice', 'Plan Price',
  'SGST', 'CGST', 'Sales Person', 'Plan Activation Date', 'Plan Expiry Date', 'Activated By', 'User Added By',
  'Product Name', 'Serial Number', 'Security Deposit',
]
/** Without these a row means nothing; the rest may move or vanish without harm. */
const REQUIRED = ['Username', 'Plan Activation Date', 'Plan Price', 'Sales Person']

const value = (v) => {
  const t = (v ?? '').trim()
  return t === '' || t === '--' ? null : t
}
/** "1,779.66" → "1779.66" (Prisma Decimal input); anything not a number → null. */
const money = (v) => {
  const t = value(v)?.replace(/,/g, '')
  return t && /^-?\d+(\.\d+)?$/.test(t) ? t : null
}

/** The href of the link whose text is exactly `text`, or null. */
export function findTabLink(html, text) {
  const want = text.trim().toLowerCase()
  for (const m of html.matchAll(/<a\b([^>]*)>([\s\S]*?)<\/a>/gi)) {
    if (cleanText(m[2]).toLowerCase() === want) return attr(` ${m[1]}`, 'href')
  }
  return null
}

/** The date-range form (`#yw0`, GET). */
export function parseRangeForm(html) {
  const form = /<form\b[^>]*\bid\s*=\s*["']yw0["'][^>]*>/i.exec(html)
  const action = form ? attr(form[0], 'action') : null
  return action ? { action } : null
}

/** The biggest table's header texts and body rows (cells as raw inner HTML). */
function biggestTable(html) {
  const tables = [...html.matchAll(/<table\b[\s\S]*?<\/table>/gi)].map((m) => m[0])
  if (!tables.length) return null
  const table = tables.sort((a, b) => b.length - a.length)[0]
  const thead = /<thead\b[\s\S]*?<\/thead>/i.exec(table)?.[0] ?? ''
  const headRow = /<tr\b[^>]*>([\s\S]*?)<\/tr>/i.exec(thead)?.[1] ?? ''
  const headers = [...headRow.matchAll(/<th\b[^>]*>([\s\S]*?)<\/th>/gi)].map((m) => cleanText(m[1]))
  // Body rows, then footer rows: Synnefo puts its "Total = N" row in <tfoot> (checked live 9 Dec 2026).
  const sections = ['tbody', 'tfoot'].map((tag) => new RegExp(`<${tag}\\b[\\s\\S]*?<\\/${tag}>`, 'i').exec(table)?.[0] ?? '')
  const rows = sections.flatMap((part) =>
    [...part.matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr>/gi)].map((tr) => [...tr[1].matchAll(/<td\b[^>]*>([\s\S]*?)<\/td>/gi)].map((m) => m[1])),
  )
  return { headers, rows }
}

/**
 * The summary's "Total = N" in the Activation Count column: its link (to the detail list) and N.
 * A zero total has no link. Null when the page has no such column (wrong page or new layout).
 */
export function findTotalLink(html) {
  const t = biggestTable(html)
  const col = t?.headers.indexOf('Activation Count') ?? -1
  if (col < 0) return null
  for (const cells of t.rows) {
    const cell = cells[col] ?? ''
    if (!/Total\s*=/i.test(cleanText(cell))) continue
    const total = Number(/Total\s*=\s*([\d,]+)/i.exec(cleanText(cell))?.[1]?.replace(/,/g, '') ?? 0)
    const a = /<a\b[^>]*>/i.exec(cell)
    return { href: total > 0 && a ? attr(a[0], 'href') : null, total }
  }
  // No "Total =" row on this page: NOT zero — the operator summary may be paged and carry it elsewhere (review I3).
  return null
}

/** The pager's "next" link (detail list or operator summary), or null on the last page. */
export function nextPageLink(html) {
  const nextLi = /<li\b[^>]*class\s*=\s*["'][^"']*\bnext\b[^"']*["'][^>]*>([\s\S]*?)<\/li>/i.exec(html)
  const hidden = nextLi && /class\s*=\s*["'][^"']*\bhidden\b/i.test(nextLi[0].slice(0, nextLi[0].indexOf('>') + 1))
  const a = nextLi && !hidden ? /<a\b[^>]*>/i.exec(nextLi[1]) : null
  const next = a ? attr(a[0], 'href') : null
  return next && next !== '#' ? next : null
}

/**
 * One page of the activation detail list: its rows and the next page's link (null on the last page).
 * Rows without a username or an activation date (the "Total =" row) are skipped.
 */
export function parseActivationDetails(html) {
  const t = biggestTable(html)
  if (!t || REQUIRED.some((h) => !t.headers.includes(h))) throw new SynnefoLayoutError()
  const col = (h) => t.headers.indexOf(h)
  const rows = []
  for (const raw of t.rows) {
    const cells = raw.map(cleanText)
    const at = (h) => (col(h) < 0 ? null : value(cells[col(h)]))
    const username = at('Username')
    const activatedAt = istDateTime(at('Plan Activation Date'))
    if (!username || !activatedAt) continue
    rows.push({
      username,
      activatedAt,
      operatorName: at('Operator Name'),
      zone: at('Zone'),
      customerName: at('Name'),
      mobile: at('Contact No.'),
      planName: at('Plan Name'),
      sellingPrice: money(at('Pin Sellingprice')),
      planPrice: money(at('Plan Price')),
      sgst: money(at('SGST')),
      cgst: money(at('CGST')),
      salesPerson: at('Sales Person'),
      expiresAt: istDateTime(at('Plan Expiry Date')),
      activatedBy: at('Activated By'),
      addedBy: at('User Added By'),
      productName: at('Product Name'),
      serialNumber: at('Serial Number'),
      securityDeposit: at('Security Deposit'),
    })
  }
  return { rows, next: nextPageLink(html) }
}
