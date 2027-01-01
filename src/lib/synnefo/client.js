/**
 * Session-holding HTTP client for the Synnefo billing admin (a Yii 1 app with
 * no API). It logs in with the bot account, finds the customer grid, and
 * fetches one grid page at a time for a zone; it also reads the complaints
 * grid and a complaint's remarks. Thrown errors carry fixed messages only:
 * never HTML, cookies, the CSRF token or the password.
 *
 * Complaints SAFETY: complaint rows carry action links (Update, Add Remark,
 * Force Close…) that act on a plain GET. This client only ever requests the
 * complaints grid URL it discovered (with allow-listed filters) and the
 * complaint-number link of a row it has just parsed — an allow-list, never a
 * deny-list.
 */
import { parseEnquiryGrid } from './enquiries-parse.js'
import { env } from '../../config/env.js'
import { findTabLink, findTotalLink, nextPageLink, parseActivationDetails, parseRangeForm } from './activations-parse.js'
import { SynnefoLayoutError, SynnefoLoginError, SynnefoRequestError } from './errors.js'
import { parseComplaintGrid, parseComplaintRemarks } from './complaints-parse.js'
import { parseDeactivationList, parseDeactivationMonthUrl, parseDeactivationTable } from './deactivations-parse.js'
import { findLinks, isLoginPage, parseGrid, parseLoginForm } from './parse.js'

const MAX_HOPS = 5
const REDIRECTS = new Set([301, 302, 303, 307, 308])
// The Mobile-No grid's own filter fields, in page order. Live finding 22 Oct:
// `zone` filters; `status` is left blank (All) because combining it with zone
// made Synnefo drop the zone filter. The job keeps only Active rows itself.
const FILTERS = [
  'users_name', 'first_name', 'mobile_no', 'email_id', 'address', 'field1', 'opname',
  'plan_act_date', 'plan_renew', 'plan_expiry', 'planId', 'zone', 'bldng', 'area', 'flatno', 'status',
]

// Complaints grid: the only filters/sorts we may send, as Synnefo's field names.
/** The customer grid's status filter value for Active (the visible text is ignored by Synnefo). */
const ACTIVE_STATUS = '1'

const COMPLAINT_FILTERS = {
  complaintNo: 'complaint_no',
  status: 'complaint_status',
  raisedOn: 'complaint_date', // prefix match: '2026-10-26' or '2026-10'
  modifiedOn: 'modified_on',
  username: 'username',
}
/** Synnefo's status codes in the complaint filter. */
/**
 * Enquiry stages shown in the app (owner, 2 Dec 2026: not completed, no dead ends): New Inquiry,
 * Feasibility - Yes, Feasibility - Sales Follow Up, CAF Details filled, EKYC Verified, Manual KYC
 * Done, Plan Assigned, Payment Pending, Payment Received, Deactive User Created, Inventory Assigned.
 * Hidden: 13 User Activated, 1 Feasibility - No, 3 Force Closed, 4 Customer Refused.
 */
export const ENQUIRY_OPEN_STAGES = [0, 2, 14, 5, 6, 7, 8, 9, 10, 11, 12]

export const COMPLAINT_STATUS_CODE = { PENDING: '1', RESOLVED: '2', CLOSED: '3', WAITING_CUSTOMER: '4' }
const COMPLAINT_SORTS = { modified: 'modified_on.desc', raised: 'complaint_date.desc' }

const realSleep = (ms) => new Promise((r) => setTimeout(r, ms))

/**
 * Builds a Synnefo client. `enabled` is false unless url, username and
 * password are all set. Requests start at least `minGapMs` apart.
 * @param {{ baseUrl?: string, username?: string, password?: string, fetchImpl?: typeof fetch,
 *   minGapMs?: number, timeoutMs?: number, sleep?: (ms: number) => Promise<void>, now?: () => number }} opts
 */
/**
 * One Synnefo request at a time, `minGapMs` between starts (Synnefo is a shared billing admin).
 * Two lanes: `urgent` tasks (a person is waiting — a complaint page) go before waiting normal
 * ones (poller, customer fetch, enquiry sync); the running task is never interrupted.
 */
export function createRequestQueue({ minGapMs = 500, sleep = realSleep, now = Date.now } = {}) {
  const lanes = { urgent: [], normal: [] }
  let busy = false
  let lastStart = null
  async function pump() {
    if (busy) return
    const next = lanes.urgent.shift() ?? lanes.normal.shift()
    if (!next) return
    busy = true
    try {
      if (lastStart != null) {
        const wait = minGapMs - (now() - lastStart)
        if (wait > 0) await sleep(wait)
      }
      lastStart = now()
      next.resolve(await next.task())
    } catch (err) {
      next.reject(err)
    } finally {
      busy = false
      void pump()
    }
  }
  return {
    run(task, { urgent = false } = {}) {
      return new Promise((resolve, reject) => {
        lanes[urgent ? 'urgent' : 'normal'].push({ task, resolve, reject })
        void pump()
      })
    },
  }
}

export function createSynnefoClient({
  baseUrl, username, password, fetchImpl = fetch, minGapMs = 500, timeoutMs = 30000,
  sleep = realSleep, now = Date.now,
} = {}) {
  const base = (baseUrl ?? '').replace(/\/+$/, '')
  const enabled = Boolean(base && username && password)

  let jar = new Map()
  let gridUrl = null
  let complaintGridUrl = null
  let enquiryGridUrl = null
  /** The Users Activation tab's date-range form, found once per session (links change every login). */
  let activationFormUrl = null
  let dashboard = null
  const queue = createRequestQueue({ minGapMs, sleep, now })
  // Complaint number → its view link and the session it came from. Synnefo's links change with
  // every session (checked live, 2 Dec 2026), so a link is only used in the session that made it.
  const complaintLinks = new Map()
  const MAX_LINKS = 5000

  function absorb(headers) {
    for (const line of headers.getSetCookie?.() ?? []) {
      const [pair, ...attrs] = line.split(';').map((s) => s.trim())
      const eq = pair.indexOf('=')
      if (eq <= 0) continue
      const name = pair.slice(0, eq)
      let gone = false
      for (const a of attrs) {
        const [k, v = ''] = a.split('=')
        const key = k.trim().toLowerCase()
        if (key === 'max-age' && Number(v) <= 0) gone = true
        if (key === 'expires' && Date.parse(v) < now()) gone = true
      }
      if (gone) jar.delete(name)
      else jar.set(name, pair.slice(eq + 1))
    }
  }

  const cookieHeader = () => [...jar].map(([k, v]) => `${k}=${v}`).join('; ')

  const queued = (task, urgent = false) => queue.run(task, { urgent })

  async function once(url, method, body) {
    const headers = { 'User-Agent': 'GazonCoverage/1.0' }
    if (jar.size) headers.Cookie = cookieHeader()
    if (gridUrl) headers.Referer = gridUrl
    if (body != null) headers['Content-Type'] = 'application/x-www-form-urlencoded'
    const ctrl = new AbortController()
    const timer = setTimeout(() => ctrl.abort(), timeoutMs)
    try {
      const res = await fetchImpl(url, { method, headers, body, redirect: 'manual', signal: ctrl.signal })
      absorb(res.headers)
      if (REDIRECTS.has(res.status)) return { redirect: res.headers.get('location') }
      if (res.status < 200 || res.status >= 300) throw new SynnefoRequestError()
      return { html: await res.text() }
    } catch (err) {
      throw err instanceof SynnefoRequestError ? err : new SynnefoRequestError()
    } finally {
      clearTimeout(timer)
    }
  }

  /** One request, following same-origin redirects (as GET) up to MAX_HOPS. */
  async function request(url, method = 'GET', body, { urgent = false } = {}) {
    // Every first hop too, not only redirects: links come from Synnefo's own pages, and the session cookie must
    // never be sent anywhere else (security review, 9 Dec 2026).
    let first
    try {
      first = new URL(url)
    } catch {
      throw new SynnefoRequestError()
    }
    if (first.origin !== new URL(base).origin) throw new SynnefoRequestError()
    let target = url
    let verb = method
    let payload = body
    for (let hop = 0; hop <= MAX_HOPS; hop++) {
      const out = await queued(() => once(target, verb, payload), urgent)
      if (out.html != null) return out.html
      let next
      try {
        next = new URL(out.redirect ?? '', target)
      } catch {
        throw new SynnefoRequestError()
      }
      if (!out.redirect || next.origin !== new URL(base).origin) throw new SynnefoRequestError()
      target = next.toString()
      verb = 'GET'
      payload = undefined
    }
    throw new SynnefoRequestError()
  }

  async function login() {
    const form = parseLoginForm(await request(`${base}/`))
    const body = new URLSearchParams({
      csrf_token: form.csrfToken,
      'LoginForm[username]': username,
      'LoginForm[password]': password,
      yt0: 'Submit',
    }).toString()
    const html = await request(new URL(form.action, `${base}/`).toString(), 'POST', body)
    if (isLoginPage(html)) throw new SynnefoLoginError()
    dashboard = html
  }

  async function discoverGrid() {
    for (const href of findLinks(dashboard ?? '', 'User Management')) {
      const url = new URL(href, `${base}/`).toString()
      const html = await request(url)
      let grid
      try {
        grid = parseGrid(html)
      } catch (err) {
        if (err instanceof SynnefoLayoutError) continue
        throw err
      }
      if (grid && grid.headers.includes('Mobile No')) {
        gridUrl = url
        return
      }
    }
    throw new SynnefoLayoutError()
  }

  function reset() {
    jar = new Map()
    gridUrl = null
    complaintGridUrl = null
    enquiryGridUrl = null
    activationFormUrl = null
    dashboard = null
  }

  // Login + grid discovery is a multi-request sequence: callers share one
  // in-flight run, and `epoch` tells a caller whether the session was renewed
  // since its own request started.
  let readying = null
  let epoch = 0

  function establish() {
    if (!readying) {
      readying = (async () => {
        reset()
        await login()
        await discoverGrid()
        epoch += 1
      })().finally(() => {
        readying = null
      })
    }
    return readying
  }

  async function ensureReady() {
    if (readying) return readying
    if (!jar.size || !gridUrl) return establish()
  }

  function pageUrl(zoneName, page, { status = '' } = {}) {
    const url = new URL(gridUrl, `${base}/`)
    for (const f of FILTERS) {
      const v = f === 'zone' ? zoneName : f === 'status' ? status : ''
      url.searchParams.append(`Userdetails[${f}]`, v)
    }
    url.searchParams.append('Userdetails_sort', 'user')
    url.searchParams.append('Userdetails_page', String(page))
    return url.toString()
  }

  /**
   * One page of the customer grid for a zone (all statuses; status is not filtered, see FILTERS). Logs in on first
   * use, and once more if the session has expired.
   */
  async function fetchZonePage({ zoneName, page }) {
    if (!enabled) throw new SynnefoRequestError()
    await ensureReady()
    const seen = epoch
    let html = await request(pageUrl(zoneName, page))
    if (isLoginPage(html)) {
      // Another caller may already have renewed the session; only then skip.
      if (epoch === seen) await establish()
      else await ensureReady()
      html = await request(pageUrl(zoneName, page))
      if (isLoginPage(html)) throw new SynnefoLoginError()
    }
    return parseGrid(html)
  }

  /**
   * One page of EVERY Active customer, all zones (spec 2026-12-03-synnefo-all-customers). The grid's status filter
   * takes `1` for Active — the text "Active" is ignored (checked 3 Dec 2026: 17,083 rows vs 41,846 unfiltered).
   */
  async function fetchActivePage({ page }) {
    if (!enabled) throw new SynnefoRequestError()
    await ensureReady()
    const seen = epoch
    const url = () => pageUrl('', page, { status: ACTIVE_STATUS })
    let html = await request(url())
    if (isLoginPage(html)) {
      if (epoch === seen) await establish()
      else await ensureReady()
      html = await request(url())
      if (isLoginPage(html)) throw new SynnefoLoginError()
    }
    return parseGrid(html)
  }

  // ── Deactivation categories (1 Jan 2027) ──

  const MAX_CATEGORY_PAGES = 200

  /**
   * Every customer in the named "Deactivation categories" whose plan expired in `month`: the dashboard's table for that
   * month, then each category's list, page by page. Links change every session, so a login page anywhere restarts the
   * month in a fresh session, once. `complete` = every list held as many rows as Synnefo said.
   * @param {{ month: string, categories: string[] }} args `month` is 'YYYY-MM' — the only value that goes into a URL
   * @returns {Promise<{ rows: Record<string, string>[], complete: boolean }>} rows carry `category`
   */
  async function fetchDeactivatedMonth({ month, categories } = {}) {
    if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month ?? '')) throw new TypeError('Bad month')
    if (!Array.isArray(categories) || !categories.length) throw new TypeError('No categories')
    if (!enabled) throw new SynnefoRequestError()
    const LOGGED_OUT = Symbol('logged out')
    const walk = async () => {
      const home = `${base}/`
      const url = new URL(parseDeactivationMonthUrl(dashboard ?? ''), home)
      url.searchParams.set('month_value1', month)
      const page = await request(url.toString())
      if (isLoginPage(page)) return LOGGED_OUT
      const table = parseDeactivationTable(page)
      // Another month's numbers, or a renamed category, must never pass as "nobody in it".
      if (table.month !== month || categories.some((c) => !table.categories.has(c))) throw new SynnefoLayoutError()
      const rows = []
      let complete = true
      for (const category of categories) {
        const { count, href } = table.categories.get(category)
        if (!count) continue
        if (!href) throw new SynnefoLayoutError()
        let next = new URL(href, home).toString()
        let got = 0
        for (let n = 0; next && n < MAX_CATEGORY_PAGES; n++) {
          const html = await request(next)
          if (isLoginPage(html)) return LOGGED_OUT
          const list = parseDeactivationList(html)
          rows.push(...list.rows.map((r) => ({ ...r, category })))
          got += list.rows.length
          if (list.total !== count) complete = false
          next = list.next ? new URL(list.next, next).toString() : null
        }
        if (got !== count) complete = false
      }
      return { rows, complete }
    }
    await ensureReady()
    const seen = epoch
    const first = await walk()
    if (first !== LOGGED_OUT) return first
    if (epoch === seen) await establish()
    else await ensureReady()
    const second = await walk()
    if (second === LOGGED_OUT) throw new SynnefoLoginError()
    return second
  }

  // ── Complaints ──────────────────────────────────────────────────────────

  /** The "Manage All Complaints" page whose grid has the complaint columns. */
  async function discoverComplaintGrid() {
    for (const href of findLinks(dashboard ?? '', 'Manage All Complaints')) {
      const url = new URL(href, `${base}/`).toString()
      if (new URL(url).origin !== new URL(base).origin) continue
      let grid
      try {
        grid = parseComplaintGrid(await request(url))
      } catch (err) {
        if (err instanceof SynnefoLayoutError) continue
        throw err
      }
      if (grid) {
        complaintGridUrl = url
        return
      }
    }
    throw new SynnefoLayoutError()
  }

  /** Builds the grid URL from allow-listed parts only; a bad name is a programming error. */
  function complaintPageUrl(gridHref, { filters = {}, sort, page = 1 }) {
    const url = new URL(gridHref, `${base}/`)
    for (const [key, value] of Object.entries(filters)) {
      if (value == null || value === '') continue
      const field = COMPLAINT_FILTERS[key]
      if (!field) throw new TypeError(`Unknown complaint filter: ${key}`)
      let v = String(value)
      if (key === 'status') {
        v = COMPLAINT_STATUS_CODE[v]
        if (!v) throw new TypeError('Unknown complaint status')
      }
      url.searchParams.append(`Complaint[${field}]`, v)
    }
    if (sort != null) {
      if (!COMPLAINT_SORTS[sort]) throw new TypeError(`Unknown complaint sort: ${sort}`)
      url.searchParams.append('Complaint_sort', COMPLAINT_SORTS[sort])
    }
    url.searchParams.append('Complaint_page', String(page))
    return url.toString()
  }

  /** Logged in, complaints grid known; logs in again once if the session has expired. */
  async function withComplaintSession(fn) {
    if (!enabled) throw new SynnefoRequestError()
    await ensureReady()
    if (!complaintGridUrl) await discoverComplaintGrid()
    const seen = epoch
    const first = await fn()
    if (!isLoginPage(first)) return first
    if (epoch === seen) await establish()
    else await ensureReady()
    if (!complaintGridUrl) await discoverComplaintGrid()
    const second = await fn()
    if (isLoginPage(second)) throw new SynnefoLoginError()
    return second
  }

  /**
   * One page (25 rows) of the complaints grid.
   * @param {{ filters?: { complaintNo?: string, status?: 'PENDING'|'RESOLVED'|'CLOSED'|'WAITING_CUSTOMER',
   *   raisedOn?: string, modifiedOn?: string, username?: string }, sort?: 'modified'|'raised', page?: number }} args
   */
  async function fetchComplaintPage(args = {}) {
    complaintPageUrl(`${base}/`, args) // validate before any request (or login): bad names throw TypeError
    const html = await withComplaintSession(() => request(complaintPageUrl(complaintGridUrl, args), 'GET', undefined, { urgent: args.urgent === true }))
    const grid = parseComplaintGrid(html)
    if (!grid) throw new SynnefoLayoutError()
    for (const row of grid.rows) {
      if (!row['Complaint No'] || !row.viewHref) continue
      complaintLinks.delete(row['Complaint No'])
      complaintLinks.set(row['Complaint No'], { href: row.viewHref, epoch })
      if (complaintLinks.size > MAX_LINKS) complaintLinks.delete(complaintLinks.keys().next().value)
    }
    return grid
  }

  /**
   * A complaint's remarks timeline: finds the row by complaint number, then opens THAT row's
   * complaint-number link (read-only) — the only non-grid page this client ever requests.
   * @returns {Promise<{ found: boolean, remarks: { kind: string, text: string, by: string, at: string, category: string }[] }>}
   */
  async function fetchComplaintRemarks(complaintNo) {
    const no = String(complaintNo ?? '')
    if (!/^COMP\d+$/.test(no)) throw new TypeError('Invalid complaint number')
    // Someone is waiting on this page: its requests go before the poller's (urgent lane).
    // Seen in a grid page this session → open its page directly: one request instead of two.
    const known = complaintLinks.get(no)
    if (known && known.epoch === epoch) {
      const viewUrl = new URL(known.href, `${base}/`)
      if (viewUrl.origin === new URL(base).origin) {
        try {
          const html = await request(viewUrl.toString(), 'GET', undefined, { urgent: true })
          if (!isLoginPage(html)) {
            const direct = parseComplaintRemarks(html, no)
            if (direct.found) return direct
          }
        } catch (err) {
          if (!(err instanceof SynnefoLayoutError)) throw err
        }
      }
      complaintLinks.delete(no) // stale: search below
    }
    const grid = await fetchComplaintPage({ filters: { complaintNo: no }, urgent: true })
    const row = grid.rows.find((r) => r['Complaint No'] === no)
    if (!row) return { found: false, remarks: [] }
    if (!row.viewHref) return { found: true, remarks: [] }
    const viewUrl = new URL(row.viewHref, `${base}/`)
    if (viewUrl.origin !== new URL(base).origin) throw new SynnefoRequestError()
    const html = await withComplaintSession(() => request(viewUrl.toString(), 'GET', undefined, { urgent: true }))
    return parseComplaintRemarks(html, no)
  }

  // ── Enquiries (2 Dec 2026, spec docs/superpowers/specs/2026-12-02-synnefo-enquiries-design.md) ──

  /** The "Enquiry Management" page (its grid is `#crminquiry-grid`). */
  async function discoverEnquiryGrid() {
    for (const href of findLinks(dashboard ?? '', 'Enquiry Management')) {
      const url = new URL(href, `${base}/`).toString()
      if (new URL(url).origin !== new URL(base).origin) continue
      let grid
      try {
        grid = parseEnquiryGrid(await request(url))
      } catch (err) {
        if (err instanceof SynnefoLayoutError) continue
        throw err
      }
      if (grid) {
        enquiryGridUrl = url
        return
      }
    }
    throw new SynnefoLayoutError()
  }

  /** Logged in, enquiry grid known; logs in again once if the session has expired. */
  async function withEnquirySession(fn) {
    if (!enabled) throw new SynnefoRequestError()
    await ensureReady()
    if (!enquiryGridUrl) await discoverEnquiryGrid()
    const seen = epoch
    const first = await fn()
    if (!isLoginPage(first)) return first
    if (epoch === seen) await establish()
    else await ensureReady()
    if (!enquiryGridUrl) await discoverEnquiryGrid()
    const second = await fn()
    if (isLoginPage(second)) throw new SynnefoLoginError()
    return second
  }

  /**
   * One page (25 rows) of the enquiry grid for ONE open stage. Only the stage and the page go
   * into the URL; asking for a closed stage is a programming error (TypeError, no request).
   */
  async function fetchEnquiryPage({ stage, page = 1 } = {}) {
    if (!ENQUIRY_OPEN_STAGES.includes(stage)) throw new TypeError('Not an open enquiry stage')
    if (!Number.isInteger(page) || page < 1) throw new TypeError('Bad page')
    const html = await withEnquirySession(() => {
      const url = new URL(enquiryGridUrl)
      url.searchParams.append('Crminquiry[current_status]', String(stage))
      url.searchParams.append('Crminquiry_page', String(page))
      return request(url.toString())
    })
    const grid = parseEnquiryGrid(html)
    if (!grid) throw new SynnefoLayoutError()
    return grid
  }

  // ── Activations (9 Dec 2026, spec docs/superpowers/specs/2026-12-09-sales-activation-dashboard-design.md) ──

  /** User Reports → "Renewal/Activation Report" → tab "Users Activation" → its date-range form. */
  async function discoverActivationForm() {
    for (const href of findLinks(dashboard ?? '', 'Renewal/Activation Report')) {
      const reportUrl = new URL(href, `${base}/`)
      if (reportUrl.origin !== new URL(base).origin) continue
      const tab = findTabLink(await request(reportUrl.toString()), 'Users Activation')
      if (!tab) continue
      const tabUrl = new URL(tab, reportUrl)
      const form = parseRangeForm(await request(tabUrl.toString()))
      if (!form) continue
      activationFormUrl = new URL(form.action, tabUrl).toString()
      return
    }
    throw new SynnefoLayoutError()
  }

  /** Runs `walk` in a session that knows the form; a login page anywhere in it → log in again once. */
  async function withActivationSession(walk) {
    if (!enabled) throw new SynnefoRequestError()
    const LOGGED_OUT = Symbol('logged out')
    const attempt = async () => {
      await ensureReady()
      if (!activationFormUrl) await discoverActivationForm()
      return walk((html) => (isLoginPage(html) ? LOGGED_OUT : html))
    }
    await ensureReady() // before reading `epoch`: the first call's own login must not count as a renewal
    const seen = epoch
    const first = await attempt()
    if (first !== LOGGED_OUT) return first
    if (epoch === seen) await establish()
    activationFormUrl = null
    const second = await attempt()
    if (second === LOGGED_OUT) throw new SynnefoLoginError()
    return second
  }

  const isDay = (d) => typeof d === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(d) && !Number.isNaN(Date.parse(`${d}T00:00:00Z`)) &&
    new Date(`${d}T00:00:00Z`).toISOString().slice(0, 10) === d
  const MAX_DETAIL_PAGES = 200
/** Operator summary pages to look through for the Total row (25 operators a page). */
const MAX_SUMMARY_PAGES = 20

  /**
   * Every activation Synnefo lists for the IST days [from, to], with the summary's total (the prune guard
   * compares the two). Only the dates go into the URL; bad dates are a programming error (TypeError, no request).
   */
  async function fetchActivationDetails({ from, to } = {}) {
    if (!isDay(from) || !isDay(to) || from > to) throw new TypeError('Bad date range')
    return withActivationSession(async (checked) => {
      const url = new URL(activationFormUrl)
      url.searchParams.set('from_date', from)
      url.searchParams.set('to_date', to)
      url.searchParams.set('yt0', 'Show')
      const summary = checked(await request(url.toString()))
      if (typeof summary === 'symbol') return summary
      // The operator summary may be paged; its Total row can sit on a later page (review I3). No Total anywhere is a
      // layout change, never "nothing to read" — that would let a whole-month pass store nothing and report OK.
      let totalLink = findTotalLink(summary)
      let summaryPage = summary
      for (let hop = 0; !totalLink && hop < MAX_SUMMARY_PAGES; hop++) {
        const more = nextPageLink(summaryPage)
        if (!more) break
        summaryPage = checked(await request(new URL(more, url).toString()))
        if (typeof summaryPage === 'symbol') return summaryPage
        totalLink = findTotalLink(summaryPage)
      }
      if (!totalLink) throw new SynnefoLayoutError()
      if (!totalLink.href) return { rows: [], total: totalLink.total }
      const rows = []
      let next = new URL(totalLink.href, url).toString()
      for (let page = 0; next && page < MAX_DETAIL_PAGES; page++) {
        const html = checked(await request(next))
        if (typeof html === 'symbol') return html
        const parsed = parseActivationDetails(html)
        rows.push(...parsed.rows)
        next = parsed.next ? new URL(parsed.next, next).toString() : null
      }
      return { rows, total: totalLink.total }
    })
  }

  return { enabled, fetchZonePage, fetchActivePage, fetchDeactivatedMonth, fetchComplaintPage, fetchComplaintRemarks, fetchEnquiryPage, fetchActivationDetails, reset }
}

// One client for the process (it holds the session). Under NODE_ENV=test it is
// built DISABLED so no test can reach the real billing admin; tests inject a
// fake with setSynnefoClientForTests(fake), and null restores the env-built one.
const IS_TEST = process.env.NODE_ENV === 'test'
const build = () =>
  createSynnefoClient({
    baseUrl: IS_TEST ? '' : env.synnefo.url,
    username: IS_TEST ? '' : env.synnefo.username,
    password: IS_TEST ? '' : env.synnefo.password,
  })
let current = build()

/** The process-wide Synnefo client. */
export const getSynnefoClient = () => current
/** Swap the singleton in tests; null restores the one built from env. */
export function setSynnefoClientForTests(client) {
  current = client ?? build()
}
