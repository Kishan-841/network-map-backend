import { describe, it, expect } from 'vitest'
import { parseCores, tileBounds, tileSvg, toPixel, CORE_COLORS } from '../src/modules/fiber-tiles/tile-geometry.js'

// Fibre map tiles (spec docs/superpowers/specs/2026-11-26-fibre-tiles-design.md): Web Mercator XYZ.
describe('tile geometry', () => {
  it('tile 0/0/0 is the whole Web Mercator world', () => {
    const b = tileBounds(0, 0, 0)
    expect(b.west).toBe(-180)
    expect(b.east).toBe(180)
    expect(b.north).toBeCloseTo(85.0511, 3)
    expect(b.south).toBeCloseTo(-85.0511, 3)
  })
  it('a point maps to pixels inside its own tile', () => {
    expect(toPixel(0, 0, { z: 0, x: 0, y: 0 }, 256)).toEqual([128, 128])
    // Pune (18.52, 73.85) is in z12 tile 2888 / 1833
    const [px, py] = toPixel(18.52, 73.85, { z: 12, x: 2888, y: 1833 }, 512)
    expect(px).toBeGreaterThanOrEqual(0)
    expect(px).toBeLessThan(512)
    expect(py).toBeGreaterThanOrEqual(0)
    expect(py).toBeLessThan(512)
  })
  it('bounds and pixels agree: the tile NW corner is pixel 0,0', () => {
    const t = { z: 12, x: 2888, y: 1866 }
    const b = tileBounds(t.z, t.x, t.y)
    const [px, py] = toPixel(b.north, b.west, t, 512)
    expect(px).toBeCloseTo(0, 6)
    expect(py).toBeCloseTo(0, 6)
  })
})

describe('cores in the tile URL', () => {
  it('"all" = every core count; "2-12" = those; anything else is refused', () => {
    expect(parseCores('all')).toBe(null)
    expect(parseCores('12-2')).toEqual([2, 12])
    expect(parseCores('7')).toBe(undefined)
    expect(parseCores('2-x')).toBe(undefined)
    expect(parseCores('')).toBe(undefined)
  })
})

describe('tile drawing (web look: colour by cores, 90 % opacity)', () => {
  const t = { z: 14, x: 11553, y: 7466 }
  const b = tileBounds(t.z, t.x, t.y)
  const mid = [(b.north + b.south) / 2, (b.west + b.east) / 2]
  const line = (coreCount) => ({ coreCount, points: [[b.north, b.west], mid, [b.south, b.east]] })

  it('draws one polyline per fibre in its core colour, thick first so thin ones stay visible', () => {
    const svg = tileSvg([line(48), line(2)], t)
    expect(svg.startsWith('<svg')).toBe(true)
    expect(svg.match(/<polyline/g)).toHaveLength(2)
    expect(svg.indexOf(CORE_COLORS[48])).toBeLessThan(svg.indexOf(CORE_COLORS[2]))
    expect(svg).toContain('stroke-opacity="0.9"')
  })
  it('unknown core counts use the 2-core colour; an empty tile is still valid', () => {
    expect(tileSvg([line(8)], t)).toContain(CORE_COLORS[2])
    expect(tileSvg([], t)).toContain('</svg>')
  })
  it('points closer than half a pixel are dropped (zoomed-out tiles stay small)', () => {
    const dense = { coreCount: 4, points: Array.from({ length: 200 }, (_, i) => [mid[0], mid[1] + i * 1e-9]) }
    dense.points.push([b.south, b.east])
    const pts = /points="([^"]+)"/.exec(tileSvg([dense], t))[1].trim().split(' ')
    expect(pts.length).toBe(2)
  })
  it('a fibre with fewer than two points draws nothing', () => {
    expect(tileSvg([{ coreCount: 4, points: [mid] }], t)).not.toContain('<polyline')
  })
})
