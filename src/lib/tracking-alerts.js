/**
 * When a tracked person (technician or sales executive) goes silent — no location for 30 minutes
 * during an open working day — and who is told (owner, 30 Nov 2026): the person (every 30 min, at most
 * 3 times; the `technician` part) and their leader once (the `areaHead` part: a technician's area head,
 * a sales executive's team leader). Pure. The words are role-neutral on purpose.
 */
export const SILENT_MIN = 30
export const REMIND_MIN = 30
export const MAX_TECH_ALERTS = 3
const IST_MS = (5 * 60 + 30) * 60_000
const WINDOW_FROM = 9 * 60 + 45
const WINDOW_TO = 18 * 60

const istMinutes = (d) => {
  const x = new Date(d.getTime() + IST_MS)
  return x.getUTCHours() * 60 + x.getUTCMinutes()
}
const hm = (d) => new Date(d.getTime() + IST_MS).toISOString().slice(11, 16)

/** { since } when silent, else null. `lastAt` = the latest point (null = none today). */
export function silenceOf({ day, lastAt, now }) {
  if (!day?.startedAt || day.endedAt) return null
  const m = istMinutes(now)
  if (m < WINDOW_FROM || m >= WINDOW_TO) return null
  const started = new Date(day.startedAt)
  const since = lastAt && new Date(lastAt) > started ? new Date(lastAt) : started
  return now - since > SILENT_MIN * 60_000 ? { since } : null
}

/** `alert`: what was already sent for this silence ({ techCount, techAt, headAt }) or null. */
export function alertPlan(alert, since, now) {
  if (!alert) return { technician: true, areaHead: true }
  if (!alert.techAt) return { technician: true, areaHead: !alert.headAt }
  const remind = alert.techCount < MAX_TECH_ALERTS && now - new Date(alert.techAt) >= REMIND_MIN * 60_000
  return { technician: remind, areaHead: !alert.headAt }
}

/** `notRecording`: nothing at all since the punch-in — the app has to be opened once for the route to start (29 Dec 2026). */
export function alertText({ name, since, gpsOff, notRecording = false }) {
  const at = hm(new Date(since))
  return {
    technician: gpsOff
      ? { title: 'Your location is off', body: 'Turn location on so your work route is recorded.' }
      : notRecording
        ? { title: 'Open Gazon Staff to record your route', body: `You punched in at ${at}, but no location has arrived yet.` }
        : { title: 'Your location isn’t reaching Gazon', body: `Nothing since ${at}. Check location is on and keep Gazon Staff running.` },
    areaHead: gpsOff
      ? { title: `${name}’s GPS is off`, body: `Since ${at}. They have been asked to turn it on.` }
      : notRecording
        ? { title: `No location from ${name}`, body: `Punched in at ${at}, but no location yet. They may not have opened Gazon Staff.` }
        : { title: `No location from ${name}`, body: `Nothing since ${at}. Their phone may be off, or Gazon stopped.` },
  }
}
