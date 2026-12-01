/**
 * `fn`'s answer kept for `ttlMs`, shared by every caller; one call in flight at a time. A failed
 * call is not kept. 0 ms = no cache (the test suite sets SCOPE_CACHE_MS=0: tests write and read
 * back at once).
 */
export function cachedFor(fn, ttlMs, now = Date.now) {
  let value
  let at = -Infinity
  let pending = null
  return function cached() {
    if (ttlMs <= 0) return fn()
    if (now() - at < ttlMs) return Promise.resolve(value)
    pending ??= fn()
      .then((v) => {
        value = v
        at = now()
        return v
      })
      .finally(() => {
        pending = null
      })
    return pending
  }
}
