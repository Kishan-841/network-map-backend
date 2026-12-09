import { prisma } from '../../lib/prisma.js'
import { addDays, istDay } from '../../lib/visit-plan.js'
import { nameKey } from '../../lib/synnefo-name.js'
import { SynnefoLayoutError, SynnefoLoginError, SynnefoRequestError } from '../../lib/synnefo/errors.js'

/**
 * Copies Synnefo's Users Activation report into SynnefoActivation (spec
 * docs/superpowers/specs/2026-12-09-sales-activation-dashboard-design.md §6.2):
 * - recent: yesterday..today (IST), every 15 min — upserts only;
 * - nightly: the month so far, plus the whole previous month on IST days 1–3 (late Sales Person fixes) — upserts,
 *   then deletes rows in that range Synnefo no longer lists, but only after a complete read (rows ≥ the summary's
 *   total, and not empty) and never more than `maxDeletes` at once;
 * - backfill: whole months before this one (once, at launch).
 * Credit is NOT decided here — the dashboard matches salesPersonKey to name claims when it reads.
 * One run at a time. State in ComplaintSyncState under `stateId` (fixed error text only, never row data).
 */
export const SALES_ACTIVATION_SYNC_ID = 'synnefo-sales-activations'
export const ACTIVATION_SYNC_MS = 15 * 60_000
const FIRST_PASS_MS = 2 * 60_000
/** Nightly pass: first tick on a new IST day from this hour. */
const NIGHTLY_FROM_HOUR_IST = 1
const IST_OFFSET_MS = (5 * 60 + 30) * 60_000

const KNOWN = [SynnefoLoginError, SynnefoRequestError, SynnefoLayoutError]
const fixedMessage = (err) => (KNOWN.some((E) => err instanceof E) ? err.message : 'Activation sync failed')

const dayStart = (day) => new Date(`${day}T00:00:00+05:30`)
const monthStart = (day) => `${day.slice(0, 7)}-01`
const lastDayOf = (month) => addDays(`${nextMonth(month)}-01`, -1)
function nextMonth(month) {
  const [y, m] = month.split('-').map(Number)
  return m === 12 ? `${y + 1}-01` : `${y}-${String(m + 1).padStart(2, '0')}`
}
function prevMonth(month) {
  const [y, m] = month.split('-').map(Number)
  return m === 1 ? `${y - 1}-12` : `${y}-${String(m - 1).padStart(2, '0')}`
}
const istHour = (date) => new Date(date.getTime() + IST_OFFSET_MS).getUTCHours()
const keyOf = (username, at) => `${username}\u0000${at.toISOString()}`

export function createActivationSync({ client, now = () => new Date(), scope = {}, stateId = SALES_ACTIVATION_SYNC_ID, maxDeletes = 50 } = {}) {
  let running = null
  let timer = null
  let stopped = true

  async function save(rows, syncedAt) {
    for (const r of rows) {
      const data = { ...r, salesPersonKey: nameKey(r.salesPerson), syncedAt }
      await prisma.synnefoActivation.upsert({
        where: { username_activatedAt: { username: r.username, activatedAt: r.activatedAt } },
        create: data,
        update: data,
      })
    }
    return rows.length
  }

  /** Delete rows in [from, to] (IST days) that this complete read did not list — guarded (see file comment). */
  async function prune(from, to, rows, total) {
    if (rows.length === 0 || rows.length < total) return 0
    const seen = new Set(rows.map((r) => keyOf(r.username, r.activatedAt)))
    const inRange = await prisma.synnefoActivation.findMany({
      where: { AND: [scope, { activatedAt: { gte: dayStart(from), lt: dayStart(addDays(to, 1)) } }] },
      select: { id: true, username: true, activatedAt: true },
    })
    const gone = inRange.filter((r) => !seen.has(keyOf(r.username, r.activatedAt)))
    if (gone.length > maxDeletes) {
      console.warn(`activation sync: prune skipped (${gone.length} > ${maxDeletes}) for ${from}..${to}`)
      return 0
    }
    if (!gone.length) return 0
    const { count } = await prisma.synnefoActivation.deleteMany({ where: { id: { in: gone.map((r) => r.id) } } })
    return count
  }

  async function record(patch) {
    await prisma.complaintSyncState.upsert({ where: { id: stateId }, create: { id: stateId, ...patch }, update: patch })
  }

  /** Read each range, upsert, prune when asked. Any failure stops the pass: nothing after it is deleted. */
  async function pass(ranges, { kind }) {
    const startedAt = now()
    let read = 0
    let written = 0
    let deleted = 0
    try {
      for (const { from, to, prune: doPrune } of ranges) {
        const { rows, total } = await client.fetchActivationDetails({ from, to })
        read += rows.length
        written += await save(rows, now())
        if (doPrune) deleted += await prune(from, to, rows, total)
      }
    } catch (err) {
      const prev = await prisma.complaintSyncState.findUnique({ where: { id: stateId } })
      const failures = (prev?.consecutiveFailures ?? 0) + 1
      await record({ state: failures >= 3 ? 'DEGRADED' : 'OK', consecutiveFailures: failures, lastError: fixedMessage(err), lastRunAt: startedAt })
      return { ok: false, error: fixedMessage(err) }
    }
    const ok = { state: 'OK', consecutiveFailures: 0, lastError: null, lastRunAt: startedAt, lastOkAt: now() }
    if (kind === 'nightly') ok.lastReconcileAt = startedAt
    if (kind === 'backfill') ok.backfilledAt = startedAt
    await record(ok)
    return { ok: true, read, written, deleted }
  }

  /** One run at a time: a call while one runs gets that run's result. */
  function exclusive(fn) {
    if (running) return running
    running = fn().finally(() => {
      running = null
    })
    return running
  }

  const today = () => istDay(now())

  const runRecent = () => exclusive(() => pass([{ from: addDays(today(), -1), to: today(), prune: false }], { kind: 'recent' }))

  const runRange = ({ from, to, prune: doPrune = false }) => exclusive(() => pass([{ from, to, prune: doPrune }], { kind: 'range' }))

  function runNightly() {
    const day = today()
    const ranges = [{ from: monthStart(day), to: day, prune: true }]
    if (Number(day.slice(8, 10)) <= 3) {
      const prev = prevMonth(day.slice(0, 7))
      ranges.push({ from: `${prev}-01`, to: lastDayOf(prev), prune: true })
    }
    return exclusive(() => pass(ranges, { kind: 'nightly' }))
  }

  function runBackfill({ months = 3 } = {}) {
    const ranges = []
    let month = today().slice(0, 7)
    for (let i = 0; i < months; i++) {
      month = prevMonth(month)
      ranges.unshift({ from: `${month}-01`, to: lastDayOf(month), prune: true })
    }
    return exclusive(() => pass(ranges, { kind: 'backfill' }))
  }

  /** Recent every tick; the nightly pass on the first tick of a new IST day from 01:00. */
  async function tick() {
    await runRecent()
    const state = await prisma.complaintSyncState.findUnique({ where: { id: stateId } })
    const last = state?.lastReconcileAt ? istDay(state.lastReconcileAt) : null
    if (last !== today() && istHour(now()) >= NIGHTLY_FROM_HOUR_IST) await runNightly()
  }

  function schedule(ms) {
    if (stopped) return
    timer = setTimeout(async () => {
      try {
        await tick()
      } catch (err) {
        console.error('activation sync: tick failed', fixedMessage(err))
      }
      schedule(ACTIVATION_SYNC_MS)
    }, ms)
    timer.unref?.()
  }

  return {
    runRecent,
    runRange,
    runNightly,
    runBackfill,
    isRunning: () => running !== null,
    start() {
      if (!stopped) return
      stopped = false
      schedule(FIRST_PASS_MS)
    },
    stop() {
      stopped = true
      clearTimeout(timer)
    },
  }
}
