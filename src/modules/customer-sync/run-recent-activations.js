import { istDay, addDays } from '../../lib/visit-plan.js'
import { SynnefoLayoutError, SynnefoLoginError, SynnefoRequestError } from '../../lib/synnefo/errors.js'
import { collectActive, newBreakdown, writeRows } from './run-all-fetch.js'

/**
 * Today's activations, live (owner, 4 Dec 2026). Synnefo's Active customer list is ordered newest activation first
 * (checked 4 Dec: pages 1–4 ran 04-12 down to 25-11), so the top few pages hold today's and yesterday's activations.
 * Reads from page 1 until a row was activated before yesterday (IST) — usually one or two pages — and writes the
 * rows from today and yesterday with the nightly pull's rules (`writeRows`). Never deletes: that stays the nightly
 * pull's job. Skips while a whole pull is running (it writes the same rows).
 *
 * Synnefo's own activation-date filter is broken (HTTP 500 or ignored, checked 4 Dec), hence the walk from the top.
 *
 * @returns {Promise<{ ok: true, read: number, created: number, updated: number } | { ok: false, skipped?: string, error?: string }>}
 */
export async function runRecentActivations({ client, repo, now = Date.now, maxPages = 8 }) {
  if (await repo.hasRunningPull()) return { ok: false, skipped: 'A whole pull is running' }
  // Yesterday too: a customer activated at 23:55 is still caught by the first pass after midnight.
  const fromDay = addDays(istDay(new Date(now())), -1)
  const recent = []
  try {
    for (let page = 1; page <= maxPages; page++) {
      const { rows } = await client.fetchActivePage({ page })
      let older = false
      for (const row of rows) {
        const fields = collectActive([row], newBreakdown(1)).values().next().value
        const at = fields?.planActivatedAt
        if (at && istDay(at) < fromDay) {
          older = true
          continue
        }
        if (at) recent.push(row)
      }
      if (older || rows.length === 0) break
    }
  } catch (err) {
    if (err instanceof SynnefoLoginError) return { ok: false, error: 'Synnefo login failed' }
    if (err instanceof SynnefoLayoutError) return { ok: false, error: 'Synnefo page layout changed' }
    if (err instanceof SynnefoRequestError) return { ok: false, error: 'Synnefo did not respond' }
    throw err
  }

  const breakdown = newBreakdown(recent.length)
  const byUsername = collectActive(recent, breakdown)
  if (byUsername.size === 0) return { ok: true, read: 0, created: 0, updated: 0 }
  const stored = new Map((await repo.listCustomersForSync()).map((c) => [c.username, c]))
  const { updatedCount } = await writeRows({ byUsername, stored, repo, breakdown })
  if (breakdown.created) repo.forgetScopeCache?.()
  return { ok: true, read: byUsername.size, created: breakdown.created, updated: updatedCount }
}

/** Every 15 minutes, first pass after 2 minutes. One pass at a time. Never throws. */
export function createRecentActivations({ client, repo, intervalMs = 15 * 60_000, log = console }) {
  let timer = null
  let first = null
  let busy = false
  async function tick() {
    if (busy) return
    busy = true
    try {
      const r = await runRecentActivations({ client, repo })
      if (r.ok && (r.created || r.updated)) log.log(`Recent activations: ${r.created} new, ${r.updated} updated`)
      if (!r.ok && r.error) log.error(`Recent activations: ${r.error}`)
    } catch (err) {
      log.error('Recent activations failed:', err?.name)
    } finally {
      busy = false
    }
  }
  return {
    start() {
      first = setTimeout(tick, 120_000)
      first.unref?.()
      timer = setInterval(tick, intervalMs)
      timer.unref?.()
    },
    stop() {
      clearTimeout(first)
      clearInterval(timer)
    },
    tick,
  }
}
