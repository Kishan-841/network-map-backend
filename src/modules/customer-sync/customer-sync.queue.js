// One-at-a-time, in-process queue over CustomerSyncRun rows. The DB row is the
// source of truth; this only decides when the next QUEUED run starts.
export function createSyncQueue({ repo, runJob, log = console }) {
  let draining = false
  let stopped = false
  let kickedAgain = false
  let ready = null // set by recoverOnBoot: nothing runs until it settles

  async function drain() {
    if (draining) {
      kickedAgain = true
      return
    }
    draining = true
    try {
      if (ready) await ready.catch(() => {})
      while (!stopped) {
        kickedAgain = false
        let run
        try {
          run = await repo.nextQueued()
        } catch (err) {
          log.error?.('Synnefo fetch queue error:', err?.message)
          break
        }
        if (!run) {
          if (kickedAgain) continue // a run was queued while we were checking
          break
        }
        try {
          const outcome = await runJob(run, { shouldStop: () => stopped })
          if (outcome?.loginFailed) {
            // Retrying with the same bad password would hammer Synnefo's login.
            await repo.failQueued('Not started — Synnefo login failed').catch(() => {})
            break
          }
        } catch (err) {
          log.error?.('Synnefo fetch job crashed:', err?.message)
          await repo
            .updateRun(run.id, { status: 'FAILED', error: 'Unexpected error', finishedAt: new Date() })
            .catch(() => {})
        }
      }
    } finally {
      draining = false
    }
  }

  return {
    kick() {
      stopped = false
      void drain()
    },
    /** Server start: runs left RUNNING by a dead process, and queued runs of the old per-zone/preview kind, are FAILED. */
    recoverOnBoot() {
      ready = (async () => {
        await repo.failLegacyQueued?.('Old kind of run (one zone or a preview) — not started after the update')
        return repo.failRunning('Server restarted')
      })()
      return ready
    },
    stop() {
      stopped = true
    },
  }
}
