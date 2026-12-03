/**
 * Pure HTML readers for the Synnefo billing admin (a Yii 1 app). No HTTP, no
 * prisma — they take a page's HTML and return plain data.
 */
import { SynnefoLayoutError } from './errors.js'

export const REQUIRED_HEADERS = ['Username', 'Name', 'Mobile No', 'Zone Name', 'Building Name', 'Status']

const NAMED = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' }

function decode(text) {
  return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e) => {
    if (e[0] === '#') {
      const code = e[1].toLowerCase() === 'x' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10)
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : m
    }
    return NAMED[e.toLowerCase()] ?? m
  })
}

/** Tags stripped, entities decoded, whitespace collapsed, trimmed. */
export function cleanText(html) {
  return decode(html.replace(/<[^>]*>/g, ' ')).replace(/\s+/g, ' ').trim()
}

/** One attribute's decoded value from a tag string, or null. */
export function attr(tag, name) {
  const m = new RegExp(`\\s${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, 'i').exec(tag)
  return m ? decode(m[1] ?? m[2] ?? m[3] ?? '') : null
}

/** True for Synnefo's login page (title or login form). */
export function isLoginPage(html) {
  return /<title[^>]*>[^<]*Login \| Synnefo/i.test(html) || /id\s*=\s*["']loginform["']/i.test(html)
}

/** The login form's action URL and CSRF token. */
export function parseLoginForm(html) {
  const form = /<form\b[^>]*id\s*=\s*["']loginform["'][^>]*>/i.exec(html)
  const action = form ? attr(form[0], 'action') : null
  let csrfToken = null
  for (const m of html.matchAll(/<input\b[^>]*>/gi)) {
    if (attr(m[0], 'name') === 'csrf_token') csrfToken = attr(m[0], 'value')
  }
  if (!action || !csrfToken) throw new SynnefoLayoutError()
  return { action, csrfToken }
}

/** Hrefs of links whose text equals `text` (trimmed, case-insensitive), unique, in order. */
export function findLinks(html, text) {
  const want = text.trim().toLowerCase()
  const out = []
  for (const m of html.matchAll(/<a\b([^>]*)>([\s\S]*?)<\/a>/gi)) {
    if (cleanText(m[2]).toLowerCase() !== want) continue
    const href = attr(` ${m[1]}`, 'href')
    if (href && !out.includes(href)) out.push(href)
  }
  return out
}

/**
 * The customer grid (`#userdetails-grid`) as `{ total, from, to, headers, rows }`,
 * rows keyed by header text. `null` when the page has no such grid. The
 * Password column is never returned.
 */
export function parseGrid(html) {
  const start = html.search(/id\s*=\s*["']userdetails-grid["']/i)
  if (start < 0) return null
  const grid = html.slice(start)

  const thead = /<thead\b[\s\S]*?<\/thead>/i.exec(grid)?.[0] ?? ''
  const headers = [...thead.matchAll(/<th\b[^>]*>([\s\S]*?)<\/th>/gi)].map((m) => cleanText(m[1]))
  if (REQUIRED_HEADERS.some((h) => !headers.includes(h))) throw new SynnefoLayoutError()

  const tbody = /<tbody\b[\s\S]*?<\/tbody>/i.exec(grid)?.[0] ?? ''
  const empty = /class\s*=\s*["']empty["']/i.test(tbody)
  const rows = []
  if (!empty) {
    for (const tr of tbody.matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr>/gi)) {
      const cells = [...tr[1].matchAll(/<td\b[^>]*>([\s\S]*?)<\/td>/gi)].map((m) => cleanText(m[1]))
      if (cells.length !== headers.length) throw new SynnefoLayoutError()
      const row = {}
      headers.forEach((h, i) => {
        if (h && h.toLowerCase() !== 'password') row[h] = cells[i]
      })
      rows.push(row)
    }
  }

  const summary = /<div\b[^>]*class\s*=\s*["']summary["'][^>]*>([\s\S]*?)<\/div>/i.exec(grid)
  const nums = summary ? /(\d{1,3}(?:,\d{3})+|\d+)\s*-\s*(\d{1,3}(?:,\d{3})+|\d+)\s+of\s+(\d{1,3}(?:,\d{3})+|\d+)/i.exec(cleanText(summary[1])) : null
  const n = (v) => Number(v.replace(/,/g, ''))
  if (nums) return { total: n(nums[3]), from: n(nums[1]), to: n(nums[2]), headers, rows }
  // Without Synnefo's own "of N" a non-empty grid cannot be trusted.
  if (!empty) throw new SynnefoLayoutError()
  return { total: 0, from: 0, to: 0, headers, rows }
}
