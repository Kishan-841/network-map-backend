import { matchBuildingNames, mergeCustomerUpdate, normaliseMobile, pickBuildingByZone } from '../../lib/customers.js'
import { toImportFields } from '../../lib/synnefo/map-rows.js'
import { SynnefoLayoutError, SynnefoLoginError, SynnefoRequestError } from '../../lib/synnefo/errors.js'

/** `CustomerSyncRun.zoneName` of a whole-Synnefo run. */
export const ALL_ZONES = '*'

const PAGE_SIZE = 25
/** Deletes only when the read holds at least this share of the customers we store (a short read is a Synnefo problem). */
const MIN_SHARE = 0.9

/**
 * Most customers one pull may delete: 200, or 2 % of those stored if more (final review #4). Normal churn is tens a night;
 * more means Synnefo's filter or grid changed — skip the deletes and say so on the ADMIN card instead.
 */
export const deleteCap = (storedCount) => Math.max(200, Math.ceil(0.02 * storedCount))

class StopRun extends Error {}

const isActive = (status) => String(status ?? '').trim().toLowerCase() === 'active'

/** The Synnefo fields a pull writes — everything else (wing, PON, OLT, connection) is ours and kept. */
function toCustomerData(row) {
  const { row: _row, buildingName: _b, ...fields } = row
  return {
    ...fields,
    username: row.username,
    name: row.name || row.username,
    mobile: normaliseMobile(row.mobile) ?? '',
    synnefoBuilding: row.buildingName,
  }
}

export const newBreakdown = (read) => ({
  read, active: 0, noUsername: 0, duplicate: 0, created: 0, updated: 0, unchanged: 0, matched: 0, noBuilding: 0, deleted: 0,
})

/** Active grid rows with a username → import fields, one per username (the later row wins). Counts into `breakdown`. */
export function collectActive(gridRows, breakdown) {
  const byUsername = new Map()
  gridRows.forEach((gridRow, index) => {
    if (!isActive(gridRow.Status)) return
    breakdown.active += 1
    const row = toImportFields(gridRow, index)
    if (!row.username) {
      breakdown.noUsername += 1
      return
    }
    if (byUsername.has(row.username)) breakdown.duplicate += 1
    byUsername.set(row.username, row)
  })
  return byUsername
}

/**
 * Writes collected rows the way every Synnefo read does (the nightly pull and the 15-minute activations read, 4 Dec 2026):
 * new → created with its building matched by name (one match, or one by zone) else none; stored (`stored`: username → row)
 * → changed Synnefo fields updated (a blank cell never erases), and a building set only if it had none.
 * @returns {Promise<{ updatedCount: number }>} a row whose only change was getting its building counts as updated
 */
export async function writeRows({ byUsername, stored, repo, breakdown }) {
  const needBuilding = [...byUsername.values()].filter((r) => r.buildingName && !stored.get(r.username)?.buildingId)
  const lookup = needBuilding.length
    ? matchBuildingNames([...new Set(needBuilding.map((r) => r.buildingName))], await repo.listBuildingsForLookup())
    : {}
  const buildingFor = (row) => {
    const matches = row.buildingName ? (lookup[row.buildingName]?.matches ?? []) : []
    if (matches.length === 1) return matches[0].id
    return matches.length > 1 ? (pickBuildingByZone(matches, row.networkZone)?.id ?? null) : null
  }

  const creates = []
  const updates = []
  const setBuildings = []
  for (const row of byUsername.values()) {
    const data = toCustomerData(row)
    const old = stored.get(row.username)
    if (!old) {
      const buildingId = buildingFor(row)
      if (!buildingId) breakdown.noBuilding += 1
      creates.push({ ...data, buildingId })
      continue
    }
    const { data: changed, changed: isChanged } = mergeCustomerUpdate(old, data)
    if (isChanged) updates.push({ id: old.id, data: changed })
    let buildingId = old.buildingId
    if (!buildingId) {
      buildingId = buildingFor(row)
      if (buildingId) setBuildings.push({ id: old.id, buildingId })
    }
    if (!buildingId) breakdown.noBuilding += 1
    const gotBuilding = !old.buildingId && Boolean(buildingId)
    if (!isChanged && !gotBuilding) breakdown.unchanged += 1
  }
  breakdown.created = await repo.createCustomers(creates)
  breakdown.updated = await repo.updateCustomers(updates)
  breakdown.matched = await repo.setBuildingsIfNone(setBuildings)
  return { updatedCount: breakdown.updated + setBuildings.filter((s) => !updates.some((u) => u.id === s.id)).length }
}

/**
 * Every Active Synnefo customer, all zones, into our DB (spec 2026-12-03-synnefo-all-customers). Synnefo is the only source:
 *
 * 1. Reads every page (`client.fetchActivePage`). If the total moves meanwhile (live activations), what was read is still
 *    written but nothing is deleted.
 * 2. Per Active row with a username: new → created, building matched by name (one match, or one by zone) else none; stored →
 *    changed Synnefo fields updated (a blank cell never erases), and a building set only if it had none.
 * 3. Customers (inside `deleteScope`) Synnefo no longer lists are deleted — only after a steady read holding ≥ 90 % of the customers we
 *    store there. Their complaints go with them (FK cascade).
 *
 * Owns the run row: RUNNING → DONE | FAILED with `finishedAt`. Never throws. Counts only in logs, never names or mobiles.
 *
 * @returns {Promise<{ loginFailed?: true }>}
 */
export async function runAllFetch({
  run,
  client,
  repo,
  recordLog,
  now = Date.now,
  timeLimitMs = 5_400_000,
  maxPages = 1200,
  maxConsecutiveErrors = 3,
  shouldStop = () => false,
  deleteScope = {},
  maxDeletes = deleteCap,
}) {
  const startedAt = now()
  let loginFailed = false
  const log = (entry) => {
    try {
      Promise.resolve(recordLog({ userId: run.startedById ?? null, module: 'CustomerSync', ...entry })).catch(() => {})
    } catch {
      // logging never ends the run
    }
  }

  let consecutiveErrors = 0
  async function fetchPage(page) {
    for (;;) {
      if (shouldStop()) throw new StopRun('Server restarted')
      if (now() - startedAt > timeLimitMs) throw new StopRun(`Took too long — stopped after ${Math.round(timeLimitMs / 60000)} minutes`)
      try {
        const out = await client.fetchActivePage({ page })
        consecutiveErrors = 0
        return out
      } catch (err) {
        if (err instanceof SynnefoLoginError) {
          loginFailed = true
          throw new StopRun('Synnefo login failed')
        }
        if (err instanceof SynnefoLayoutError) throw new StopRun('Synnefo page layout changed')
        if (!(err instanceof SynnefoRequestError)) throw err
        consecutiveErrors += 1
        if (consecutiveErrors >= maxConsecutiveErrors) throw new StopRun('Synnefo did not respond')
      }
    }
  }

  try {
    await repo.updateRun(run.id, { status: 'RUNNING', startedAt: new Date(startedAt) })

    // ── 1. Read every page ──
    const first = await fetchPage(1)
    const pagesTotal = Math.max(1, Math.ceil(first.total / PAGE_SIZE))
    if (pagesTotal > maxPages) throw new StopRun(`Too many rows in Synnefo (${first.total}) — raise the page limit`)
    const gridRows = [...first.rows]
    const progress = (pagesDone) => repo.updateRun(run.id, { pagesDone, pagesTotal, rowsTotal: first.total, rowsRead: gridRows.length })
    await progress(1)
    // Customers are activated all day, so the total may move during a ~20-minute read. Rows then shift across pages: one
    // can be read twice (kept once, by username) or missed (picked up next run). What was read is still written, but a
    // moving read deletes nothing — a missed row must never look like a customer who left.
    let moved = false
    for (let page = 2; page <= pagesTotal; page++) {
      const out = await fetchPage(page)
      gridRows.push(...out.rows)
      if (out.total !== first.total) moved = true
      if (page % 10 === 0 || page === pagesTotal) await progress(page)
    }
    if (gridRows.length !== first.total) moved = true

    // ── 2. Active rows with a username, one per username ──
    const breakdown = newBreakdown(gridRows.length)
    const byUsername = collectActive(gridRows, breakdown)
    if (shouldStop()) throw new StopRun('Server restarted')

    // ── Buildings: only for rows that have none yet ──
    const stored = new Map((await repo.listCustomersForSync()).map((c) => [c.username, c]))
    // Delete candidates and the 90 % guard are measured on what we stored BEFORE this pull wrote anything.
    const inScope = await repo.listForDelete(deleteScope)
    const { updatedCount } = await writeRows({ byUsername, stored, repo, breakdown })

    // ── 3. Synnefo is the source: drop who it no longer lists ──
    const report = { breakdown, deleteSkipped: null }
    const storedCount = inScope.filter((c) => c.username).length
    // A username read twice means rows slid across a page boundary — and then another may have been missed, even when the
    // total never moved (one customer left and one joined mid-read; final review #1).
    if (breakdown.duplicate > 0) moved = true
    const goneIds = inScope.filter((c) => !c.username || !byUsername.has(c.username)).map((c) => c.id)
    if (moved) {
      report.deleteSkipped = 'Synnefo changed during the read (customers activated meanwhile) — nothing deleted this time'
    } else if (byUsername.size < MIN_SHARE * storedCount) {
      report.deleteSkipped = `Only ${byUsername.size} Active customers read against ${storedCount} stored — nothing deleted`
    } else if (goneIds.length > maxDeletes(storedCount)) {
      report.deleteSkipped = `${goneIds.length} customers no longer in Synnefo — more than the ${maxDeletes(storedCount)} one pull may remove; nothing deleted (check Synnefo, then delete by hand)`
    } else {
      breakdown.deleted = await repo.deleteCustomers(goneIds)
    }

    repo.forgetScopeCache?.()
    const skippedCount = breakdown.noUsername + breakdown.duplicate
    await repo.updateRun(run.id, {
      status: 'DONE',
      error: null,
      finishedAt: new Date(now()),
      createdCount: breakdown.created,
      updatedCount,
      unchangedCount: breakdown.unchanged,
      skippedCount,
      report,
    })
    log({
      action: 'Finish',
      description: `Synnefo customers: ${breakdown.created} created, ${updatedCount} updated, ${breakdown.deleted} deleted, ${breakdown.noBuilding} without a building`,
      newValue: { zoneName: ALL_ZONES, counts: { ...breakdown } },
      status: 'SUCCESS',
    })
  } catch (err) {
    const message = err instanceof StopRun ? err.message : 'Unexpected error'
    if (!(err instanceof StopRun)) {
      // The error text could quote row data; keep its name and stack frames only.
      const frames = String(err?.stack ?? '').split('\n').slice(1).join('\n')
      console.error(`Synnefo customers: unexpected ${err?.name ?? 'error'}\n${frames}`)
    }
    try {
      await repo.updateRun(run.id, { status: 'FAILED', error: message, finishedAt: new Date(now()) })
    } catch (writeErr) {
      console.error('Synnefo customers: could not mark the run FAILED:', writeErr?.name)
    }
    log({ action: 'Finish', description: `Synnefo customers failed: ${message}`, newValue: { zoneName: ALL_ZONES }, status: 'FAILED', errorMessage: message })
    if (loginFailed) return { loginFailed: true }
  }
  return {}
}
