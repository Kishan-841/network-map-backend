import { SynnefoLayoutError, SynnefoLoginError, SynnefoRequestError } from '../../lib/synnefo/errors.js'
import { OPEN_STATUSES } from '../../lib/complaints/map-row.js'

const DAY = 24 * 60 * 60_000

/** Fixed, data-free messages for the sync state (never HTML, cookies or rows). */
function failureMessage(err) {
  if (err instanceof SynnefoLoginError) return 'Synnefo login failed'
  if (err instanceof SynnefoLayoutError) return 'Synnefo page layout changed'
  if (err instanceof SynnefoRequestError) return 'Synnefo did not answer'
  return 'Complaint sync failed'
}

/**
 * Keeps our copy of complaints in step with the source (Synnefo today).
 *
 * Every tick (default 60 s):
 *  1. Change feed — read the source's newest-modified-first pages back to the watermark (the
 *     newest Modified On already read). Usually one page. First run, or after falling behind the
 *     page cap: read back `keepDays` instead (the backfill). Events made by a backfill are stored
 *     as already notified, so turning notifications on later never replays old complaints.
 *  2. Reconcile — every `reconcileMs` (and right after a backfill): read every open complaint at
 *     the source, then look up, one by one, any complaint we hold as open that the source no
 *     longer lists as open (catches changes that don't bump Modified On).
 *  3. Retention — once a day, drop done complaints last changed more than `keepDays` ago.
 *
 * Only complaints of our customers are stored (`repo.matchCustomers`); the rest are counted as
 * skipped. A failed tick writes no complaints and records a fixed message; 5 in a row mark the
 * sync DEGRADED; a login failure STOPS the poller until the server restarts.
 */
export function createComplaintPoller({
  source,
  repo,
  id = 'synnefo',
  now = Date.now,
  log = console,
  keepDays = 7,
  reconcileMs = 10 * 60_000,
  maxFeedPages = 20,
  maxBackfillPages = 200,
  maxLookupsPerReconcile = 50,
  degradedAfter = 5,
}) {
  let running = false
  let stopped = false
  let loginStopped = false
  let timer = null
  let lastRetentionDay = null

  /**
   * Stores a batch of complaints (one source page). Returns counts and the newest Modified On.
   * @param {object[]} complaints fields from the source
   * @param {{ silent: boolean }} opts silent = backfill (events stored as already notified)
   */
  async function store(complaints, { silent }) {
    const out = { saved: 0, skippedUnmatched: 0, events: 0 }
    if (!complaints.length) return out
    const customers = await repo.matchCustomers(complaints.map((c) => c.username))
    const existing = new Map((await repo.findByExternalNos(complaints.map((c) => c.externalNo))).map((r) => [r.externalNo, r]))
    const notifiedAt = silent ? new Date(now()) : null

    for (const c of complaints) {
      const customerId = customers.get(c.username.toLowerCase())
      if (!customerId) {
        out.skippedUnmatched += 1
        continue
      }
      const prev = existing.get(c.externalNo)
      const events = []
      if (!prev) {
        events.push({ kind: 'RAISED', toStatus: c.status, at: c.raisedAt, notifiedAt })
      } else {
        const unchanged =
          prev.status === c.status &&
          (prev.assignedTo ?? null) === (c.assignedTo ?? null) &&
          prev.modifiedAt.getTime() === c.modifiedAt.getTime() &&
          prev.customerId === customerId
        if (unchanged) continue
        if (prev.status !== c.status) {
          events.push({ kind: 'STATUS_CHANGED', fromStatus: prev.status, toStatus: c.status, at: c.modifiedAt, notifiedAt })
        }
        if ((prev.assignedTo ?? null) !== (c.assignedTo ?? null)) {
          events.push({ kind: 'REASSIGNED', fromAssignee: prev.assignedTo ?? null, toAssignee: c.assignedTo ?? null, at: c.modifiedAt, notifiedAt })
        }
      }
      await repo.saveComplaint({ existingId: prev?.id, customerId, fields: c, events })
      existing.set(c.externalNo, { ...c, id: prev?.id, customerId })
      out.saved += 1
      out.events += events.length
    }
    return out
  }

  const add = (total, part) => {
    total.saved += part.saved
    total.skippedUnmatched += part.skippedUnmatched
    total.events += part.events
  }

  /**
   * Reads the change feed until it reaches `stopAt` (exclusive) or runs out of pages.
   * @returns {{ newest: Date|null, reachedStop: boolean }}
   */
  async function readFeed(stopAt, cap, totals, opts) {
    let newest = null
    for (let page = 1; page <= cap; page++) {
      const { complaints } = await source.changedPage(page)
      const fresh = complaints.filter((c) => c.modifiedAt >= stopAt)
      for (const c of fresh) if (!newest || c.modifiedAt > newest) newest = c.modifiedAt
      add(totals, await store(fresh, opts))
      const short = complaints.length < (source.pageSize ?? 25)
      if (fresh.length < complaints.length || short) return { newest, reachedStop: true }
    }
    return { newest, reachedStop: false }
  }

  async function reconcile(totals) {
    const seenOpen = new Set()
    for (const status of OPEN_STATUSES) {
      for (let page = 1; page <= maxBackfillPages; page++) {
        const { complaints } = await source.openPage(status, page)
        for (const c of complaints) seenOpen.add(c.externalNo)
        add(totals, await store(complaints, { silent: false }))
        if (complaints.length < (source.pageSize ?? 25)) break
      }
    }
    const missing = (await repo.listOpenExternalNos()).filter((no) => !seenOpen.has(no)).slice(0, maxLookupsPerReconcile)
    for (const no of missing) {
      const fresh = await source.findOne(no)
      if (fresh) add(totals, await store([fresh], { silent: false }))
    }
  }

  async function retention() {
    const day = new Date(now() + 330 * 60_000).toISOString().slice(0, 10) // IST calendar day
    if (lastRetentionDay === day) return
    await repo.deleteClosedBefore(new Date(now() - keepDays * DAY))
    lastRetentionDay = day
  }

  async function tick() {
    if (loginStopped) return { skipped: 'stopped' }
    if (running) return { skipped: 'running' }
    running = true
    const totals = { saved: 0, skippedUnmatched: 0, events: 0 }
    const state = (await repo.getSyncState(id).catch(() => null)) ?? {}
    try {
      const backfill = !state.backfilledAt || !state.watermark
      const keepFrom = new Date(now() - keepDays * DAY)
      const stopAt = backfill ? keepFrom : new Date(Math.max(state.watermark.getTime(), keepFrom.getTime()))
      const feed = await readFeed(stopAt, backfill ? maxBackfillPages : maxFeedPages, totals, { silent: backfill })

      const reconcileDue = backfill || !state.lastReconcileAt || now() - state.lastReconcileAt.getTime() >= reconcileMs
      if (reconcileDue) await reconcile(totals)
      await retention()

      const watermark = feed.newest && (!state.watermark || feed.newest > state.watermark) ? feed.newest : (state.watermark ?? null)
      await repo.saveSyncState(id, {
        watermark,
        // Fell behind the page cap: read back `keepDays` next time rather than leave a gap.
        backfilledAt: feed.reachedStop ? (backfill ? new Date(now()) : state.backfilledAt) : null,
        lastReconcileAt: reconcileDue ? new Date(now()) : (state.lastReconcileAt ?? null),
        state: 'OK',
        consecutiveFailures: 0,
        lastError: null,
        lastRunAt: new Date(now()),
        lastOkAt: new Date(now()),
        skippedUnmatched: totals.skippedUnmatched,
      })
      if (!feed.reachedStop) log.warn?.('Complaint sync: change feed longer than the page cap — re-reading the last days next tick')
      return totals
    } catch (err) {
      const message = failureMessage(err)
      const failures = (state.consecutiveFailures ?? 0) + 1
      if (err instanceof SynnefoLoginError) loginStopped = true
      await repo
        .saveSyncState(id, {
          state: loginStopped ? 'STOPPED' : failures >= degradedAfter ? 'DEGRADED' : (state.state ?? 'OK'),
          consecutiveFailures: failures,
          lastError: message,
          lastRunAt: new Date(now()),
        })
        .catch(() => {})
      log.error?.(`Complaint sync: ${message}`)
      return { ...totals, error: message }
    } finally {
      running = false
    }
  }

  // First tick after 20 s; each next one `intervalMs` after the previous FINISHES.
  function schedule(ms, gap) {
    if (stopped) return
    timer = setTimeout(async () => {
      timer = null
      await tick()
      schedule(gap, gap)
    }, ms)
    timer.unref?.()
  }

  function start(intervalMs = 60_000) {
    stop()
    stopped = false
    schedule(20_000, intervalMs)
  }

  function stop() {
    stopped = true
    if (timer) clearTimeout(timer)
    timer = null
  }

  return { tick, start, stop }
}
