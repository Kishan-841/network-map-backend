/**
 * Least-recently-used cache of rendered tile PNGs, bounded by entry count AND total
 * bytes — a zoomed-out tile can be large, so a count alone doesn't bound memory.
 */
export class TileCache {
  constructor({ maxEntries, maxBytes }) {
    this.maxEntries = maxEntries
    this.maxBytes = maxBytes
    this.map = new Map()
    this.bytes = 0
  }

  get size() {
    return this.map.size
  }

  get(key) {
    const hit = this.map.get(key)
    if (hit === undefined) return undefined
    this.map.delete(key) // re-insert = most recently used
    this.map.set(key, hit)
    return hit
  }

  set(key, buf) {
    const old = this.map.get(key)
    if (old !== undefined) {
      this.bytes -= old.length
      this.map.delete(key)
    }
    this.map.set(key, buf)
    this.bytes += buf.length
    while (this.map.size > this.maxEntries || this.bytes > this.maxBytes) {
      const [oldest, val] = this.map.entries().next().value
      this.map.delete(oldest)
      this.bytes -= val.length
    }
  }
}
