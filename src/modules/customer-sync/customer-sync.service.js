import { ApiError } from '../../lib/api-error.js'
import { getSynnefoClient } from '../../lib/synnefo/client.js'
import { customerSyncRepository } from './customer-sync.repository.js'
import { syncQueue } from './customer-sync.runtime.js'
import { ALL_ZONES } from './run-all-fetch.js'

/**
 * The whole-Synnefo customer pull (spec 2026-12-03-synnefo-all-customers): "Fetch now" and the nightly schedule both queue
 * ONE run for every zone ('*'); while one is queued or running, asking again returns it.
 */
export function createCustomerSyncService({ repo, queue, enabled }) {
  const ensureEnabled = () => {
    if (!enabled) throw new ApiError(503, 'SYNNEFO_DISABLED', 'Synnefo is not configured')
  }
  // Serialises find-or-create so two starts cannot both miss an open run (one process).
  let chain = Promise.resolve()

  return {
    /** Queues (or returns the open) whole-Synnefo run. `actor` is null for the nightly run. */
    async start(actor) {
      ensureEnabled()
      const work = chain.then(
        async () =>
          (await repo.findOpenRun(ALL_ZONES, false)) ?? repo.createRun({ zoneName: ALL_ZONES, dryRun: false, startedById: actor?.id ?? null }),
      )
      chain = work.catch(() => {})
      const run = await work
      queue.kick()
      return run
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
