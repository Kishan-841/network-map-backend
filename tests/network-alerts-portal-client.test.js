import { describe, it, expect } from 'vitest'
import { createPortalClient, PortalError } from '../src/lib/network-alerts/portal-client.js'

// The OLT portal, read-only (spec 2026-12-04-olt-network-alerts-design): login + GET only.
const URL_ = 'https://portal.test/api'
const json = (status, body) => ({ ok: status >= 200 && status < 300, status, json: async () => body, headers: new Map() })

function fakeFetch(routes) {
  const calls = []
  const impl = async (url, opts = {}) => {
    calls.push({ url, method: opts.method ?? 'GET', headers: opts.headers ?? {}, body: opts.body })
    const next = routes.shift()
    if (!next) throw new Error(`unexpected call ${url}`)
    return typeof next === 'function' ? next(url, opts) : next
  }
  return { impl, calls }
}
const client = (routes) => {
  const f = fakeFetch(routes)
  return { c: createPortalClient({ url: URL_, username: 'viewer', password: 'p%ss~', fetchImpl: f.impl }), calls: f.calls }
}
const LOGIN = json(200, { access_token: 'tok1', token_type: 'bearer' })

describe('OLT portal client', () => {
  it('logs in once with a form post, then sends Bearer on GETs', async () => {
    const { c, calls } = client([LOGIN, json(200, []), json(200, [])])
    await c.listIncidents('open')
    await c.listIncidents('open')
    expect(calls.filter((x) => x.url.endsWith('/auth/login'))).toHaveLength(1)
    const login = calls[0]
    expect(login.method).toBe('POST')
    expect(login.headers['Content-Type']).toBe('application/x-www-form-urlencoded')
    expect(String(login.body)).toBe('username=viewer&password=p%25ss%7E')
    expect(calls[1].headers.Authorization).toBe('Bearer tok1')
  })

  it('logs in again once on 401, then gives up', async () => {
    const { c, calls } = client([LOGIN, json(401, {}), json(200, { access_token: 'tok2' }), json(200, [{ id: 1 }])])
    expect(await c.listIncidents('open')).toEqual([{ id: 1 }])
    expect(calls[3].headers.Authorization).toBe('Bearer tok2')

    const again = client([LOGIN, json(401, {}), LOGIN, json(401, {})])
    await expect(again.c.listIncidents('open')).rejects.toBeInstanceOf(PortalError)
  })

  it('GET incidents uses state and asks for up to 500 (the portal sends only 100 unless asked)', async () => {
    const { c, calls } = client([LOGIN, json(200, [])])
    await c.listIncidents('resolved')
    expect(calls[1].url).toBe(`${URL_}/incidents?state=resolved&limit=500`)
  })

  it('a 200 answer that is not a list is a PortalError, not an empty list', async () => {
    const { c } = client([LOGIN, json(200, { detail: 'maintenance' })])
    await expect(c.listIncidents('open')).rejects.toBeInstanceOf(PortalError)
  })

  it('listOlts keeps only id, name, mgmt ip', async () => {
    const { c } = client([LOGIN, json(200, [{ id: 1, name: 'A', mgmt_ip: '1.2.3.4', location: 'secret', cli_port: 22 }])])
    const olts = await c.listOlts()
    expect(olts).toEqual([{ id: 1, name: 'A', mgmtIp: '1.2.3.4' }])
    expect(JSON.stringify(olts)).not.toContain('secret')
  })

  it('disabled without all three settings', async () => {
    const f = fakeFetch([])
    const c = createPortalClient({ url: URL_, username: 'viewer', password: '', fetchImpl: f.impl })
    expect(c.enabled).toBe(false)
    await expect(c.listIncidents('open')).rejects.toBeInstanceOf(PortalError)
    expect(f.calls).toHaveLength(0)
  })

  it('never sends anything but GET after login', async () => {
    const { c, calls } = client([LOGIN, json(200, []), json(200, []), json(200, [])])
    await c.listIncidents('open')
    await c.listIncidents('resolved')
    await c.listOlts()
    expect(calls.slice(1).map((x) => x.method)).toEqual(['GET', 'GET', 'GET'])
  })

  it('a refused login or a non-JSON answer is a PortalError that leaks neither password nor body', async () => {
    const bad = client([json(401, { detail: 'Bad credentials' })])
    const err = await bad.c.listIncidents('open').catch((e) => e)
    expect(err).toBeInstanceOf(PortalError)
    expect(err.message).not.toContain('p%ss~')
    const html = client([LOGIN, { ok: true, status: 200, json: async () => { throw new SyntaxError('Unexpected token <') }, headers: new Map() }])
    await expect(html.c.listIncidents('open')).rejects.toBeInstanceOf(PortalError)
  })

  // Flapping ONUs / MACs (spec 2026-12-08-olt-flapping-design): the portal page's own call.
  it('listFlaps asks /flaps for one type over 24 h', async () => {
    const { c, calls } = client([LOGIN, json(200, [])])
    await c.listFlaps('mac')
    const last = calls.at(-1)
    expect(last.url.endsWith('/flaps?type=mac&hours=24')).toBe(true)
    expect(last.method).toBe('GET')
  })

  it('listFlaps refuses a type other than onu or mac', async () => {
    const { c, calls } = client([LOGIN, json(200, [])])
    await expect(c.listFlaps('x')).rejects.toBeInstanceOf(PortalError)
    expect(calls.some((x) => x.url.includes('/flaps'))).toBe(false)
  })

  it('listFlaps fails on an answer that is not a list', async () => {
    const bad = client([LOGIN, json(200, { message: 'maintenance' })])
    await expect(bad.c.listFlaps('onu')).rejects.toBeInstanceOf(PortalError)
    const ok = client([LOGIN, json(200, { items: [{ onu_id: 1 }] })])
    expect(await ok.c.listFlaps('onu')).toEqual([{ onu_id: 1 }])
  })
})
