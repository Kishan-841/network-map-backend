import { ApiError } from '../../lib/api-error.js'
import { foldBuildingName } from '../../lib/customers.js'
import { getSynnefoClient } from '../../lib/synnefo/client.js'
import { customerSyncRepository } from './customer-sync.repository.js'
import { applyFrom as runtimeApplyFrom, pendingApply as runtimePending, syncQueue } from './customer-sync.runtime.js'
import { previewStore } from './preview-store.js'

export function createCustomerSyncService({
  repo,
  queue,
  enabled,
  getStore = () => previewStore,
  applyFrom = runtimeApplyFrom,
  pendingApply = runtimePending,
}) {
  const ensureEnabled = () => {
    if (!enabled) throw new ApiError(503, 'SYNNEFO_DISABLED', 'Synnefo is not configured')
  }
  // Serialises find-or-create so two POSTs cannot both miss an open run
  // (one process, so an in-process chain is enough).
  let chain = Promise.resolve()

  return {
    async listZones() {
      ensureEnabled()
      const [zones, last] = await Promise.all([repo.zonePicker(), repo.lastRunsByZone()])
      return zones.map((z) => {
        const run = last.get(foldBuildingName(z.name))
        return {
          ...z,
          lastRun: run
            ? {
                id: run.id,
                status: run.status,
                finishedAt: run.finishedAt,
                createdCount: run.createdCount,
                updatedCount: run.updatedCount,
                dryRun: run.dryRun,
              }
            : null,
        }
      })
    },

    async startRuns({ zoneNames, dryRun }, actor) {
      ensureEnabled()
      const seen = new Set()
      const names = []
      for (const raw of zoneNames) {
        const name = String(raw).trim()
        const key = foldBuildingName(name)
        if (!name || seen.has(key)) continue
        seen.add(key)
        names.push(name)
      }
      const work = chain.then(async () => {
        const runs = []
        for (const zoneName of names) {
          const open = await repo.findOpenRun(zoneName, dryRun)
          runs.push(open ?? (await repo.createRun({ zoneName, dryRun, startedById: actor?.id })))
        }
        return runs
      })
      chain = work.catch(() => {})
      const runs = await work
      queue.kick()
      return runs
    },

    /**
     * Saves a finished preview's rows as a real run (no second Synnefo read).
     * Returns { run, created }: an existing apply run for this preview is reused.
     */
    async applyPreview(previewRunId, actor) {
      ensureEnabled()
      const work = chain.then(async () => {
        const preview = await repo.findRun(previewRunId)
        if (!preview) throw ApiError.notFound('Sync run not found')
        if (preview.status !== 'DONE' || !preview.dryRun) {
          throw new ApiError(409, 'NOT_A_PREVIEW', 'Only a finished preview can be saved')
        }
        // Checked before expiry: a saved preview's rows are gone from the store.
        for (const [runId, fromId] of applyFrom) {
          if (fromId !== previewRunId) continue
          const existing = await repo.findRun(runId)
          if (existing && ['QUEUED', 'RUNNING', 'DONE'].includes(existing.status)) return { run: existing, created: false }
        }
        if (!getStore().has(previewRunId)) {
          throw new ApiError(410, 'PREVIEW_EXPIRED', 'This preview has expired — fetch again')
        }
        const run = await repo.createRun({ zoneName: preview.zoneName, dryRun: false, startedById: actor?.id })
        applyFrom.set(run.id, previewRunId)
        // Claim the rows now: waiting in the queue must not let them expire.
        pendingApply.set(run.id, { previewRunId, entry: getStore().take(previewRunId) })
        return { run, created: true }
      })
      chain = work.catch(() => {})
      const out = await work
      if (out.created) queue.kick()
      return out
    },

    async listRuns(limit) {
      ensureEnabled()
      return repo.listRuns(limit)
    },

    async getRun(id) {
      ensureEnabled()
      const run = await repo.findRun(id)
      if (!run) throw ApiError.notFound('Sync run not found')
      return run
    },
  }
}

// Same seam style as optical-lookup.js: tests swap the service, null restores.
const defaultService = createCustomerSyncService({
  repo: customerSyncRepository,
  queue: syncQueue,
  enabled: getSynnefoClient().enabled,
})
let override = null
export const customerSyncService = defaultService
export const getCustomerSyncService = () => override ?? defaultService
export const setCustomerSyncServiceForTests = (service) => {
  override = service
}
