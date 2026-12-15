import { prisma } from '../../lib/prisma.js'
import { PortalError } from '../../lib/network-alerts/portal-client.js'
import { parseIncident } from '../../lib/network-alerts/parse-incident.js'
import { createFibreCutPush } from './fibre-cut-push.js'

/**
 * Copies the OLT portal's incidents into OltIncident every 2 min (spec docs/superpowers/specs/
 * 2026-12-04-olt-network-alerts-design.md):
 * - reads the open list AND the resolved list (only those opened in the last 2 days) BEFORE writing anything,
 *   so a failed fetch writes and closes nothing;
 * - writes open incidents (lastSeenAt moves) and resolved ones only when new or changed;
 * - an open row in neither list is closed at its lastSeenAt (the portal no longer reports it);
 * - deletes rows resolved more than 90 days ago;
 * - then sends fibre-cut / restored pushes (fibre-cut-push.js).
 * The OLT list (id → mgmt ip only) is refreshed hourly; when it fails, incidents are still stored, without an ip.
 * State (lastOkAt, lastError) lives in ComplaintSyncState under NETWORK_ALERTS_SYNC_ID, like the enquiry sync.
 * `scope` limits the rows it manages (tests; production: all).
 */
export const NETWORK_ALERTS_SYNC_ID = 'olt-incidents'
const RESOLVED_WINDOW_MS = 2 * 86_400_000
const KEEP_RESOLVED_MS = 90 * 86_400_000
const OLTS_EVERY_MS = 60 * 60_000
/** Columns compared to decide whether a resolved incident changed. */
const FIELDS = ['state', 'cause', 'kind', 'onuCount', 'customerCount', 'message', 'resolvedAt', 'oltIp']

const fixedMessage = (err) => (err instanceof PortalError ? err.message : 'Network alerts sync failed')
const same = (a, b) => FIELDS.every((k) => (a[k] instanceof Date || b[k] instanceof Date ? new Date(a[k] ?? 0).getTime() === new Date(b[k] ?? 0).getTime() : (a[k] ?? null) === (b[k] ?? null)))

export function createNetworkAlertsSync({ client, now = () => new Date(), scope = {}, stateId = NETWORK_ALERTS_SYNC_ID, notify } = {}) {
  const pushes = notify ?? ((s) => createFibreCutPush({ now }).run(s).then((r) => r.fresh + r.cuts + r.restored))
  let running = null
  let timer = null
  let stopped = true
  let olts = { at: 0, ipById: new Map() }

  async function refreshOlts(t) {
    if (t.getTime() - olts.at < OLTS_EVERY_MS && olts.at) return
    try {
      const list = await client.listOlts()
      olts = { at: t.getTime(), ipById: new Map(list.map((o) => [o.id, o.mgmtIp])) }
    } catch (err) {
      console.error(`Network alerts: OLT list not read (${fixedMessage(err)}) — incidents stored without an ip`)
    }
  }

  async function saveState(data) {
    await prisma.complaintSyncState.upsert({ where: { id: stateId }, create: { id: stateId, ...data }, update: data })
  }

  async function pass() {
    const seenAt = now()
    let open
    let resolved
    let listedOpenIds
    try {
      await refreshOlts(seenAt)
      const rawOpen = await client.listIncidents('open')
      // Every id the portal lists as open, parsed or not: a row we can't parse is still open, not ended.
      listedOpenIds = rawOpen.map((r) => Number(r?.id)).filter(Number.isInteger)
      open = rawOpen.map(parseIncident).filter(Boolean)
      resolved = (await client.listIncidents('resolved'))
        .map(parseIncident)
        .filter((r) => r && seenAt.getTime() - r.openedAt.getTime() <= RESOLVED_WINDOW_MS)
    } catch (err) {
      const message = fixedMessage(err)
      console.error(`Network alerts sync: ${message}`)
      const prev = await prisma.complaintSyncState.findUnique({ where: { id: stateId } })
      await saveState({ state: 'DEGRADED', lastError: message, lastRunAt: seenAt, consecutiveFailures: (prev?.consecutiveFailures ?? 0) + 1 })
      return { ok: false, error: message }
    }

    const ip = (r) => (r.oltExternalId != null ? (olts.ipById.get(r.oltExternalId) ?? null) : null)
    const ids = [...open, ...resolved].map((r) => r.externalId)
    const stored = new Map(
      (await prisma.oltIncident.findMany({ where: { AND: [scope, { externalId: { in: ids } }] } })).map((r) => [r.externalId, r]),
    )
    let saved = 0
    // A resolved copy wins over an open one with the same id (it can't be both; the later list is fresher).
    const byId = new Map([...open.map((r) => [r.externalId, { ...r, state: 'open', resolvedAt: null }]), ...resolved.map((r) => [r.externalId, { ...r, state: 'resolved' }])])
    for (const r of byId.values()) {
      const prev = stored.get(r.externalId)
      const data = { ...r, oltIp: ip(r) ?? prev?.oltIp ?? null }
      if (r.state === 'resolved' && prev && same(prev, data)) continue
      if (r.state === 'resolved' && !prev && !data.resolvedAt) data.resolvedAt = seenAt
      // Back open after it ended: its next end deserves a "restored" push again (the cut push is not repeated).
      if (r.state === 'open' && prev?.state === 'resolved') data.restoredNotifiedAt = null
      await prisma.oltIncident.upsert({
        where: { externalId: r.externalId },
        create: { ...data, firstSeenAt: seenAt, lastSeenAt: seenAt },
        update: { ...data, lastSeenAt: seenAt },
      })
      saved++
    }

    // Open here, but the portal lists it nowhere now: it ended between passes. An EMPTY open list closes nothing —
    // the last outage ending shows up in the resolved list anyway, and a portal hiccup must not end every outage.
    const keep = [...new Set([...byId.keys(), ...listedOpenIds])]
    const stale = listedOpenIds.length
      ? await prisma.oltIncident.findMany({
          // AND, not a spread: `scope` may itself filter externalId (a spread would drop it and close other rows).
          where: { AND: [scope, { state: 'open', externalId: { notIn: keep } }] },
          select: { id: true, lastSeenAt: true },
        })
      : []
    for (const s of stale) await prisma.oltIncident.update({ where: { id: s.id }, data: { state: 'resolved', resolvedAt: s.lastSeenAt } })

    const { count: purged } = await prisma.oltIncident.deleteMany({
      where: { AND: [scope, { state: 'resolved', resolvedAt: { lt: new Date(seenAt.getTime() - KEEP_RESOLVED_MS) } }] },
    })

    await saveState({ state: 'OK', lastError: null, lastRunAt: seenAt, lastOkAt: seenAt, consecutiveFailures: 0 })

    let pushed = 0
    try {
      pushed = await pushes(scope)
    } catch (err) {
      // The push service down: the next pass tries again (nothing was marked sent).
      console.error(`Network alerts push failed: ${err?.message ?? err}`)
    }
    return { ok: true, saved, closed: stale.length, purged, pushed }
  }

  function runOnce() {
    running ??= pass().finally(() => {
      running = null
    })
    return running
  }

  function schedule(ms, gap) {
    if (stopped) return
    timer = setTimeout(async () => {
      timer = null
      await runOnce().catch((e) => console.error(`Network alerts sync crashed: ${e?.message ?? e}`))
      schedule(gap, gap)
    }, ms)
    timer.unref?.()
  }

  return {
    runOnce,
    start(intervalMs = 2 * 60_000, firstMs = 60_000) {
      stopped = false
      schedule(firstMs, intervalMs)
    },
    stop() {
      stopped = true
      if (timer) clearTimeout(timer)
      timer = null
    },
  }
}
