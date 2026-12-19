/** 21:30 UTC = 03:00 IST, after the 01:30 IST database backup (spec 2026-12-03). */
const HOUR_UTC = 21
const MINUTE_UTC = 30

/** The next 21:30 UTC (or `hour`:`minute` UTC) strictly after `now`. */
export function nextRunAt(now = new Date(), { hour = HOUR_UTC, minute = MINUTE_UTC } = {}) {
  const at = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), hour, minute))
  if (at.getTime() <= now.getTime()) at.setUTCDate(at.getUTCDate() + 1)
  return at
}

/**
 * Queues the whole-Synnefo pull every night. One timer at a time; a failing start is logged and the next night still
 * scheduled. `startRun` is the service's `start(null)`.
 */
export function createNightlySchedule({
  startRun, now = () => new Date(), setTimer = setTimeout, clearTimer = clearTimeout, log = console, at, label = 'Nightly Synnefo customer pull',
}) {
  let timer = null
  let stopped = false
  function arm() {
    if (stopped) return
    const current = now()
    timer = setTimer(fire, nextRunAt(current, at).getTime() - current.getTime())
  }
  async function fire() {
    try {
      await startRun()
    } catch (err) {
      log.error?.(`${label} could not start:`, err?.message)
    }
    arm()
  }
  return {
    start() {
      stopped = false
      arm()
    },
    stop() {
      stopped = true
      if (timer) clearTimer(timer)
    },
  }
}
