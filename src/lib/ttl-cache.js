/**
 * `fn`'s answer kept for `ttlMs`, shared by every caller; one call in flight at a time. A failed
 * call is not kept. 0 ms = no cache (the test suite sets SCOPE_CACHE_MS=0: tests write and read
 * back at once).
 *
 * `stamp` (optional, async): a cheap fingerprint of the source, checked on every call; when it
 * changes the answer is reloaded at once. Use it for anything read-rule decisions depend on —
 * a building moved to another zone must not stay visible to the old zone for the TTL
 * (security review, 1 Dec 2026).
 */
export function cachedFor(fn, ttlMs, now = Date.now, stamp = null) {
  let value
  let at = -Infinity
  let valueStamp
  let pending = null
  let generation = 0 // bumped by invalidate(): an answer begun before it is returned but never kept
  async function cached() {
    if (ttlMs <= 0) return fn()
    const current = stamp ? await stamp() : undefined
    if (now() - at < ttlMs && current === valueStamp) return value
    if (pending) return pending
    const gen = generation
    const p = fn()
      .then((v) => {
        if (gen === generation) {
          value = v
          at = now()
          valueStamp = current
        }
        return v
      })
      .finally(() => {
        if (pending === p) pending = null
      })
    pending = p
    return p
  }
  /** Forget the kept answer — the next call reads afresh (e.g. a customer was just put under a building). */
  cached.invalidate = () => {
    generation += 1
    at = -Infinity
    pending = null
  }
  return cached
}
