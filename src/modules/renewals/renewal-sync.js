import { prisma as realPrisma } from '../../lib/prisma.js'
import { CALL_CATEGORIES, collectLapsed, inWindow, isDeactive, renewedCap, windowMonths } from '../../lib/renewals.js'
import { SynnefoLayoutError, SynnefoLoginError, SynnefoRequestError } from '../../lib/synnefo/errors.js'

/**
 * Synnefo → RenewalLead (spec docs/superpowers/specs/2026-12-19-renewal-calls-design.md, "Sync").
 *
 * 1. Reads Synnefo's "Deactivation categories" (owner, 1 Jan 2027: only CALL_CATEGORIES), one expiry month at a time for
 *    the months the 150-day window touches. About 30–50 pages, where the old whole-grid read took ~1,000.
 * 2. Upsert by username: a new lead only for a Deactive customer whose expiry is in the window; a stored lead gets
 *    Synnefo's fields refreshed (a blank cell never erases). Owner / status / note are never written here, except step 4.
 * 3. A stored lead missing from the read: RENEWED when our Customer table (Synnefo's Active customers only) has them with
 *    a later expiry; otherwise they left our categories → `category` cleared, which takes them off the list (their call
 *    history stays, and they return if the category does). An incomplete read, or more than `maxRenewed` renewals at
 *    once, marks nobody; an incomplete or empty read takes nobody off the list.
 * 4. A RENEWED lead seen non-Active again with a later in-window expiry starts fresh: call fields cleared, RELAPSED event.
 *
 * One run at a time. `scope` limits which stored leads a run manages (tests; production: all). Counts only in logs.
 */
const CHUNK = 1000

class StopRun extends Error {}

const sameValue = (a, b) => (a instanceof Date || b instanceof Date ? a?.getTime?.() === b?.getTime?.() : (a ?? null) === (b ?? null))
/** A new lapse after a renewal: the previous cycle's call fields, cleared. */
const FRESH = {
  renewedAt: null, ownerId: null, claimedAt: null, callStatus: null, callbackAt: null, note: null, statusUpdatedAt: null, statusUpdatedById: null,
}
const SYNC_FIELDS = ['name', 'mobile', 'address', 'zoneName', 'zoneId', 'buildingText', 'planName', 'planExpiresAt', 'synnefoStatus', 'category']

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
  timeLimitMs = 30 * 60_000,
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

  async function readAll(startedAt, at) {
    let consecutiveErrors = 0
    async function readMonth(month) {
      for (;;) {
        if (Date.now() - startedAt > timeLimitMs) throw new StopRun('Took too long')
        try {
          const out = await client.fetchDeactivatedMonth({ month, categories: CALL_CATEGORIES })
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
    const rows = []
    let moved = false
    for (const month of windowMonths(at)) {
      const out = await readMonth(month)
      rows.push(...out.rows)
      if (!out.complete) moved = true
    }
    return { rows, moved }
  }

  async function runOnce() {
    const startedAt = Date.now()
    const at = now()
    const summary = {
      status: 'RUNNING', startedAt: at, finishedAt: null, error: null,
      read: 0, inWindow: 0, disabled: 0, created: 0, updated: 0, renewed: 0, relapsed: 0, delisted: 0, renewedSkipped: null, delistSkipped: null,
    }
    try {
      const { rows, moved: movedRead } = await readAll(startedAt, at)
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
      const active = new Map()
      for (const part of chunks(candidates.map((l) => l.username))) {
        for (const c of await prisma.customer.findMany({ where: { username: { in: part } }, select: { username: true, planExpiresAt: true } })) active.set(c.username, c.planExpiresAt)
      }
      // Our Customer copy can be a day old: the same expiry as the lead's is the plan that lapsed, not a renewal.
      const renew = candidates.filter((l) => {
        if (!active.has(l.username)) return false
        const expires = active.get(l.username)
        return expires == null || expires > l.planExpiresAt
      })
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

      // ── Left our categories: off the list ──
      const renewedIds = new Set(renew.map((l) => l.id))
      const left = candidates.filter((l) => l.category != null && !renewedIds.has(l.id))
      if (left.length && moved) {
        summary.delistSkipped = 'Synnefo changed during the read — nobody taken off the list this time'
      } else if (left.length && !rows.length) {
        summary.delistSkipped = 'Synnefo listed nobody at all — nobody taken off the list (check Synnefo)'
      } else {
        for (const part of chunks(left.map((l) => l.id))) {
          summary.delisted += (await prisma.renewalLead.updateMany({ where: { id: { in: part } }, data: { category: null } })).count
        }
      }

      Object.assign(summary, { status: 'DONE', finishedAt: now() })
      log({
        description: `Renewal leads: ${summary.created} created, ${summary.updated} updated, ${summary.renewed} renewed, ${summary.delisted} left the categories (${summary.inWindow} to call)`,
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
