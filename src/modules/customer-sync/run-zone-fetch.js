import { customerIdentity, matchBuildingNames, normaliseMobile } from '../../lib/customers.js'
import { resolveBuildings, sameZone, toImportFields } from '../../lib/synnefo/map-rows.js'
import { SynnefoLayoutError, SynnefoLoginError, SynnefoRequestError } from '../../lib/synnefo/errors.js'
import { importRowSchema } from '../customers/customer.schemas.js'

const PAGE_SIZE = 25
const IMPORT_CHUNK = 1000
const REPORT_CAP = 500

/** A planned stop: its message is fixed text, safe to store and log. */
class StopRun extends Error {}

const capped = (report, key, list) => {
  report[key] = list.slice(0, REPORT_CAP)
  report[`${key}Total`] = list.length
}

/** `field: message` from the first zod issue. */
const schemaReason = (issue) =>
  issue ? `${issue.path.join('.')}: ${issue.message}` : 'Invalid row'

const isActive = (status) => String(status ?? '').trim().toLowerCase() === 'active'

/** Per-step row counts for the report; the empty run gets all zeros. */
const emptyBreakdown = () => ({
  read: 0,
  otherZones: 0,
  notActive: { total: 0, byStatus: {} },
  activeInZone: 0,
  buildingNotFound: 0,
  buildingAmbiguous: 0,
  invalid: 0,
  duplicate: 0,
  importSkipped: 0,
  created: 0,
  updated: 0,
  unchanged: 0,
  noLongerActive: 0,
})

/**
 * Reads one zone's customers (all statuses; only Active rows are written) from Synnefo page by page, checks the read
 * is complete, resolves buildings and upserts through the customer import
 * rules. Owns the run row's lifecycle: RUNNING → DONE or FAILED, always with
 * `finishedAt`. Nothing is written unless every page was read and the row
 * count matches Synnefo's latest total. Never throws.
 *
 * Request spacing is the client's job; this function never sleeps.
 *
 * @param {{
 *   run: { id: string, zoneName: string, dryRun: boolean, startedById: string | null },
 *   client: { fetchZonePage: (args: { zoneName: string, page: number }) => Promise<{ total: number, rows: object[] }> },
 *   repo: { updateRun: Function, listUsernames: Function, listActiveInZone: Function, listBuildingsForLookup: Function },
 *   customerService: { importCustomers: Function },
 *   recordLog: (entry: object) => unknown,
 *   now?: () => number, timeLimitMs?: number, maxPages?: number, maxConsecutiveErrors?: number, shouldStop?: () => boolean,
 *   onPreviewRows?: (preview: { rows: object[], breakdown: object, report: object }) => unknown,
 * }} deps
 * `onPreviewRows` gets, after a DONE dry run, exactly the rows a real run would have imported.
 * @returns {Promise<{ loginFailed?: true }>} `loginFailed` tells the queue to stop
 */
export async function runZoneFetch({
  run,
  client,
  repo,
  customerService,
  recordLog,
  now = Date.now,
  timeLimitMs = 900_000,
  maxPages = 400,
  maxConsecutiveErrors = 3,
  shouldStop = () => false,
  onPreviewRows,
}) {
  const zoneName = run.zoneName
  const dryRun = Boolean(run.dryRun)
  const startedAt = now()
  let loginFailed = false

  // Fire-and-forget, like systemLogService.recordLog itself; dry runs log nothing.
  // A failing callback must not fail a finished preview.
  const keepPreview = (preview) => {
    if (!dryRun || !onPreviewRows) return
    try {
      onPreviewRows(preview)
    } catch {
      // saving later just falls back to a fresh fetch
    }
  }

  const log = (entry) => {
    if (dryRun) return
    try {
      Promise.resolve(recordLog({ userId: run.startedById ?? null, module: 'CustomerSync', ...entry })).catch(() => {})
    } catch {
      // logging must never end the run
    }
  }

  /** One page, retrying request errors until `maxConsecutiveErrors` in a row. */
  let consecutiveErrors = 0
  async function fetchPage(page) {
    for (;;) {
      if (shouldStop()) throw new StopRun('Server restarted')
      if (now() - startedAt > timeLimitMs) throw new StopRun('Took too long — stopped after 15 minutes')
      try {
        const out = await client.fetchZonePage({ zoneName, page })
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

    // ── Read every page ──
    const first = await fetchPage(1)
    const pagesTotal = Math.ceil(first.total / PAGE_SIZE)
    let latestTotal = first.total
    const gridRows = [...first.rows]
    const progress = (pagesDone) =>
      repo.updateRun(run.id, { pagesDone, pagesTotal, rowsTotal: latestTotal, rowsRead: gridRows.length })
    await progress(1)

    if (first.total === 0) {
      await repo.updateRun(run.id, {
        status: 'DONE',
        error: null,
        finishedAt: new Date(now()),
        createdCount: 0,
        updatedCount: 0,
        unchangedCount: 0,
        skippedCount: 0,
        report: { empty: true, breakdown: emptyBreakdown() },
      })
      keepPreview({ rows: [], breakdown: emptyBreakdown(), report: { empty: true, breakdown: emptyBreakdown() } })
      log({ action: 'Finish', description: `Synnefo fetch ${zoneName}: no customers found`, newValue: { zoneName, counts: { created: 0, updated: 0, unchanged: 0, skipped: 0 } }, status: 'SUCCESS' })
      return
    }
    if (pagesTotal > maxPages) {
      throw new StopRun(`Zone too large (${first.total} rows in Synnefo) — pick a narrower zone`)
    }
    // Never ask for a page past pagesTotal (from page 1), even if the total grows.
    for (let page = 2; page <= pagesTotal; page++) {
      const out = await fetchPage(page)
      latestTotal = out.total
      gridRows.push(...out.rows)
      await progress(page)
      // Stricter than "compare at the end": a total that moves (up OR down)
      // shifts rows across pages, so an Active customer can be skipped while
      // rowsRead still equals the new total.
      if (out.total !== first.total) throw new StopRun('Synnefo changed during the read — fetch again')
    }
    if (gridRows.length !== latestTotal) throw new StopRun('Synnefo changed during the read — fetch again')

    // ── Keep this zone's Active rows; the rest are counted, not written ──
    const kept = []
    const otherZones = new Map()
    const breakdown = emptyBreakdown()
    breakdown.read = gridRows.length
    gridRows.forEach((gridRow, index) => {
      const zone = String(gridRow['Zone Name'] ?? '').trim()
      const inZone = sameZone(zone, zoneName)
      if (inZone && isActive(gridRow.Status)) {
        breakdown.activeInZone += 1
        kept.push(toImportFields(gridRow, index))
        return
      }
      const status = String(gridRow.Status ?? '').trim()
      if (!inZone) breakdown.otherZones += 1
      else {
        const statusLabel = status || '(blank)'
        breakdown.notActive.total += 1
        breakdown.notActive.byStatus[statusLabel] = (breakdown.notActive.byStatus[statusLabel] ?? 0) + 1
      }
      const label = inZone ? `${zone} (status ${status || 'blank'})` : zone
      otherZones.set(label, (otherZones.get(label) ?? 0) + 1)
    })

    // ── Buildings: stored username wins, else match the building name ──
    const usernames = [...new Set(kept.map((r) => r.username).filter(Boolean))]
    const stored = usernames.length ? await repo.listUsernames(usernames) : []
    const storedByUsername = new Map(stored.map((s) => [s.username, s]))
    const names = [
      ...new Set(kept.filter((r) => !(r.username && storedByUsername.has(r.username))).map((r) => r.buildingName).filter(Boolean)),
    ]
    const lookup = names.length ? matchBuildingNames(names, await repo.listBuildingsForLookup()) : {}
    const { ready, unresolved, moveFlags } = resolveBuildings({ rows: kept, storedByUsername, lookup, zoneName })

    // ── Same row checks as the HTTP import; a bad row is a skip, not a failed write ──
    for (const g of unresolved) {
      if (g.reason === 'Building not found') breakdown.buildingNotFound += g.rows
      else breakdown.buildingAmbiguous += g.rows
    }
    const valid = []
    const preSkipped = []
    for (const { buildingName: _buildingName, ...fields } of ready) {
      const parsed = importRowSchema.safeParse(fields)
      if (parsed.success) valid.push(parsed.data)
      else {
        breakdown.invalid += 1
        preSkipped.push({
          row: fields.row,
          name: fields.name || fields.username || `row ${fields.row}`,
          reason: schemaReason(parsed.error.issues[0]),
        })
      }
    }

    // ── One identity once across the whole read ──
    // importCustomers only spots duplicates inside one call; a zone can span
    // several 1,000-row chunks, so repeats (rows shifting across a page
    // boundary) are dropped here with the same reason, using the same identity
    // (username, else building + normalised mobile).
    const unique = []
    const seen = new Set()
    for (const row of valid) {
      if (row.username || normaliseMobile(row.mobile)) {
        const identity = customerIdentity(row)
        if (seen.has(identity)) {
          breakdown.duplicate += 1
          preSkipped.push({ row: row.row, name: row.name || row.username || `row ${row.row}`, reason: 'Duplicate in this file' })
          continue
        }
        seen.add(identity)
      }
      unique.push(row)
    }

    if (shouldStop()) throw new StopRun('Server restarted')

    // ── Write (or preview) in route-sized chunks ──
    let createdCount = 0
    let updatedCount = 0
    let unchangedCount = 0
    const skipped = [...preSkipped]
    const flagged = []
    for (let i = 0; i < unique.length; i += IMPORT_CHUNK) {
      const res = await customerService.importCustomers(unique.slice(i, i + IMPORT_CHUNK), { id: run.startedById }, { dryRun })
      createdCount += res.createdCount
      updatedCount += res.updatedCount
      unchangedCount += res.unchangedCount
      breakdown.importSkipped += res.skipped.length
      skipped.push(...res.skipped)
      flagged.push(...res.flagged)
    }
    flagged.push(...moveFlags)
    breakdown.created = createdCount
    breakdown.updated = updatedCount
    breakdown.unchanged = unchangedCount

    // ── Stored Active customers in this zone that Synnefo no longer lists ──
    const fetched = new Set(usernames)
    const noLongerActive = (await repo.listActiveInZone(zoneName))
      // A stored customer with no username can never be matched against Synnefo.
      .filter((c) => c.username && !fetched.has(c.username))
      .map((c) => ({ id: c.id, name: c.name, mobile: c.mobile, buildingName: c.building?.buildingName ?? null }))

    // skippedCount = schema-invalid skips + importCustomers skips + rows whose
    // building could not be resolved. The unresolved rows are listed by
    // building under `unresolvedBuildings`, not in `skipped`, but they are
    // still counted here — they were read and not written.
    const unresolvedRows = unresolved.reduce((sum, g) => sum + g.rows, 0)
    const skippedCount = skipped.length + unresolvedRows

    breakdown.noLongerActive = noLongerActive.length

    const report = {}
    capped(report, 'skipped', skipped)
    capped(report, 'flagged', flagged)
    capped(report, 'unresolvedBuildings', unresolved)
    capped(report, 'otherZones', [...otherZones].map(([zone, rows]) => ({ zone, rows })))
    capped(report, 'noLongerActive', noLongerActive)
    report.breakdown = breakdown

    await repo.updateRun(run.id, {
      status: 'DONE',
      error: null,
      finishedAt: new Date(now()),
      createdCount,
      updatedCount,
      unchangedCount,
      skippedCount,
      report,
    })
    keepPreview({ rows: unique, breakdown, report })
    // Counts only: no names, mobiles or usernames in the system log.
    log({
      action: 'Finish',
      description: `Synnefo fetch ${zoneName}: ${createdCount} created, ${updatedCount} updated, ${unchangedCount} unchanged, ${skippedCount} skipped`,
      newValue: { zoneName, counts: { created: createdCount, updated: updatedCount, unchanged: unchangedCount, skipped: skippedCount } },
      status: 'SUCCESS',
    })
  } catch (err) {
    const message = err instanceof StopRun ? err.message : 'Unexpected error'
    if (!(err instanceof StopRun)) {
      // The error's own message could quote row data; keep only its name and stack frames.
      const frames = String(err?.stack ?? '').split('\n').slice(1).join('\n')
      console.error(`Synnefo fetch ${zoneName}: unexpected ${err?.name ?? 'error'}\n${frames}`)
    }
    try {
      await repo.updateRun(run.id, { status: 'FAILED', error: message, finishedAt: new Date(now()) })
    } catch (writeErr) {
      console.error(`Synnefo fetch ${zoneName}: could not mark the run FAILED:`, writeErr?.name)
    }
    log({
      action: 'Finish',
      description: `Synnefo fetch ${zoneName} failed: ${message}`,
      newValue: { zoneName },
      status: 'FAILED',
      errorMessage: message,
    })
    if (loginFailed) return { loginFailed: true }
  }
  return {}
}
