/**
 * One portal incident (GET /api/incidents) → the OltIncident columns we keep, or null when it can't be one
 * (no id, kind or a readable opened_at). `customers` is the portal's comma list of usernames: split, trimmed,
 * lowercased (our Customer.username match is case-insensitive), deduped.
 */
const date = (v) => {
  if (!v) return null
  const d = new Date(v)
  return Number.isNaN(d.getTime()) ? null : d
}
const int = (v) => (Number.isFinite(Number(v)) && v !== null && v !== '' ? Math.trunc(Number(v)) : null)
const text = (v) => (typeof v === 'string' && v.trim() ? v.trim() : null)

export function parseIncident(raw) {
  if (!raw || typeof raw !== 'object') return null
  const externalId = int(raw.id)
  const kind = text(raw.kind)
  const openedAt = date(raw.opened_at)
  if (externalId == null || !kind || !openedAt) return null
  const customerUsernames = [
    ...new Set(
      String(raw.customers ?? '')
        .split(',')
        .map((u) => u.trim().toLowerCase())
        .filter(Boolean),
    ),
  ]
  return {
    externalId,
    oltExternalId: int(raw.olt_id),
    oltName: text(raw.olt_name),
    pon: text(raw.pon),
    kind,
    cause: text(raw.cause) ?? 'unknown',
    state: text(raw.state) ?? 'open',
    onuCount: int(raw.onu_count) ?? 0,
    customerCount: int(raw.customer_count) ?? 0,
    customerUsernames,
    message: text(raw.message) ?? '',
    distMinM: int(raw.dist_min_m),
    distMaxM: int(raw.dist_max_m),
    openedAt,
    resolvedAt: date(raw.resolved_at),
  }
}
