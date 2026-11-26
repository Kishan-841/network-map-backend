/**
 * Fibre map tiles — the pure part: Web Mercator XYZ maths and the SVG one tile
 * is drawn from (spec docs/superpowers/specs/2026-11-26-fibre-tiles-design.md).
 * The staff app shows these PNGs as ONE Google Maps tile overlay instead of a
 * native Polyline per fibre.
 */

/** Line colour by core count — mirror of frontend lib/constants FIBER_TYPE_COLORS (change both). */
export const CORE_COLORS = { 2: '#eab308', 4: '#2563eb', 6: '#10b981', 12: '#a855f7', 24: '#f97316', 48: '#dc2626' }
const KNOWN_CORES = Object.keys(CORE_COLORS).map(Number)
const colorOf = (cores) => CORE_COLORS[cores] ?? CORE_COLORS[2]

/** A tile drawn at 512 px for sharp lines on phone screens (shown over a 256-dp grid). */
export const TILE_PX = 512
/** The web's width 4 at 2 px per dp. */
export const LINE_PX = 8

const worldX = (lng, z) => ((lng + 180) / 360) * 2 ** z
const worldY = (lat, z) => {
  const s = Math.sin((lat * Math.PI) / 180)
  return (0.5 - Math.log((1 + s) / (1 - s)) / (4 * Math.PI)) * 2 ** z
}
const lngOf = (x, z) => (x / 2 ** z) * 360 - 180
const latOf = (y, z) => (Math.atan(Math.sinh(Math.PI * (1 - (2 * y) / 2 ** z))) * 180) / Math.PI

/** The lat/lng box tile z/x/y covers. */
export function tileBounds(z, x, y) {
  return { west: lngOf(x, z), east: lngOf(x + 1, z), north: latOf(y, z), south: latOf(y + 1, z) }
}

/** Pixel position of lat/lng inside tile `t` drawn `size` px wide (may fall outside 0..size). */
export function toPixel(lat, lng, t, size = TILE_PX) {
  return [(worldX(lng, t.z) - t.x) * size, (worldY(lat, t.z) - t.y) * size]
}

/** `all` → null (every core count); `2-12` → [2, 12]; anything else → undefined (refuse). */
export function parseCores(raw) {
  if (raw === 'all') return null
  if (typeof raw !== 'string' || raw === '') return undefined
  const list = raw.split('-').map(Number)
  if (!list.every((n) => KNOWN_CORES.includes(n))) return undefined
  return [...new Set(list)].sort((a, b) => a - b)
}

const round = (v) => Math.round(v * 10) / 10

/**
 * The tile as SVG. `fibers` = [{ coreCount, points: [[lat, lng], …] }] in the
 * order they come; drawn thickest-cored first so small cables stay on top
 * (they're the ones near buildings). Points closer than half a pixel to the
 * last kept one are dropped — a zoomed-out tile has thousands of them.
 */
export function tileSvg(fibers, t, { size = TILE_PX, width = LINE_PX } = {}) {
  const lines = [...fibers]
    .sort((a, b) => b.coreCount - a.coreCount)
    .map((f) => {
      const kept = []
      f.points.forEach(([lat, lng], i) => {
        const p = toPixel(lat, lng, t, size)
        const last = kept[kept.length - 1]
        const far = !last || Math.hypot(p[0] - last[0], p[1] - last[1]) >= 0.5
        if (far) kept.push(p)
        // The fibre's real end always closes the line: it replaces a too-close last point.
        else if (i === f.points.length - 1 && kept.length > 1) kept[kept.length - 1] = p
      })
      if (kept.length < 2) return ''
      const pts = kept.map(([x, y]) => `${round(x)},${round(y)}`).join(' ')
      return `<polyline points="${pts}" fill="none" stroke="${colorOf(f.coreCount)}" stroke-opacity="0.9" stroke-width="${width}" stroke-linecap="round" stroke-linejoin="round"/>`
    })
    .join('')
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 ${size} ${size}">${lines}</svg>`
}
