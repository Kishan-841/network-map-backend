/**
 * The OLT portal's flap events (GET /flaps), one group per ONU or MAC (spec docs/superpowers/specs/2026-12-08-olt-flapping-design.md).
 * The portal lists every flap event; an admin wants one line per unstable ONU / MAC. Pure — no database, no portal.
 */

/** Worst first. Compared lower-cased; anything else ranks below all of these. */
export const SEVERITY_RANK = { critical: 4, major: 3, high: 3, warning: 2, medium: 2, minor: 1, low: 1, info: 0 }
const rank = (s) => SEVERITY_RANK[String(s ?? '').toLowerCase()] ?? -1

const str = (v) => {
  const s = v == null ? '' : String(v).trim()
  return s || null
}
const timeOf = (r) => {
  const t = Date.parse(r?.time)
  return Number.isFinite(t) ? t : 0
}

function keyOf(type, r) {
  if (type === 'mac') {
    const mac = str(r.mac)?.toLowerCase()
    return mac ? `mac:${mac}` : null
  }
  if (r.onu_id != null && r.onu_id !== '') return `onu:${r.onu_id}`
  const olt = str(r.olt_name)
  const index = str(r.onu_index)
  return olt && index ? `onu:${olt}:${index}` : null
}

/**
 * @param {'onu'|'mac'} type
 * @param {object[]} rows the portal's events
 * @returns {object[]} groups, worst severity first, then most flaps, then latest
 */
export function groupFlaps(type, rows, { maxEvents = 50 } = {}) {
  const byKey = new Map()
  for (const r of rows ?? []) {
    if (!r || typeof r !== 'object') continue
    const key = keyOf(type, r)
    if (!key) continue
    const list = byKey.get(key) ?? []
    list.push(r)
    byKey.set(key, list)
  }

  const groups = []
  for (const [key, list] of byKey) {
    list.sort((a, b) => timeOf(b) - timeOf(a))
    const newest = list[0]
    const oldest = list[list.length - 1]
    const worst = list.reduce((w, r) => (rank(r.severity) > rank(w.severity) ? r : w), newest)
    const pick = (field) => str(list.find((r) => str(r[field]))?.[field])
    groups.push({
      key,
      type,
      onuId: newest.onu_id ?? null,
      onuIndex: pick('onu_index'),
      mac: type === 'mac' ? str(newest.mac).toLowerCase() : null,
      oltName: pick('olt_name'),
      username: type === 'onu' ? (pick('customer')?.toLowerCase() ?? null) : null,
      flaps: list.reduce((n, r) => n + (Number.isFinite(Number(r.count)) && r.count != null && Number(r.count) > 0 ? Number(r.count) : 1), 0),
      firstAt: oldest.time ?? null,
      lastAt: newest.time ?? null,
      severity: str(worst.severity),
      reason: str(newest.reason),
      fromState: str(newest.from_state),
      toState: str(newest.to_state),
      events: list.slice(0, maxEvents).map((r) => ({
        at: r.time ?? null,
        fromState: str(r.from_state),
        toState: str(r.to_state),
        reason: str(r.reason),
        count: r.count ?? null,
        severity: str(r.severity),
      })),
    })
  }
  return groups.sort(
    (a, b) => rank(b.severity) - rank(a.severity) || b.flaps - a.flaps || Date.parse(b.lastAt ?? 0) - Date.parse(a.lastAt ?? 0),
  )
}
