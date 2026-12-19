import { prisma as realPrisma } from '../../lib/prisma.js'
import { collectLapsed, inWindow, isDeactive, renewedCap } from '../../lib/renewals.js'
import { SynnefoLayoutError, SynnefoLoginError, SynnefoRequestError } from '../../lib/synnefo/errors.js'

/**
 * Synnefo → RenewalLead (spec docs/superpowers/specs/2026-12-19-renewal-calls-design.md, "Sync").
 *
 * 1. Reads every page of the customer grid filtered to status code `0`. Live finding 19 Dec 2026: the status select is
 *    `1`=Active, `0`=Deactive, `2`=Disabled, and `0` answers every non-Active row (Deactive AND Disabled; 25,041 rows vs
 *    17,058 Active). The grid's `plan_expiry` filter answered HTTP 500 for a `YYYY-MM` value, so the 150-day window is
 *    applied here, from each row's Expiry Date.
 * 2. Upsert by username: a new lead only for a Deactive customer (owner: never Disabled) whose expiry is in the window; a stored lead gets Synnefo's fields refreshed
 *    whatever its expiry (a blank cell never erases). Owner / status / note are never written here, except step 4.
 * 3. A stored, not-yet-renewed lead missing from the read whose username is in our Customer table (which holds only
 *    Synnefo Active customers) is RENEWED. A moving read (total changed, rows slid) or more than `maxRenewed` at once
 *    marks nobody — like the all-customers pull, a short/moving read writes but never mass-changes.
 * 4. A RENEWED lead seen non-Active again with a later in-window expiry starts fresh: call fields cleared, RELAPSED event.
 *
 * One run at a time. `scope` limits which stored leads a run manages (tests; production: all). Counts only in logs.
 */
export const LAPSED_STATUS = '0'
const PAGE_SIZE = 25
const CHUNK = 1000

class StopRun extends Error {}

const sameValue = (a, b) => (a instanceof Date || b instanceof Date ? a?.getTime?.() === b?.getTime?.() : (a ?? null) === (b ?? null))
/** A new lapse after a renewal: the previous cycle's call fields, cleared. */
const FRESH = {
  renewedAt: null, ownerId: null, claimedAt: null, callStatus: null, callbackAt: null, note: null, statusUpdatedAt: null, statusUpdatedById: null,
}
const SYNC_FIELDS = ['name', 'mobile', 'address', 'zoneName', 'zoneId', 'buildingText', 'planName', 'planExpiresAt', 'synnefoStatus']

function chunks(list, size = CHUNK) {
  const out = []
  for (let i = 0; i < list.length; i += size) out.push(list.slice(i, i + size))
  return out
}

export function createRenewalSync({
  client,
  prisma = realPrisma,
  now = () => new Date(),
  scope = {},
  recordLog = () => {},
  enabled = Boolean(client?.enabled),
  timeLimitMs = 2 * 3600_000,
  maxPages = 2000,
  maxConsecutiveErrors = 3,
  maxRenewed = renewedCap,
} = {}) {
  let running = null
  let lastRun = null

  const log = (entry) => {
    try {
      Promise.resolve(recordLog({ module: 'RenewalSync', action: 'Finish', ...entry })).catch(() => {})
    } catch {
      // logging never ends the run
    }
  }

  async function readAll(startedAt) {
    let consecutiveErrors = 0
    async function fetchPage(page) {
      for (;;) {
        if (Date.now() - startedAt > timeLimitMs) throw new StopRun('Took too long')
        try {
          const out = await client.fetchStatusPage({ page, status: LAPSED_STATUS })
          consecutiveErrors = 0
          return out
        } catch (err) {
          if (err instanceof SynnefoLoginError) {
            client.reset?.()
            throw new StopRun('Synnefo login failed')
          }
          if (err instanceof SynnefoLayoutError) throw new StopRun('Synnefo page layout changed')
          if (!(err instanceof SynnefoRequestError)) throw err
          consecutiveErrors += 1
          if (consecutiveErrors >= maxConsecutiveErrors) throw new StopRun('Synnefo did not respond')
        }
      }
    }
    const first = await fetchPage(1)
    const pages = Math.max(1, Math.ceil(first.total / PAGE_SIZE))
    if (pages > maxPages) throw new StopRun(`Too many rows in Synnefo (${first.total})`)
    const rows = [...first.rows]
    let moved = false
    for (let page = 2; page <= pages; page++) {
      const out = await fetchPage(page)
      rows.push(...out.rows)
      if (out.total !== first.total) moved = true
    }
    if (rows.length !== first.total) moved = true
    return { rows, moved }
  }

  async function runOnce() {
    const startedAt = Date.now()
    const at = now()
    const summary = {
      status: 'RUNNING', startedAt: at, finishedAt: null, error: null,
      read: 0, inWindow: 0, disabled: 0, created: 0, updated: 0, renewed: 0, relapsed: 0, renewedSkipped: null,
    }
    try {
      const { rows, moved: movedRead } = await readAll(startedAt)
      const { seen, inWindow: lapsed, breakdown } = collectLapsed(rows, at)
      summary.read = breakdown.read
      summary.inWindow = breakdown.inWindow
      summary.disabled = breakdown.disabled
      const moved = movedRead || breakdown.duplicate > 0

      const zones = new Map((await prisma.zone.findMany({ select: { id: true, name: true } })).map((z) => [z.name.trim().toLowerCase(), z.id]))
      const zoneIdOf = (name) => (name ? (zones.get(name.trim().toLowerCase()) ?? null) : null)
      const stored = await prisma.renewalLead.findMany({
        where: scope,
        select: { id: true, username: true, renewedAt: true, ...Object.fromEntries(SYNC_FIELDS.map((k) => [k, true])) },
      })
      const byUsername = new Map(stored.map((l) => [l.username, l]))

      // ── 2. Upsert ──
      const creates = []
      const updates = []
      const seenIds = []
      for (const [username, f] of seen) {
        const fields = { ...f, zoneId: zoneIdOf(f.zoneName) }
        const old = byUsername.get(username)
        if (!old) {
          if (lapsed.has(username)) {
            const { username: _u, ...rest } = fields
            creates.push({ username, ...rest, lastSyncedAt: at })
          }
          continue
        }
        seenIds.push(old.id)
        const data = {}
        for (const k of SYNC_FIELDS) {
          const v = fields[k]
          if (v == null || v === '') continue // a blank cell never erases
          if (!sameValue(old[k], v)) data[k] = v
        }
        // Renewed once, lapsed again since (a later expiry, inside the window): a new lapse starts fresh — the last
        // cycle's caller and status are cleared (its events stay) and a RELAPSED event marks the restart.
        const relapsed = Boolean(old.renewedAt && isDeactive(fields.synnefoStatus) && fields.planExpiresAt && inWindow(fields.planExpiresAt, at) && fields.planExpiresAt > old.planExpiresAt)
        if (relapsed) Object.assign(data, FRESH)
        if (Object.keys(data).length) updates.push({ id: old.id, data, relapsed })
      }
      for (const part of chunks(creates)) {
        summary.created += (await prisma.renewalLead.createMany({ data: part, skipDuplicates: true })).count
      }
      for (const part of chunks(updates, 100)) {
        const relapses = part.filter((u) => u.relapsed).map((u) => ({ leadId: u.id, kind: 'RELAPSED', at }))
        await prisma.$transaction([
          ...part.map((u) => prisma.renewalLead.update({ where: { id: u.id }, data: { ...u.data, lastSyncedAt: at } })),
          ...(relapses.length ? [prisma.renewalLeadEvent.createMany({ data: relapses })] : []),
        ])
        summary.updated += part.length
        summary.relapsed += relapses.length
      }
      for (const part of chunks(seenIds)) {
        await prisma.renewalLead.updateMany({ where: { id: { in: part } }, data: { lastSyncedAt: at } })
      }

      // ── 3. Renewed: Active again in Synnefo ──
      const candidates = stored.filter((l) => !l.renewedAt && !seen.has(l.username))
      const active = new Set()
      for (const part of chunks(candidates.map((l) => l.username))) {
        for (const c of await prisma.customer.findMany({ where: { username: { in: part } }, select: { username: true } })) active.add(c.username)
      }
      const renew = candidates.filter((l) => active.has(l.username))
      if (renew.length && moved) {
        summary.renewedSkipped = 'Synnefo changed during the read — nobody marked renewed this time'
      } else if (renew.length > maxRenewed(stored.length)) {
        summary.renewedSkipped = `${renew.length} customers look renewed — more than one sync may mark; nobody marked (check Synnefo)`
      } else {
        for (const part of chunks(renew.map((l) => l.id))) {
          const [res] = await prisma.$transaction([
            prisma.renewalLead.updateMany({ where: { id: { in: part }, renewedAt: null }, data: { renewedAt: at, synnefoStatus: 'Active' } }),
            prisma.renewalLeadEvent.createMany({ data: part.map((leadId) => ({ leadId, kind: 'RENEWED', at })) }),
          ])
          summary.renewed += res.count
        }
      }

      Object.assign(summary, { status: 'DONE', finishedAt: now() })
      log({
        description: `Renewal leads: ${summary.created} created, ${summary.updated} updated, ${summary.renewed} renewed (${summary.inWindow} in the window)`,
        newValue: { ...summary }, status: 'SUCCESS',
      })
    } catch (err) {
      const message = err instanceof StopRun ? err.message : 'Unexpected error'
      if (!(err instanceof StopRun)) console.error(`Renewal sync: unexpected ${err?.name ?? 'error'}\n${String(err?.stack ?? '').split('\n').slice(1).join('\n')}`)
      Object.assign(summary, { status: 'FAILED', error: message, finishedAt: now() })
      log({ description: `Renewal sync failed: ${message}`, status: 'FAILED', errorMessage: message })
    }
    lastRun = summary
    return summary
  }

  return {
    enabled,
    runOnce,
    /** Starts a run in the background unless one is running; answers at once. */
    start() {
      if (running) return { started: false, running: true, lastRun }
      running = runOnce().finally(() => {
        running = null
      })
      return { started: true, running: true, lastRun }
    },
    /** Resolves when no run is in progress (tests, shutdown). */
    async idle() {
      if (running) await running
    },
    state: () => ({ running: Boolean(running), lastRun }),
  }
}
