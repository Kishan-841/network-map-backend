import { prisma } from '../../lib/prisma.js'
import { ATTENDANCE_ROLES, istDay } from '../../lib/attendance.js'
import { getHrmsClient } from '../../lib/hrms/client.js'
import { punchTimes } from '../../lib/hrms/day.js'
import { HrmsLayoutError, HrmsLoginError, HrmsRequestError, HrmsSessionError } from '../../lib/hrms/errors.js'

/**
 * Copies attendance from the HRMS (spec docs/superpowers/specs/2026-12-29-hrms-attendance-design.md): every 10 minutes
 * the current month of every active attendance-role login that has an employee ID; the month before too, every 6 hours
 * (leave and corrections are approved late). Only changed days are written. A person whose page could not be trusted
 * keeps what we had. One run at a time; state in ComplaintSyncState under HRMS_SYNC_ID (fixed error text only).
 */
export const HRMS_SYNC_ID = 'hrms-attendance'
export const HRMS_SYNC_MS = 10 * 60_000
const FIRST_PASS_MS = 15_000
const PREVIOUS_EVERY_MS = 6 * 3600_000
/** A refused login is not repeated for an hour, so a changed password can never lock the HRMS account. */
const LOGIN_PAUSE_MS = 3600_000
const MAX_FAILURES_IN_A_ROW = 3

const KNOWN = [HrmsLoginError, HrmsRequestError, HrmsLayoutError, HrmsSessionError]
const fixedMessage = (err) => (KNOWN.some((E) => err instanceof E) ? err.message : 'HRMS sync failed')
const asDate = (day) => new Date(`${day}T00:00:00Z`)
const dayKey = (date) => date.toISOString().slice(0, 10)
const previousMonth = (month) => {
  const [y, m] = month.split('-').map(Number)
  return new Date(Date.UTC(y, m - 2, 1)).toISOString().slice(0, 7)
}
const same = (a, b) => (a?.getTime() ?? null) === (b?.getTime() ?? null)

/** `where` narrows whose IDs are read and `stateId` the state row (tests). */
export function createHrmsSync({ client = getHrmsClient(), now = () => new Date(), where = {}, stateId = HRMS_SYNC_ID } = {}) {
  let running = null
  let timer = null
  let stopped = true
  let pausedUntil = 0

  const readState = () => prisma.complaintSyncState.findUnique({ where: { id: stateId } })
  const record = (patch) => prisma.complaintSyncState.upsert({ where: { id: stateId }, create: { id: stateId, ...patch }, update: patch })

  async function linkedIds() {
    const users = await prisma.user.findMany({
      where: { AND: [where, { role: { in: [...ATTENDANCE_ROLES] }, isActive: true, employeeId: { not: null } }] },
      select: { employeeId: true },
    })
    return [...new Set(users.map((u) => u.employeeId))]
  }

  async function saveMonth(employeeId, month, days) {
    // A month with no days at all says nothing about them: keep what we have.
    if (!days.length) return 0
    const [y, m] = month.split('-').map(Number)
    const range = { gte: asDate(`${month}-01`), lt: new Date(Date.UTC(y, m, 1)) }
    const have = new Map((await prisma.hrmsDay.findMany({ where: { employeeId, date: range } })).map((r) => [dayKey(r.date), r]))
    const writes = []
    for (const d of days) {
      const data = { items: d.items, ...punchTimes(d.date, d.items, now()) }
      const old = have.get(d.date)
      if (old && old.items.join('\n') === data.items.join('\n') && same(old.inAt, data.inAt) && same(old.outAt, data.outAt)) continue
      const key = { employeeId, date: asDate(d.date) }
      writes.push(prisma.hrmsDay.upsert({ where: { employeeId_date: key }, create: { ...key, ...data }, update: data }))
    }
    const listed = new Set(days.map((d) => d.date))
    const gone = [...have].filter(([k]) => !listed.has(k)).map(([, r]) => r.id)
    if (gone.length) writes.push(prisma.hrmsDay.deleteMany({ where: { id: { in: gone } } }))
    if (writes.length) await prisma.$transaction(writes)
    return writes.length
  }

  const savePerson = (employeeId, data) => prisma.hrmsPerson.upsert({ where: { employeeId }, create: { employeeId, ...data }, update: data })

  async function pass() {
    const startedAt = now()
    const month = istDay(startedAt).slice(0, 7)
    const state = await readState()
    const withPrevious = !state?.lastReconcileAt || startedAt - state.lastReconcileAt >= PREVIOUS_EVERY_MS
    const out = { ok: true, people: 0, notFound: 0, failed: 0, written: 0 }
    try {
      const ids = await linkedIds()
      // Nobody linked yet: nothing to sign in for.
      const book = ids.length ? await client.open() : null
      // Some codes there are typed Eth10, some ETH11: case never tells two people apart.
      const known = new Map((book?.people() ?? []).filter((p) => p.code).map((p) => [p.code.toLowerCase(), p]))
      let inARow = 0
      for (const id of ids) {
        const person = known.get(id.trim().toLowerCase())
        if (!person) {
          await savePerson(id, { found: false, name: null, leftOn: null, syncedAt: now() })
          out.notFound += 1
          continue
        }
        try {
          const current = await book.read(person.code, month)
          if (!current) {
            out.failed += 1
            continue
          }
          out.written += await saveMonth(id, month, current.days)
          await savePerson(id, { found: true, name: person.name, leftOn: current.leftOn ? asDate(current.leftOn) : null, syncedAt: now() })
          if (withPrevious) {
            const before = await book.read(person.code, previousMonth(month))
            if (before) out.written += await saveMonth(id, previousMonth(month), before.days)
          }
          out.people += 1
          inARow = 0
        } catch (err) {
          // One slow page is one person's problem; three in a row is the HRMS's.
          if (!(err instanceof HrmsRequestError) || ++inARow >= MAX_FAILURES_IN_A_ROW) throw err
          out.failed += 1
        }
      }
    } catch (err) {
      if (err instanceof HrmsLoginError) pausedUntil = now().getTime() + LOGIN_PAUSE_MS
      if (!KNOWN.some((E) => err instanceof E)) console.error('HRMS sync:', err?.message)
      const failures = (state?.consecutiveFailures ?? 0) + 1
      await record({ state: failures >= 3 ? 'DEGRADED' : 'OK', consecutiveFailures: failures, lastError: fixedMessage(err), lastRunAt: startedAt })
      return { ...out, ok: false, error: fixedMessage(err) }
    }
    const lastError = out.failed ? `${out.failed} ${out.failed === 1 ? 'person' : 'people'} could not be read` : null
    await record({ state: 'OK', consecutiveFailures: 0, lastError, lastRunAt: startedAt, lastOkAt: now(), ...(withPrevious && out.people && { lastReconcileAt: startedAt }) })
    return out
  }

  /** One run at a time: a call while one runs gets that run's result. */
  function run() {
    running ??= pass().finally(() => {
      running = null
    })
    return running
  }

  function schedule(ms) {
    if (stopped) return
    timer = setTimeout(async () => {
      if (now().getTime() >= pausedUntil) await run().catch((err) => console.error('HRMS sync failed:', err?.message))
      schedule(HRMS_SYNC_MS)
    }, ms)
    timer.unref?.()
  }

  return {
    enabled: client.enabled,
    run,
    isRunning: () => running !== null,
    state: readState,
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

let shared
export const getHrmsSync = () => (shared ??= createHrmsSync())
