// The READ_ONLY (view-only) login: it sees a fixed set of areas exactly as an
// ADMIN does, on GET/HEAD only, and changes nothing (spec 2026-12-18-read-only-role).
// Paths are the full URL path without the query string (req.baseUrl + req.path).
const API = '/api/v1'

export const READ_ONLY_PREFIXES = [
  '/buildings', '/fibers', '/fiber-tiles', '/pops', '/closures', '/splitters',
  '/network-alerts', '/fibre-cuts', '/power-jobs', '/pop-maintenance', '/zones',
  '/operators', '/building-types', '/cities', '/app-version',
]
// Inside an allowed area but still off limits (exports, reports, admin-only views).
export const READ_ONLY_BLOCKED = ['/buildings/export', '/power-jobs/report', '/network-alerts/flaps']
// The login's own session routes, each on its own method only (a future PATCH /auth/me must not
// slip through) — the user stays READ_ONLY there.
export const READ_ONLY_SELF = { '/auth/me': ['GET', 'HEAD'], '/auth/renew': ['POST'], '/auth/logout': ['POST'] }

// Segment-wise prefix: '/buildings' matches '/buildings' and '/buildings/x', never '/buildingsX'.
const under = (path, prefix) => path === prefix || path.startsWith(`${prefix}/`)

export function readOnlyAccess(method, path) {
  if (typeof path !== 'string') return 'deny'
  // Express routers match case-insensitively, so compare lower-cased.
  const lower = path.toLowerCase()
  if (!under(lower, API)) return 'deny'
  const rest = lower.slice(API.length).replace(/\/+$/, '')
  const m = String(method).toUpperCase()
  if (Object.hasOwn(READ_ONLY_SELF, rest)) return READ_ONLY_SELF[rest].includes(m) ? 'self' : 'deny'
  if (m !== 'GET' && m !== 'HEAD') return 'deny'
  if (READ_ONLY_BLOCKED.some((p) => under(rest, p))) return 'deny'
  return READ_ONLY_PREFIXES.some((p) => under(rest, p)) ? 'admin' : 'deny'
}
