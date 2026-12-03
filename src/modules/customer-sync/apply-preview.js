const IMPORT_CHUNK = 1000

/**
 * Writes a stored preview's rows for a real run, without touching Synnefo.
 * Owns the run row: RUNNING → DONE or FAILED. Never throws.
 *
 * @param {{
 *   run: { id: string, zoneName: string, startedById: string | null },
 *   previewEntry: { zoneName: string, rows: object[], breakdown: object, report: object, at: number },
 *   previewRunId: string,
 *   repo: { updateRun: Function, findRun: Function },
 *   customerService: { importCustomers: Function },
 *   recordLog: (entry: object) => unknown,
 *   now?: () => number,
 * }} deps
 */
export async function applyPreview({ run, previewEntry, previewRunId, repo, customerService, recordLog, now = Date.now }) {
  const zoneName = run.zoneName
  const log = (entry) => {
    try {
      Promise.resolve(recordLog({ userId: run.startedById ?? null, module: 'CustomerSync', ...entry })).catch(() => {})
    } catch {
      // logging must never end the run
    }
  }

  try {
    await repo.updateRun(run.id, { status: 'RUNNING', startedAt: new Date(now()) })
    const preview = (await repo.findRun(previewRunId)) ?? {}

    const rows = previewEntry.rows ?? []
    let created = 0
    let updated = 0
    let unchanged = 0
    let importSkipped = 0
    for (let i = 0; i < rows.length; i += IMPORT_CHUNK) {
      const res = await customerService.importCustomers(rows.slice(i, i + IMPORT_CHUNK), { id: run.startedById }, { dryRun: false })
      created += res.createdCount
      updated += res.updatedCount
      unchanged += res.unchangedCount
      importSkipped += res.skipped.length
    }

    // Same rule as a fetched run: pre-import skips + unresolved rows + import skips.
    const pre = previewEntry.breakdown ?? {}
    const skippedCount =
      (pre.invalid ?? 0) + (pre.duplicate ?? 0) + (pre.buildingNotFound ?? 0) + (pre.buildingAmbiguous ?? 0) + importSkipped

    const report = {
      ...previewEntry.report,
      breakdown: { ...previewEntry.breakdown, created, updated, unchanged, importSkipped },
      fromPreview: { runId: previewRunId, at: new Date(previewEntry.at).toISOString() },
    }

    await repo.updateRun(run.id, {
      status: 'DONE',
      error: null,
      finishedAt: new Date(now()),
      createdCount: created,
      updatedCount: updated,
      unchangedCount: unchanged,
      skippedCount,
      pagesDone: preview.pagesDone ?? 0,
      pagesTotal: preview.pagesTotal ?? null,
      rowsRead: preview.rowsRead ?? 0,
      rowsTotal: preview.rowsTotal ?? null,
      report,
    })
    // Counts only: no names, mobiles or usernames in the system log.
    log({
      action: 'Finish',
      description: `Synnefo fetch ${zoneName} (saved from preview): ${created} created, ${updated} updated, ${unchanged} unchanged, ${skippedCount} skipped`,
      newValue: { zoneName, fromPreview: previewRunId, counts: { created, updated, unchanged, skipped: skippedCount } },
      status: 'SUCCESS',
    })
  } catch (err) {
    const frames = String(err?.stack ?? '').split('\n').slice(1).join('\n')
    console.error(`Synnefo save-from-preview ${zoneName}: unexpected ${err?.name ?? 'error'}\n${frames}`)
    try {
      await repo.updateRun(run.id, { status: 'FAILED', error: 'Unexpected error', finishedAt: new Date(now()) })
    } catch (writeErr) {
      console.error(`Synnefo save-from-preview ${zoneName}: could not mark the run FAILED:`, writeErr?.name)
    }
    log({
      action: 'Finish',
      description: `Synnefo fetch ${zoneName} (saved from preview) failed: Unexpected error`,
      newValue: { zoneName, fromPreview: previewRunId },
      status: 'FAILED',
      errorMessage: 'Unexpected error',
    })
  }
  return {}
}
