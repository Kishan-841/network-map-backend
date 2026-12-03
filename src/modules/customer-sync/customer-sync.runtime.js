// The one real queue + job wiring, shared by the service (kick on start) and server.js (recover on boot, stop on shutdown).
import { systemLogService } from '../system-logs/system-log.service.js'
import { getSynnefoClient } from '../../lib/synnefo/client.js'
import { customerSyncRepository } from './customer-sync.repository.js'
import { runAllFetch as realRunAllFetch } from './run-all-fetch.js'
import { createSyncQueue } from './customer-sync.queue.js'

/** A queued run → the whole-Synnefo pull; a failed login drops the cached session. */
export function createRunJob({ getClient, repo, recordLog, runAllFetch = realRunAllFetch }) {
  return async (run, { shouldStop } = {}) => {
    const client = getClient()
    const outcome = await runAllFetch({ run, client, repo, recordLog, shouldStop })
    if (outcome?.loginFailed) client.reset?.()
    return outcome
  }
}

export const syncQueue = createSyncQueue({
  repo: customerSyncRepository,
  runJob: createRunJob({
    getClient: getSynnefoClient,
    repo: customerSyncRepository,
    recordLog: (entry) => systemLogService.recordLog(entry),
  }),
})
