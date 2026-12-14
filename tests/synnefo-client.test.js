import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { createRequestQueue, createSynnefoClient, getSynnefoClient, setSynnefoClientForTests } from '../src/lib/synnefo/client.js'
import { SynnefoLayoutError, SynnefoLoginError, SynnefoRequestError } from '../src/lib/synnefo/errors.js'

const fx = (n) => readFileSync(new URL(`./fixtures/synnefo/${n}`, import.meta.url), 'utf8')
const BASE = 'https://synnefo.test'
const PASSWORD = 'S3cretPw!'

function res(body, { status = 200, cookie, location } = {}) {
  const headers = new Headers()
  if (cookie) headers.append('set-cookie', cookie)
  if (location) headers.append('location', location)
  return new Response(body, { status, headers })
}

function fake(queue) {
  const calls = []
  const fetchImpl = async (url, init = {}) => {
    calls.push({ url: String(url), method: init.method ?? 'GET', headers: init.headers ?? {}, body: init.body })
    const next = queue.shift()
    if (!next) throw new Error('queue empty')
    return typeof next === 'function' ? next(init) : next
  }
  return { fetchImpl, calls }
}

const loginSeq = () => [
  res(fx('login.html'), { cookie: 'PHPSESSID=abc123; path=/' }),
  res('', { status: 302, location: '/dash' }),
  res(fx('dashboard.html')),
  res(fx('grid-other-layout.html')),
  res(fx('grid-page1.html')),
]

const make = (queue, extra = {}) => {
  const f = fake(queue)
  const client = createSynnefoClient({
    baseUrl: BASE, username: 'bot', password: PASSWORD, fetchImpl: f.fetchImpl,
    minGapMs: 0, sleep: async () => {}, ...extra,
  })
  return { client, ...f }
}

describe('synnefo client', () => {
  it('fetchActivePage: every zone, status filter 1 (Active — the text is ignored by Synnefo)', async () => {
    const { client, calls } = make([...loginSeq(), res(fx('grid-last.html'))])
    const page = await client.fetchActivePage({ page: 3 })
    expect(page.rows.length).toBeGreaterThan(0)
    const last = calls.at(-1)
    expect(last.url).toContain('Userdetails%5Bzone%5D=&')
    expect(last.url).toContain('Userdetails%5Bstatus%5D=1&')
    expect(last.url).toContain('Userdetails_page=3')
  })

  it('logs in, discovers the grid with Mobile No, fetches page 2', async () => {
    const { client, calls } = make([...loginSeq(), res(fx('grid-last.html'))])
    const page = await client.fetchZonePage({ zoneName: 'MORYA INTERNET', page: 2 })
    expect(page.rows.length).toBeGreaterThan(0)
    const post = calls.find((c) => c.method === 'POST')
    expect(post.url).toBe(`${BASE}/LOGINPATH`)
    expect(String(post.body)).toContain('LoginForm%5Busername%5D')
    expect(String(post.body)).toContain('csrf_token=TOKEN123')
    const last = calls.at(-1)
    expect(last.url.startsWith(`${BASE}/ENC2?`)).toBe(true)
    expect(last.url).toContain('Userdetails%5Bzone%5D=MORYA+INTERNET')
    expect(last.url).toContain('Userdetails%5Bstatus%5D=&')
    expect(last.url).not.toContain('zone_name')
    expect(last.url).toContain('Userdetails_sort=user')
    expect(last.url).toContain('Userdetails_page=2')
    expect(last.headers.Cookie).toContain('PHPSESSID=abc123')
  })

  it('reuses the session for the next page', async () => {
    const { client, calls } = make([...loginSeq(), res(fx('grid-page1.html')), res(fx('grid-last.html'))])
    await client.fetchZonePage({ zoneName: 'Z', page: 1 })
    const before = calls.length
    await client.fetchZonePage({ zoneName: 'Z', page: 2 })
    expect(calls.length - before).toBe(1)
  })

  it('relogs once when a page returns the login page', async () => {
    const { client, calls } = make([
      ...loginSeq(), res(fx('login.html')),
      ...loginSeq(), res(fx('grid-last.html')),
    ])
    const page = await client.fetchZonePage({ zoneName: 'Z', page: 1 })
    expect(page.rows.length).toBeGreaterThan(0)
    expect(calls.filter((c) => c.method === 'POST').length).toBe(2)
  })

  it('login failure throws without retrying', async () => {
    const { client, calls } = make([
      res(fx('login.html'), { cookie: 'PHPSESSID=abc123; path=/' }),
      res('', { status: 302, location: '/LOGINPATH' }),
      res(fx('login.html')),
    ])
    await expect(client.fetchZonePage({ zoneName: 'Z', page: 1 })).rejects.toBeInstanceOf(SynnefoLoginError)
    expect(calls.filter((c) => c.method === 'POST').length).toBe(1)
  })

  it('5xx throws SynnefoRequestError with a data-free message', async () => {
    const { client } = make([res(fx('login.html'), { cookie: 'PHPSESSID=abc123' }), res('boom', { status: 500 })])
    const err = await client.fetchZonePage({ zoneName: 'Z', page: 1 }).catch((e) => e)
    expect(err).toBeInstanceOf(SynnefoRequestError)
    expect(err.message).not.toContain('PHPSESSID')
    expect(err.message).not.toContain(PASSWORD)
  })

  it('timeout throws SynnefoRequestError', async () => {
    const hang = (init) => new Promise((_, rej) => init.signal.addEventListener('abort', () => rej(new Error('aborted PHPSESSID'))))
    const { client } = make([hang], { timeoutMs: 10 })
    const err = await client.fetchZonePage({ zoneName: 'Z', page: 1 }).catch((e) => e)
    expect(err).toBeInstanceOf(SynnefoRequestError)
    expect(err.message).not.toContain('PHPSESSID')
  })

  it('spaces requests by minGapMs', async () => {
    const waits = []
    const { client } = make([...loginSeq(), res(fx('grid-page1.html'))], { minGapMs: 500, sleep: async (ms) => { waits.push(ms) }, now: () => 1000 })
    await client.fetchZonePage({ zoneName: 'Z', page: 1 })
    expect(waits.length).toBeGreaterThan(0)
    expect(waits.every((w) => w >= 500)).toBe(true)
  })

  it('two concurrent calls on a cold client log in once', async () => {
    const { client, calls } = make([...loginSeq(), res(fx('grid-page1.html')), res(fx('grid-last.html'))])
    const [a, b] = await Promise.all([
      client.fetchZonePage({ zoneName: 'Z', page: 1 }),
      client.fetchZonePage({ zoneName: 'Z', page: 2 }),
    ])
    expect(a.rows.length).toBeGreaterThan(0)
    expect(b.rows.length).toBeGreaterThan(0)
    expect(calls.filter((c) => c.method === 'POST').length).toBe(1)
  })

  it('appends to a grid URL that already has a query string', async () => {
    const dash = fx('dashboard.html').replaceAll('/ENC2', '/index.php?r=userdetails/admin')
    const { client, calls } = make([
      res(fx('login.html'), { cookie: 'PHPSESSID=abc123; path=/' }),
      res('', { status: 302, location: '/dash' }),
      res(dash),
      res(fx('grid-other-layout.html')),
      res(fx('grid-page1.html')),
      res(fx('grid-last.html')),
    ])
    await client.fetchZonePage({ zoneName: 'Z', page: 2 })
    const u = calls.at(-1).url
    expect(u.startsWith(`${BASE}/index.php?r=userdetails%2Fadmin&Userdetails%5Busers_name%5D=`)).toBe(true)
    expect(u.split('?').length).toBe(2)
    expect(u).toContain('Userdetails_page=2')
  })

  it('refuses a cross-origin redirect', async () => {
    const { client } = make([res('', { status: 302, location: 'https://evil.test/' })])
    await expect(client.fetchZonePage({ zoneName: 'Z', page: 1 })).rejects.toBeInstanceOf(SynnefoRequestError)
  })

  it('enabled is false when any credential is missing', () => {
    expect(createSynnefoClient({ baseUrl: BASE, username: 'u', password: '' }).enabled).toBe(false)
    expect(createSynnefoClient({ baseUrl: '', username: 'u', password: 'p' }).enabled).toBe(false)
    expect(createSynnefoClient({ baseUrl: BASE, password: 'p' }).enabled).toBe(false)
    expect(createSynnefoClient({ baseUrl: BASE, username: 'u', password: 'p' }).enabled).toBe(true)
  })

  it('singleton is disabled under test and swappable', () => {
    expect(getSynnefoClient().enabled).toBe(false)
    const f = { enabled: true }
    setSynnefoClientForTests(f)
    expect(getSynnefoClient()).toBe(f)
    setSynnefoClientForTests(null)
    expect(getSynnefoClient().enabled).toBe(false)
  })
})

describe('synnefo client — complaints', () => {
  // After login: discover the complaints grid from the dashboard's "Manage All Complaints" link.
  const complaintsDiscovery = () => [res(fx('complaints-grid.html'))]

  it('finds the complaints grid from the menu and fetches a filtered, sorted page', async () => {
    const { client, calls } = make([...loginSeq(), ...complaintsDiscovery(), res(fx('complaints-grid.html'))])
    const page = await client.fetchComplaintPage({ filters: { status: 'PENDING' }, sort: 'modified', page: 2 })
    expect(page.rows).toHaveLength(3)
    expect(page.total).toBe(120213)
    expect(calls.some((c) => c.url === `${BASE}/CMP-ALL`)).toBe(true)
    const last = calls.at(-1).url
    expect(last.startsWith(`${BASE}/CMP-ALL?`)).toBe(true)
    expect(last).toContain('Complaint%5Bcomplaint_status%5D=1')
    expect(last).toContain('Complaint_sort=modified_on.desc')
    expect(last).toContain('Complaint_page=2')
  })

  it('maps every allowed filter to its Synnefo field', async () => {
    const { client, calls } = make([...loginSeq(), ...complaintsDiscovery(), res(fx('complaints-grid.html'))])
    await client.fetchComplaintPage({
      filters: { complaintNo: 'COMP1', status: 'WAITING_CUSTOMER', raisedOn: '2026-10-26', modifiedOn: '2026-10', username: 'u1' },
    })
    const last = calls.at(-1).url
    for (const part of [
      'Complaint%5Bcomplaint_no%5D=COMP1',
      'Complaint%5Bcomplaint_status%5D=4',
      'Complaint%5Bcomplaint_date%5D=2026-10-26',
      'Complaint%5Bmodified_on%5D=2026-10',
      'Complaint%5Busername%5D=u1',
    ]) expect(last).toContain(part)
  })

  it('refuses an unknown filter, sort or status before making any request', async () => {
    const { client, calls } = make([])
    await expect(client.fetchComplaintPage({ filters: { zone_name: 'X' } })).rejects.toBeInstanceOf(TypeError)
    await expect(client.fetchComplaintPage({ sort: 'complaint_desc' })).rejects.toBeInstanceOf(TypeError)
    await expect(client.fetchComplaintPage({ filters: { status: 'DELETED' } })).rejects.toBeInstanceOf(TypeError)
    expect(calls).toHaveLength(0)
  })

  it('reuses the discovered complaints grid for the next page', async () => {
    const { client, calls } = make([...loginSeq(), ...complaintsDiscovery(), res(fx('complaints-grid.html')), res(fx('complaints-grid.html'))])
    await client.fetchComplaintPage({ page: 1 })
    const before = calls.length
    await client.fetchComplaintPage({ page: 2 })
    expect(calls.length - before).toBe(1)
  })

  it('fetches remarks through the complaint-number link and never touches an action link', async () => {
    const { client, calls } = make([
      ...loginSeq(), ...complaintsDiscovery(),
      res(fx('complaints-grid.html')), // grid filtered by complaint no
      res(fx('complaint-view.html')),
    ])
    const r = await client.fetchComplaintRemarks('COMP26102600000001')
    expect(r.found).toBe(true)
    expect(r.remarks[0].kind).toBe('Complain Register')
    const urls = calls.map((c) => c.url)
    expect(urls.at(-2)).toContain('Complaint%5Bcomplaint_no%5D=COMP26102600000001')
    expect(urls.at(-1)).toBe(`${BASE}/VIEW-COMP26102600000001`)
    expect(urls.some((u) => /OP-|H-|FORCECLOSE|CLOSE|RESOLVE|UPDATE|REMARK|PDF/.test(u))).toBe(false)
  })

  it('reports not found without opening any page when the complaint is not in the grid', async () => {
    const { client, calls } = make([...loginSeq(), ...complaintsDiscovery(), res(fx('complaints-grid-empty.html'))])
    expect(await client.fetchComplaintRemarks('COMP00000000000000')).toEqual({ found: false, remarks: [] })
    expect(calls.at(-1).url).toContain('Complaint%5Bcomplaint_no%5D=COMP00000000000000')
  })

  it('relogs once when the complaints page returns the login page', async () => {
    const { client, calls } = make([
      ...loginSeq(), ...complaintsDiscovery(), res(fx('login.html')),
      ...loginSeq(), ...complaintsDiscovery(), res(fx('complaints-grid.html')),
    ])
    const page = await client.fetchComplaintPage({ page: 1 })
    expect(page.rows).toHaveLength(3)
    expect(calls.filter((c) => c.method === 'POST').length).toBe(2)
  })

  it('throws a layout error when no menu link leads to a complaints grid', async () => {
    const dash = fx('dashboard.html').replaceAll('/CMP-ALL', '/NOT-COMPLAINTS')
    const { client } = make([
      res(fx('login.html'), { cookie: 'PHPSESSID=abc123; path=/' }),
      res('', { status: 302, location: '/dash' }),
      res(dash),
      res(fx('grid-other-layout.html')),
      res(fx('grid-page1.html')),
      res(fx('grid-page1.html')), // /NOT-COMPLAINTS: a customer grid, not complaints
    ])
    await expect(client.fetchComplaintPage({ page: 1 })).rejects.toBeInstanceOf(SynnefoLayoutError)
  })
})

describe('synnefo client — enquiries (2 Dec 2026)', () => {
  const H = ['Sr.no', 'Inquiry No.', 'Customer Name', 'Mobile No', 'Zone', 'Comment', 'Current status', 'Sub Category', 'Created On']
  const grid = (no = 'ENQ-1') =>
    `<div id="crminquiry-grid"><div class="summary">Displaying 1-1 of 1 result.</div><table><thead><tr>${H.map((h) => `<th>${h}</th>`).join('')}</tr></thead>` +
    `<tbody><tr>${['1', no, 'A', '9', 'Z', 'x: 02-12-2026 10:00:00', 'New Inquiry', '--', '02-12-2026 09:00:00'].map((c) => `<td>${c}</td>`).join('')}</tr></tbody></table></div>`

  it('finds "Enquiry Management" on the dashboard and asks one stage, one page', async () => {
    const { client, calls } = make([...loginSeq(), res(grid()), res(grid('ENQ-2'))])
    const page = await client.fetchEnquiryPage({ stage: 14, page: 3 })
    expect(page.rows.map((r) => r.externalNo)).toEqual(['ENQ-2'])
    const last = calls.at(-1).url
    expect(last.startsWith(`${BASE}/ENQ-ALL?`)).toBe(true)
    expect(last).toContain('Crminquiry%5Bcurrent_status%5D=14')
    expect(last).toContain('Crminquiry_page=3')
  })
  it('only the open stages may be asked for', async () => {
    const { client, calls } = make([])
    await expect(client.fetchEnquiryPage({ stage: 13, page: 1 })).rejects.toBeInstanceOf(TypeError)
    expect(calls).toHaveLength(0)
  })
  it('an expired session logs in again once', async () => {
    const { client } = make([...loginSeq(), res(grid()), res(fx('login.html')), ...loginSeq(), res(grid()), res(grid('ENQ-9'))]) // re-login also re-finds the grid
    expect((await client.fetchEnquiryPage({ stage: 0, page: 1 })).rows[0].externalNo).toBe('ENQ-9')
  })
})

describe('synnefo client — faster complaint pages (audit, 1 Dec 2026)', () => {
  const complaintsDiscovery = () => [res(fx('complaints-grid.html'))]

  it('remarks of a complaint already seen in a grid page this session: one request (its own page)', async () => {
    const { client, calls } = make([...loginSeq(), ...complaintsDiscovery(), res(fx('complaints-grid.html')), res(fx('complaint-view.html'))])
    await client.fetchComplaintPage({ page: 1 }) // the poller reads the grid, links are remembered
    const before = calls.length
    const r = await client.fetchComplaintRemarks('COMP26102600000001')
    expect(r.found).toBe(true)
    expect(calls.length - before).toBe(1)
    expect(calls.at(-1).url).toBe(`${BASE}/VIEW-COMP26102600000001`)
  })

  it('the request queue: urgent tasks go before waiting normal ones, one at a time, with the gap', async () => {
    const t = { now: 0 }
    const waits = []
    const q = createRequestQueue({ minGapMs: 500, now: () => t.now, sleep: async (ms) => { waits.push(ms); t.now += ms } })
    let release
    const hold = new Promise((r) => (release = r))
    const order = []
    const a = q.run(async () => { order.push('A'); await hold })
    const b = q.run(async () => order.push('B'))
    const c = q.run(async () => order.push('urgent'), { urgent: true })
    release()
    await Promise.all([a, b, c])
    expect(order).toEqual(['A', 'urgent', 'B'])
    expect(waits.every((w) => w <= 500)).toBe(true)
  })
  it('the request queue: a failing task does not stop the next', async () => {
    const q = createRequestQueue({ minGapMs: 0 })
    await expect(q.run(async () => { throw new Error('boom') })).rejects.toThrow('boom')
    expect(await q.run(async () => 7)).toBe(7)
  })
})

// ── Activation report (9 Dec 2026, spec 2026-12-09-sales-activation-dashboard §3, §6.2) ──
describe('synnefo client — activation details', () => {
  const HEAD = ['Sr.no', 'Operator Name', 'Username', 'Zone', 'Name', 'Contact No.', 'Plan Name', 'Pin Sellingprice', 'Plan Price',
    'SGST', 'CGST', 'Sales Person', 'Plan Activation Date', 'Plan Expiry Date', 'Activated By', 'User Added By', 'Product Name',
    'Serial Number', 'Security Deposit']
  const dashboard = () => fx('dashboard.html').replace(/<\/body>/i, '<a href="/REPORT">Renewal/Activation Report</a></body>')
  const reportPage = () => '<a class="btnloadingimageloading" href="/TAB-REN">Users Renewal</a><a class="btnloadingimageloading" href="/TAB-ACT">Users Activation</a>'
  const tabPage = () => '<form id="yw0" action="/RANGE" method="get"><input name="from_date"/></form>'
  const summary = (total) => `<table><thead><tr><th>Sr.no</th><th>User Type</th><th>Operator Name</th><th>Activation Count</th><th>Lead Activation Count</th></tr></thead>
    <tbody><tr><td></td><td></td><td></td><td>Total = ${total ? `<a href="/TOTAL">${total}</a>` : '0'}</td><td>Total = 0</td></tr></tbody></table>`
  const detail = (users, next) => `<table><thead><tr>${HEAD.map((h) => `<th>${h}</th>`).join('')}</tr></thead><tbody>${users
    .map((u) => `<tr>${HEAD.map((h) => `<td>${h === 'Username' ? u : h === 'Plan Activation Date' ? '01-11-2026 10:00:00' : h === 'Plan Price' ? '100.00' : ''}</td>`).join('')}</tr>`)
    .join('')}</tbody></table><ul>${next ? `<li class="next"><a href="${next}">Next</a></li>` : '<li class="next hidden"><a href="#">Next</a></li>'}</ul>`
  const login = () => [
    res(fx('login.html'), { cookie: 'PHPSESSID=abc123; path=/' }),
    res('', { status: 302, location: '/dash' }),
    res(dashboard()),
    res(fx('grid-other-layout.html')),
    res(fx('grid-page1.html')),
  ]
  const discover = () => [res(reportPage()), res(tabPage())]

  it('walks report → Users Activation → range → Total → every detail page', async () => {
    const { client, calls } = make([...login(), ...discover(), res(summary(3)), res(detail(['a', 'b'], '/TOTAL?p=2')), res(detail(['c']))])
    const out = await client.fetchActivationDetails({ from: '2026-11-01', to: '2026-11-30' })
    expect(out.total).toBe(3)
    expect(out.rows.map((r) => r.username)).toEqual(['a', 'b', 'c'])
    const range = calls.find((c) => c.url.startsWith(`${BASE}/RANGE?`))
    expect(range.url).toContain('from_date=2026-11-01')
    expect(range.url).toContain('to_date=2026-11-30')
    expect(range.url).toContain('yt0=Show')
    expect(calls.at(-1).url).toBe(`${BASE}/TOTAL?p=2`)
  })

  it('a zero total asks for no detail page', async () => {
    const { client, calls } = make([...login(), ...discover(), res(summary(0))])
    expect(await client.fetchActivationDetails({ from: '2026-12-09', to: '2026-12-09' })).toEqual({ rows: [], total: 0 })
    expect(calls.at(-1).url.startsWith(`${BASE}/RANGE?`)).toBe(true)
  })

  it('a summary paged by operator: follows it to the page with the Total (review I3)', async () => {
    const page1 = `<table><thead><tr><th>Sr.no</th><th>Operator Name</th><th>Activation Count</th></tr></thead><tbody><tr><td>1</td><td>OP</td><td><a href="/op">2</a></td></tr></tbody></table>
      <ul><li class="next"><a href="/RANGE?page=2">Next</a></li></ul>`
    const { client, calls } = make([...login(), ...discover(), res(page1), res(summary(1)), res(detail(['q']))])
    const out = await client.fetchActivationDetails({ from: '2026-11-01', to: '2026-11-30' })
    expect(out).toMatchObject({ total: 1 })
    expect(out.rows.map((r) => r.username)).toEqual(['q'])
    expect(calls.some((c) => c.url === `${BASE}/RANGE?page=2`)).toBe(true)
  })

  it('no Total row anywhere is a layout error, never "nothing to read" (review I3)', async () => {
    const noTotal = `<table><thead><tr><th>Sr.no</th><th>Operator Name</th><th>Activation Count</th></tr></thead><tbody><tr><td>1</td><td>OP</td><td><a href="/op">2</a></td></tr></tbody></table>`
    const { client } = make([...login(), ...discover(), res(noTotal)])
    await expect(client.fetchActivationDetails({ from: '2026-11-01', to: '2026-11-30' })).rejects.toBeInstanceOf(SynnefoLayoutError)
  })

  it('reuses the discovered form for the next range', async () => {
    const { client, calls } = make([...login(), ...discover(), res(summary(0)), res(summary(0))])
    await client.fetchActivationDetails({ from: '2026-12-08', to: '2026-12-09' })
    const before = calls.length
    await client.fetchActivationDetails({ from: '2026-12-01', to: '2026-12-09' })
    expect(calls.length - before).toBe(1)
  })

  it('rejects bad dates without any request', async () => {
    const { client, calls } = make([])
    await expect(client.fetchActivationDetails({ from: '2026-13-01', to: '2026-12-01' })).rejects.toBeInstanceOf(TypeError)
    await expect(client.fetchActivationDetails({ from: '2026-12-09', to: '2026-12-01' })).rejects.toBeInstanceOf(TypeError)
    await expect(client.fetchActivationDetails({ from: '2026-12-01' })).rejects.toBeInstanceOf(TypeError)
    expect(calls).toHaveLength(0)
  })

  it('logs in again once when the session expired mid-walk', async () => {
    const { client } = make([
      ...login(), ...discover(), res(summary(0)),
      res(fx('login.html')), // the next range answers with the login page
      ...login(), ...discover(), res(summary(1)), res(detail(['z'])),
    ])
    await client.fetchActivationDetails({ from: '2026-12-09', to: '2026-12-09' })
    const out = await client.fetchActivationDetails({ from: '2026-12-09', to: '2026-12-09' })
    expect(out.rows.map((r) => r.username)).toEqual(['z'])
  })

  it('still on the login page after logging in again → SynnefoLoginError', async () => {
    const { client } = make([...login(), ...discover(), res(fx('login.html')), ...login(), ...discover(), res(fx('login.html'))])
    await expect(client.fetchActivationDetails({ from: '2026-12-09', to: '2026-12-09' })).rejects.toBeInstanceOf(SynnefoLoginError)
  })

  it('never follows a link to another site (the session cookie must not leave Synnefo)', async () => {
    const offSite = `<table><thead><tr><th>Activation Count</th></tr></thead><tbody><tr><td>Total = <a href="https://evil.test/steal">3</a></td></tr></tbody></table>`
    const { client, calls } = make([...login(), ...discover(), res(offSite), res('should not be fetched')])
    await expect(client.fetchActivationDetails({ from: '2026-12-09', to: '2026-12-09' })).rejects.toBeInstanceOf(SynnefoRequestError)
    expect(calls.some((c) => c.url.startsWith('https://evil.test'))).toBe(false)
  })

  it('a report without the Users Activation tab is a layout error', async () => {
    const { client } = make([...login(), res('<a href="/X">Users Renewal</a>')])
    await expect(client.fetchActivationDetails({ from: '2026-12-09', to: '2026-12-09' })).rejects.toBeInstanceOf(SynnefoLayoutError)
  })
})
