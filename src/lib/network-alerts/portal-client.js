import { env } from '../../config/env.js'

/**
 * The OLT portal (olt.gazonindia.com), READ-ONLY (spec docs/superpowers/specs/2026-12-04-olt-network-alerts-design.md).
 * Logs in with a viewer account (form post → bearer token), then sends GET only — never an ack, silence or any write.
 * Our OLT_API_KEY opens only /api/external/v1, which has no incidents (checked 4 Dec 2026), hence the login.
 * The portal's /olts rows carry device passwords in `location`: only id, name and mgmt ip ever leave this file.
 * Errors carry a fixed message — never the password, the token or a response body.
 */
export class PortalError extends Error {
  constructor(message) {
    super(message)
    this.name = 'PortalError'
  }
}

const TIMEOUT_MS = 20_000

export function createPortalClient({ url, username, password, fetchImpl = globalThis.fetch } = {}) {
  const base = String(url ?? '').replace(/\/+$/, '')
  const enabled = Boolean(base && username && password)
  let token = null

  async function call(path, opts) {
    let res
    try {
      res = await fetchImpl(`${base}${path}`, { ...opts, signal: AbortSignal.timeout(TIMEOUT_MS) })
    } catch {
      throw new PortalError('OLT portal not reachable')
    }
    return res
  }

  async function login() {
    const res = await call('/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ username, password }).toString(),
    })
    if (!res.ok) throw new PortalError(`OLT portal login refused (${res.status})`)
    const body = await res.json().catch(() => null)
    if (!body?.access_token) throw new PortalError('OLT portal login gave no token')
    token = body.access_token
  }

  async function get(path) {
    if (!enabled) throw new PortalError('OLT portal not configured')
    for (let attempt = 0; attempt < 2; attempt++) {
      if (!token) await login()
      const res = await call(path, { method: 'GET', headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' } })
      if (res.status === 401) {
        token = null // expired: log in once more, then give up
        continue
      }
      if (!res.ok) throw new PortalError(`OLT portal answered ${res.status} for ${path.split('?')[0]}`)
      try {
        return await res.json()
      } catch {
        throw new PortalError(`OLT portal sent no JSON for ${path.split('?')[0]}`)
      }
    }
    throw new PortalError('OLT portal refused the login token')
  }

  // A 200 that isn't a list (maintenance page, a changed API) must fail the pass, never read as "nothing open":
  // an empty open list would otherwise end every stored outage.
  const list = (body) => {
    if (Array.isArray(body)) return body
    if (Array.isArray(body?.items)) return body.items
    if (Array.isArray(body?.data)) return body.data
    throw new PortalError('OLT portal sent an answer that is not a list')
  }

  return {
    enabled,
    /** Incidents in one state ('open' | 'resolved'), as the portal sends them. */
    async listIncidents(state) {
      // The portal sends the newest 100 unless asked; 100 resolved is under a day, the sync reads 2 days.
      return list(await get(`/incidents?state=${encodeURIComponent(state)}&limit=500`))
    },
    /** id, name, mgmt ip of every OLT — nothing else (see above). */
    async listOlts() {
      return list(await get('/olts')).map((o) => ({ id: o.id, name: o.name ?? null, mgmtIp: o.mgmt_ip ?? null }))
    },
    /** Flapping ONUs or MACs over the last 24 h ('onu' | 'mac'), as the portal's Flapping page asks (spec 2026-12-08). */
    async listFlaps(type) {
      if (type !== 'onu' && type !== 'mac') throw new PortalError('Unknown flap type')
      return list(await get(`/flaps?type=${type}&hours=24`))
    },
  }
}

let shared = null
/** The one client the server uses, from NETWORK_ALERTS_* (env.networkAlerts). */
export function getPortalClient() {
  shared ??= createPortalClient(env.networkAlerts)
  return shared
}
