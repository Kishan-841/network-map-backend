/**
 * Reads attendance from the HRMS with a view-only login (spec 2026-12-29-hrms-attendance-design).
 *
 * SAFETY: it only ever requests two pages, the login and the leave/attendance calendar, and on the calendar only the
 * "show this person" postback. Every date on that page can also open a leave application — never requested.
 * Requests run one after another. Errors carry fixed messages: never the login, cookies or page content.
 */
import { env } from '../../config/env.js'
import { HrmsLayoutError, HrmsLoginError, HrmsRequestError, HrmsSessionError } from './errors.js'
import { calendarFields, encodePassword, isCalendarPage, isLoginPage, parseDays, parseLoginForm, parsePeople, parseShown } from './parse.js'

const LOGIN = '/EasyPay/view/loginmain.aspx'
/** Where a signed-in browser opens the calendar from; without it as Referer the HRMS answers "InvalidAccess". */
const HOME = '/EasyPay/view/mdimain.aspx'
const CALENDAR = '/EasyPay/view/Preview_CalendarView.aspx'
const MAX_HOPS = 8
const realSleep = (ms) => new Promise((r) => setTimeout(r, ms))

export function createHrmsClient({ url, company, username, password, fetchImpl = fetch, minGapMs = 100, timeoutMs = 30_000, sleep = realSleep, now = () => new Date() } = {}) {
  const enabled = !!(url && company && username && password)
  const origin = url ? new URL(url).origin : null
  let jar = new Map()

  async function go(path, form) {
    let target = new URL(path, origin).toString()
    let body = form ? new URLSearchParams(form).toString() : undefined
    for (let hop = 0; hop < MAX_HOPS; hop++) {
      // The session cookie (and once, the login) never leaves the HRMS.
      if (new URL(target).origin !== origin) throw new HrmsRequestError()
      let res
      let html
      try {
        res = await fetchImpl(target, {
          method: body ? 'POST' : 'GET',
          body,
          redirect: 'manual',
          signal: AbortSignal.timeout(timeoutMs),
          headers: {
            'User-Agent': 'Mozilla/5.0',
            Referer: `${origin}${HOME}`,
            Cookie: [...jar].map(([k, v]) => `${k}=${v}`).join('; '),
            ...(body && { 'Content-Type': 'application/x-www-form-urlencoded' }),
          },
        })
        html = await res.text()
      } catch {
        throw new HrmsRequestError()
      }
      for (const c of res.headers.getSetCookie()) {
        const pair = c.split(';')[0]
        const i = pair.indexOf('=')
        if (i > 0) jar.set(pair.slice(0, i), pair.slice(i + 1))
      }
      const next = res.status >= 300 && res.status < 400 ? res.headers.get('location') : null
      if (next) {
        target = new URL(next, target).toString()
        body = undefined
        continue
      }
      if (!res.ok) throw new HrmsRequestError()
      return html
    }
    throw new HrmsRequestError()
  }

  async function login() {
    jar = new Map()
    const query = new URLSearchParams({ 1: '1', key: '', mod: 'EP', code: company })
    const start = await go(`${LOGIN}?${query}`)
    const { action, fields } = parseLoginForm(start)
    const html = await go(new URL(action, `${origin}${LOGIN}`).toString(), {
      ...fields,
      __EVENTTARGET: 'btnLoginSubmit',
      __EVENTARGUMENT: '',
      txtCompanyCode: company,
      txtLoginUsername: username,
      hdnPwd: encodePassword(password),
    })
    if (isLoginPage(html)) throw new HrmsLoginError()
  }

  /** The calendar as it opens. Signs in when there is no session, or it ended. */
  async function calendarPage() {
    if (jar.size) {
      const html = await go(CALENDAR)
      if (isCalendarPage(html)) return html
    }
    await login()
    const html = await go(CALENDAR)
    if (!isCalendarPage(html)) throw new HrmsLayoutError()
    return html
  }

  /**
   * One pass over the calendar: { people, read(code, month) }.
   * Every read starts from the SAME fresh page: a reply remembers the last person's month (someone who left shows
   * their last month), and reusing it moved the next people into other months (29 Dec 2026).
   */
  async function open() {
    if (!enabled) throw new HrmsLoginError()
    let base = await calendarPage()
    let people = parsePeople(base)
    let reopened = false

    async function show(person, month) {
      const today = new Date(now().getTime() + 5.5 * 3600_000).toISOString().slice(0, 10)
      const [y, m, d] = (month === today.slice(0, 7) ? today : `${month}-15`).split('-').map(Number)
      const html = await go(CALENDAR, {
        ...calendarFields(base),
        __EVENTTARGET: 'rcbEmployee',
        __EVENTARGUMENT: JSON.stringify({ Command: 'Select', Index: person.index }),
        rcbEmployee: person.label,
        rcbEmployee_ClientState: JSON.stringify({ logEntries: [], value: person.value, text: person.label, enabled: true, checkedIndices: [], checkedItemsTextOverflows: false }),
        calSchedule_SD: '[]',
        calSchedule_AD: JSON.stringify([[2020, 1, 1], [9999, 12, 31], [y, m, d]]),
        hdnMonthStartDate: `${month}-01`,
      })
      if (!isCalendarPage(html)) throw new HrmsSessionError()
      return html
    }

    return {
      people: () => people,
      /** That person's month: { leftOn, days }, or null when the page answered with someone or some month else. */
      async read(code, month) {
        const find = () => people.find((p) => p.code === code)
        if (!find()) return null
        await sleep(minGapMs)
        let html
        try {
          html = await show(find(), month)
        } catch (err) {
          // Signed out in the middle of a pass: sign in again, once.
          if (!(err instanceof HrmsSessionError) || reopened) throw err
          reopened = true
          base = await calendarPage()
          people = parsePeople(base)
          if (!find()) return null
          html = await show(find(), month)
        }
        const shown = parseShown(html)
        if (shown.label !== find().label) return null
        if (!shown.leftOn && shown.month !== month) return null
        return { leftOn: shown.leftOn, days: parseDays(html).filter((d) => d.date.startsWith(month)) }
      },
    }
  }

  return { enabled, open }
}

let shared
/** The app's one client (one HRMS session). Off in tests, so a test run can never sign in to the real HRMS. */
export const getHrmsClient = () => (shared ??= createHrmsClient(process.env.NODE_ENV === 'test' ? {} : env.hrms))
