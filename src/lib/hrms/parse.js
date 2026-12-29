/**
 * Reads the HRMS's pages (HRMThread "EasyPay", an ASP.NET site with no API). Pure; checked against the live
 * pages on 29 Dec 2026 — spec docs/superpowers/specs/2026-12-29-hrms-attendance-design.md.
 */
import { HrmsLayoutError } from './errors.js'

const decode = (s) => s.replace(/&quot;/g, '"').replace(/&#0?39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&')
const tidy = (s) => decode(s).replace(/\s+/g, ' ').trim()
const attr = (tag, name) => {
  const m = new RegExp(`\\s${name}="([^"]*)"`, 'i').exec(tag)
  return m ? decode(m[1]) : null
}
const inputs = (html) => [...html.matchAll(/<input\b[^>]*>/gi)].map((m) => m[0])
const inputById = (html, id) => inputs(html).find((t) => attr(t, 'id') === id)

export const isLoginPage = (html) => /id="txtLoginPassword"/i.test(html)
/** The calendar with people in it: signed out, the page can open with nobody listed. */
export const isCalendarPage = (html) => /id="rcbEmployee_Input"/.test(html) && /"itemData":\[\{/.test(html)

/** The login form: where it posts, and its hidden fields. */
export function parseLoginForm(html) {
  const form = /<form\b[^>]*>/i.exec(html)?.[0]
  const action = form && attr(form, 'action')
  if (!action) throw new HrmsLayoutError()
  const fields = {}
  for (const t of inputs(html)) {
    const name = attr(t, 'name')
    if (name && (attr(t, 'type') ?? '').toLowerCase() === 'hidden') fields[name] = attr(t, 'value') ?? ''
  }
  return { action, fields }
}

/** The page's own encoding of the password: every character XOR 1219, UTF-8, base64, prefixed "c.". */
export const encodePassword = (s) =>
  `c.${Buffer.from([...Array(s.length).keys()].map((i) => String.fromCharCode(s.charCodeAt(i) ^ 1219)).join(''), 'utf8').toString('base64')}`

/** Everyone in the calendar's list: { index, value, label, code, name }. The last (…) of the label is the employee ID. */
export function parsePeople(html) {
  let data
  try {
    data = JSON.parse(/"itemData":(\[[\s\S]*?\])/.exec(html)[1])
  } catch {
    throw new HrmsLayoutError()
  }
  const labels = [...html.matchAll(/<li class="rcbItem[^"]*"[^>]*>([^<]*)/gi)].map((m) => tidy(m[1]))
  if (!data.length || data.length !== labels.length) throw new HrmsLayoutError()
  return data.map((d, index) => {
    const m = /^(.*)\(([^()]*)\)$/.exec(labels[index])
    return { index, value: d.value, label: labels[index], code: m ? m[2].trim() : null, name: m ? m[1].trim() : labels[index] }
  })
}

/** Every field the calendar page would send back (ASP.NET needs them all), without its buttons. */
export function calendarFields(html) {
  const fields = {}
  for (const t of inputs(html)) {
    const name = attr(t, 'name')
    if (name && !/submit|button|image|checkbox/i.test(attr(t, 'type') ?? '')) fields[name] = attr(t, 'value') ?? ''
  }
  fields.ddlReminderType = '1'
  return fields
}

/** Who and which month the page shows: { label, joinedOn, leftOn, month }. leftOn null = still here. */
export function parseShown(html) {
  const label = attr(inputById(html, 'rcbEmployee_Input') ?? '', 'value')
  let dates
  try {
    dates = JSON.parse(attr(inputById(html, 'calSchedule_AD') ?? '', 'value'))
  } catch {
    dates = null
  }
  if (label == null || !Array.isArray(dates) || dates.length < 3) throw new HrmsLayoutError()
  const iso = ([y, m, d]) => `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`
  return { label: tidy(label), joinedOn: iso(dates[0]), leftOn: dates[1][0] === 9999 ? null : iso(dates[1]), month: iso(dates[2]).slice(0, 7) }
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']

/** Each day on the page: { date: 'YYYY-MM-DD', items: ['In:10:04 AM', 'InOut:P', …] }. Birthdays and other reminders are dropped. */
export function parseDays(html) {
  return [...html.matchAll(/ShowToolTip\(event,this,([\s\S]*?), ?(?:&#0?39;|')(\d\d) (\w{3}) (\d{4})(?:&#0?39;|')\)/g)].map(([, raw, d, mon, y]) => {
    const m = MONTHS.indexOf(mon) + 1
    if (!m) throw new HrmsLayoutError()
    const items = [...decode(raw).matchAll(/'((?:\\.|[^'\\])*)'/g)].map((x) => x[1].replace(/\s+/g, ' ').trim())
    return { date: `${y}-${String(m).padStart(2, '0')}-${d}`, items: items.filter((i) => i && !/^Reminders:/i.test(i)) }
  })
}
