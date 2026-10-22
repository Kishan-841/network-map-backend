// One-at-a-time, in-process queue over CustomerSyncRun rows. The DB row is the
// source of truth; this only decides when the next QUEUED run starts.
export function createSyncQueue({ repo, runJob, log = console }) {
  let draining = false
  let stopped = false

  async function drain() {
    if (draining) return
    draining = true
    try {
      while (!stopped) {
        const run = await repo.nextQueued()
        if (!run) break
        try {
          await runJob(run)
        } catch (err) {
          log.error?.('Synnefo fetch job crashed:', err?.message)
          await repo
            .updateRun(run.id, { status: 'FAILED', error: 'Unexpected error', finishedAt: new Date() })
            .catch(() => {})
        }
      }
    } catch (err) {
      log.error?.('Synnefo fetch queue error:', err?.message)
    } finally {
      draining = false
    }
  }

  return {
    kick() {
      stopped = false
      void drain()
    },
    /** Server start: runs left RUNNING by a dead process are marked FAILED. */
    recoverOnBoot: () => repo.failRunning('Server restarted'),
    stop() {
      stopped = true
    },
  }
}
