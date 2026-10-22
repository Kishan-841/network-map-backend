// The one real queue + job wiring, shared by the service (kick on POST) and
// server.js (recover on boot, stop on shutdown).
import { systemLogService } from '../system-logs/system-log.service.js'
import { customerService } from '../customers/customer.controller.js'
import { getSynnefoClient } from '../../lib/synnefo/client.js'
import { customerSyncRepository } from './customer-sync.repository.js'
import { runZoneFetch } from './run-zone-fetch.js'
import { createSyncQueue } from './customer-sync.queue.js'

export const syncQueue = createSyncQueue({
  repo: customerSyncRepository,
  runJob: (run) =>
    runZoneFetch({
      run,
      client: getSynnefoClient(),
      repo: customerSyncRepository,
      customerService,
      recordLog: (entry) => systemLogService.recordLog(entry),
    }),
})
