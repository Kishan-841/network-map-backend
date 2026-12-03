import { createHash } from 'node:crypto'

/**
 * `Idempotency-Key` on a POST: a retry with the same key (from the same signed-in person) gets
 * the first answer instead of running again. The staff app sends one with uploads that create a
 * record — a photo upload that timed out on the phone may still have been saved, and the retry
 * made a duplicate (audit, 1 Dec 2026). Kept in memory for an hour: the API runs as one process,
 * and a retry comes within minutes. Only successful answers are kept; a failed try may run again.
 */
const TTL_MS = 60 * 60_000
const MAX = 5000

export function idempotency({ now = () => Date.now() } = {}) {
  const seen = new Map() // key → { at, done?: { status, body }, wait?: Promise }

  const sweep = () => {
    const t = now()
    for (const [k, v] of seen) if (t - v.at > TTL_MS || seen.size > MAX) seen.delete(k)
  }

  return async (req, res, next) => {
    const key = req.method === 'POST' ? req.get('Idempotency-Key') : null
    const auth = req.get('Authorization')
    // Signed-in requests only (security review, 1 Dec 2026): without a sign-in every caller would
    // share one bucket, and sign-in answers carry tokens. The same key with a different JSON body
    // is a different request.
    if (!key || key.length > 100 || !auth || /^\/api\/v1\/(auth|partner-auth)\//.test(req.originalUrl)) return next()
    const hash = (v) => createHash('sha256').update(v).digest('hex').slice(0, 16)
    const id = `${hash(auth)}:${req.originalUrl}:${hash(JSON.stringify(req.body ?? null))}:${key}`

    let entry = seen.get(id)
    if (entry?.wait) await entry.wait.catch(() => {})
    entry = seen.get(id)
    if (entry?.done) return res.status(entry.done.status).json(entry.done.body)

    let release
    const wait = new Promise((r) => (release = r))
    seen.set(id, { at: now(), wait })
    const json = res.json.bind(res)
    res.json = (body) => {
      if (res.statusCode >= 200 && res.statusCode < 300) seen.set(id, { at: now(), done: { status: res.statusCode, body } })
      else seen.delete(id)
      release()
      return json(body)
    }
    res.on('close', () => {
      if (seen.get(id)?.wait === wait) seen.delete(id)
      release()
    })
    if (seen.size > MAX / 2) sweep()
    next()
  }
}
