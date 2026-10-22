// The one real queue + job wiring, shared by the service (kick on POST) and
// server.js (recover on boot, stop on shutdown).
import { systemLogService } from '../system-logs/system-log.service.js'
import { customerService } from '../customers/customer.controller.js'
import { getSynnefoClient } from '../../lib/synnefo/client.js'
import { customerSyncRepository } from './customer-sync.repository.js'
import { runZoneFetch as realRunZoneFetch } from './run-zone-fetch.js'
import { applyPreview as realApplyPreview } from './apply-preview.js'
import { createSyncQueue } from './customer-sync.queue.js'
import { previewStore } from './preview-store.js'

/** Real run id → the preview run id it saves (set by POST /runs/:id/apply). */
export const applyFrom = new Map()
/**
 * Real run id → { previewRunId, entry }: rows claimed from the store when Save
 * was pressed, so TTL/eviction cannot lose them while the run waits.
 * Bounded by the queue; the job removes its own entry.
 */
export const pendingApply = new Map()

/**
 * Picks the job for a run: a saved preview's rows when the run came from
 * "apply" and the preview is still held, else a normal Synnefo fetch.
 */
export function createRunJob({
  getClient,
  repo,
  customerService: service,
  recordLog,
  getStore,
  pendingApply: pending,
  runZoneFetch = realRunZoneFetch,
  applyPreview = realApplyPreview,
  now = Date.now,
}) {
  return async (run, { shouldStop } = {}) => {
    const claimed = pending.get(run.id)
    pending.delete(run.id)
    if (claimed?.entry) {
      const { previewRunId, entry: previewEntry } = claimed
      return applyPreview({ run, previewEntry, previewRunId, repo, customerService: service, recordLog, now })
    }
    const client = getClient()
    const outcome = await runZoneFetch({
      run,
      client,
      repo,
      customerService: service,
      shouldStop,
      recordLog,
      onPreviewRows: ({ rows, breakdown, report }) =>
        getStore().put(run.id, { zoneName: run.zoneName, rows, breakdown, report, at: now() }),
    })
    // Drop the cached session so the next manual fetch logs in afresh.
    if (outcome?.loginFailed) client.reset?.()
    return outcome
  }
}

export const syncQueue = createSyncQueue({
  repo: customerSyncRepository,
  runJob: createRunJob({
    getClient: getSynnefoClient,
    repo: customerSyncRepository,
    customerService,
    recordLog: (entry) => systemLogService.recordLog(entry),
    getStore: () => previewStore,
    pendingApply,
  }),
})
