import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createHrmsClient } from '../src/lib/hrms/client.js'
import { FAKE_LOGIN, startFakeHrms } from './helpers/fake-hrms.js'

// The HRMS reader against a stand-in that behaves like the live site (29 Dec 2026).
const now = () => new Date('2026-12-29T06:00:00Z')
const people = () => [
  { code: 'T10', name: 'First Person', days: {} },
  { code: '1487', name: "Asha O'Neil (Field)", days: { '2026-12-06': ['In:10:04 AM', 'Out:06:54 PM', 'InOut:P', 'Shift:Broadband'], '2026-12-29': ['In:09:18 AM', 'InOut:ABSHD', 'Reminders:Birthday of Someone'], '2026-11-30': ['InOut:WEO'] } },
  { code: 'ETH29', name: 'Left Person', leftOn: '2025-12-31', days: { '2025-12-30': ['InOut:P'] } },
  { code: '989', name: 'Ravi Kale', days: { '2026-12-06': ['Leave:PL [ACCEPT]'] } },
]
let hrms
const client = (over = {}) => createHrmsClient({ url: hrms.url, ...FAKE_LOGIN, minGapMs: 0, now, ...over })
beforeEach(async () => {
  hrms = await startFakeHrms({ people: people(), today: '2026-12-29' })
})
afterEach(() => hrms.close())

describe('reading the HRMS', () => {
  it('signs in once and lists everyone by employee ID', async () => {
    const book = await client().open()
    expect(book.people().map((p) => [p.code, p.name])).toEqual([['T10', 'First Person'], ['1487', "Asha O'Neil (Field)"], ['ETH29', 'Left Person'], ['989', 'Ravi Kale']])
    expect(hrms.log.logins).toBe(1)
  })
  it("reads a person's month, without other people's birthdays", async () => {
    const book = await client().open()
    const { leftOn, days } = await book.read('1487', '2026-12')
    expect(leftOn).toBe(null)
    expect(days).toHaveLength(31)
    expect(days[5]).toEqual({ date: '2026-12-06', items: ['In:10:04 AM', 'Out:06:54 PM', 'InOut:P', 'Shift:Broadband'] })
    expect(days[28].items).toEqual(['In:09:18 AM', 'InOut:ABSHD'])
    expect((await book.read('1487', '2026-11')).days.find((d) => d.date === '2026-11-30').items).toEqual(['InOut:WEO'])
  })
  it('someone who left does not move the next person into another month', async () => {
    const book = await client().open()
    expect(await book.read('ETH29', '2026-12')).toEqual({ leftOn: '2025-12-31', days: [] })
    expect((await book.read('989', '2026-12')).days.find((d) => d.date === '2026-12-06').items).toEqual(['Leave:PL [ACCEPT]'])
  })
  it("a page showing someone else is refused, not saved under the wrong person's ID", async () => {
    hrms.control.wrongPersonFor = '989'
    const book = await client().open()
    expect(await book.read('989', '2026-12')).toBe(null)
    expect(await book.read('nobody', '2026-12')).toBe(null)
  })
  it('signed out in the middle: signs in again and goes on', async () => {
    const book = await client().open()
    hrms.control.killSessionAfter = 1
    await book.read('1487', '2026-12')
    expect((await book.read('989', '2026-12')).days).toHaveLength(31)
    expect(hrms.log.logins).toBe(2)
  })
  it('a wrong password says so and nothing more', async () => {
    const err = await client({ password: 'secret-typo' }).open().catch((e) => e)
    expect(err.name).toBe('HrmsLoginError')
    expect(err.message).toBe('HRMS login failed')
    expect(hrms.log.logins).toBe(1)
  })
  it('the HRMS being down is its own error', async () => {
    hrms.control.down = true
    expect((await client().open().catch((e) => e)).name).toBe('HrmsRequestError')
  })
  it('only ever touches the login and the calendar', async () => {
    const book = await client().open()
    await book.read('1487', '2026-12')
    expect([...hrms.log.paths].sort()).toEqual(['GET /EasyPay/view/Preview_CalendarView.aspx', 'GET /EasyPay/view/loginmain.aspx', 'GET /EasyPay/view/mdimain.aspx', 'POST /EasyPay/view/Preview_CalendarView.aspx', 'POST /EasyPay/view/loginmain.aspx'])
  })
  it('never follows a redirect to another site', async () => {
    const calls = []
    const fetchImpl = async (url) => {
      calls.push(url)
      return new Response('', { status: 302, headers: { location: 'http://elsewhere.example/' } })
    }
    expect((await client({ fetchImpl }).open().catch((e) => e)).name).toBe('HrmsRequestError')
    expect(calls).toHaveLength(1)
  })
  it('is off without a login', () => {
    expect(createHrmsClient({ url: 'http://x' }).enabled).toBe(false)
  })
})
