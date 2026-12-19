// The one real renewal sync (shared by the route's "Sync now" and server.js's nightly run). Under NODE_ENV=test the
// Synnefo client is built disabled, so this sync is disabled too; tests swap it with setRenewalSyncForTests.
import { getSynnefoClient } from '../../lib/synnefo/client.js'
import { systemLogService } from '../system-logs/system-log.service.js'
import { createRenewalSync } from './renewal-sync.js'

const build = () =>
  createRenewalSync({ client: getSynnefoClient(), recordLog: (entry) => systemLogService.recordLog(entry) })
let current = null

export const getRenewalSync = () => (current ??= build())
/** Swap the sync in tests; null restores the real one. */
export function setRenewalSyncForTests(sync) {
  current = sync
}
