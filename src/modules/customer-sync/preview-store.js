// Rows a finished preview would have written, kept in memory so "Save" can
// write them without reading Synnefo again. Process-local: a restart forgets
// every preview (the client then fetches afresh).
export function createPreviewStore({ ttlMs = 30 * 60 * 1000, max = 50, now = Date.now } = {}) {
  const entries = new Map() // insertion order = oldest first

  const expired = (entry) => now() - entry.storedAt > ttlMs

  function sweep() {
    for (const [id, entry] of entries) {
      if (expired(entry)) entries.delete(id)
    }
  }

  return {
    /** entry = { zoneName, rows, breakdown, report, at } */
    put(previewRunId, entry) {
      entries.delete(previewRunId)
      entries.set(previewRunId, { entry, storedAt: now() })
      sweep()
      while (entries.size > max) entries.delete(entries.keys().next().value)
    },
    /** One-shot: the entry is removed; null when missing or expired. */
    take(previewRunId) {
      const held = entries.get(previewRunId)
      if (!held) return null
      entries.delete(previewRunId)
      return expired(held) ? null : held.entry
    },
    has(previewRunId) {
      const held = entries.get(previewRunId)
      if (!held) return false
      if (expired(held)) {
        entries.delete(previewRunId)
        return false
      }
      return true
    },
    sweep,
  }
}

// One store per process; tests swap it, null restores a fresh one.
export let previewStore = createPreviewStore()
export function setPreviewStoreForTests(store) {
  previewStore = store ?? createPreviewStore()
}
