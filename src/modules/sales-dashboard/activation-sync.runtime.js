import { getSynnefoClient } from '../../lib/synnefo/client.js'
import { createActivationSync } from './activation-sync.js'

/**
 * The process's one activation sync, so the admin backfill route runs inside it (one run at a time). When the
 * timed job is off (ACTIVATION_SALES_SYNC=off, tests) a sync without a timer is made on first use.
 */
let current = null
export const setActivationSync = (sync) => {
  current = sync
}
export function getActivationSync() {
  if (!current) current = createActivationSync({ client: getSynnefoClient() })
  return current
}
