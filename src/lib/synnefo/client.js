/**
 * Session-holding HTTP client for the Synnefo billing admin (a Yii 1 app with
 * no API). It logs in with the bot account, finds the customer grid, and
 * fetches one grid page at a time for a zone. Thrown errors carry fixed
 * messages only: never HTML, cookies, the CSRF token or the password.
 */
import { env } from '../../config/env.js'
import { SynnefoLayoutError, SynnefoLoginError, SynnefoRequestError } from './errors.js'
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

const realSleep = (ms) => new Promise((r) => setTimeout(r, ms))

/**
 * Builds a Synnefo client. `enabled` is false unless url, username and
 * password are all set. Requests start at least `minGapMs` apart.
 * @param {{ baseUrl?: string, username?: string, password?: string, fetchImpl?: typeof fetch,
 *   minGapMs?: number, timeoutMs?: number, sleep?: (ms: number) => Promise<void>, now?: () => number }} opts
 */
export function createSynnefoClient({
  baseUrl, username, password, fetchImpl = fetch, minGapMs = 500, timeoutMs = 30000,
  sleep = realSleep, now = Date.now,
} = {}) {
  const base = (baseUrl ?? '').replace(/\/+$/, '')
  const enabled = Boolean(base && username && password)

  let jar = new Map()
  let gridUrl = null
  let dashboard = null
  let chain = Promise.resolve()
  let lastStart = null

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

  // Runs `task` after every earlier request, `minGapMs` after the previous start.
  function queued(task) {
    const run = chain.then(async () => {
      if (lastStart != null) {
        const wait = minGapMs - (now() - lastStart)
        if (wait > 0) await sleep(wait)
      }
      lastStart = now()
      return task()
    })
    chain = run.catch(() => {})
    return run
  }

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
  async function request(url, method = 'GET', body) {
    let target = url
    let verb = method
    let payload = body
    for (let hop = 0; hop <= MAX_HOPS; hop++) {
      const out = await queued(() => once(target, verb, payload))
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

  function pageUrl(zoneName, page) {
    const url = new URL(gridUrl, `${base}/`)
    for (const f of FILTERS) url.searchParams.append(`Userdetails[${f}]`, f === 'zone' ? zoneName : '')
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

  return { enabled, fetchZonePage, reset }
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
