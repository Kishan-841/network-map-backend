import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { createSynnefoClient, getSynnefoClient, setSynnefoClientForTests } from '../src/lib/synnefo/client.js'
import { SynnefoLoginError, SynnefoRequestError } from '../src/lib/synnefo/errors.js'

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
