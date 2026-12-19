import { describe, it, expect } from 'vitest'
import { pointInPolygon } from '../src/lib/geo.js'

// Zone boundaries are [{ latitude, longitude }, ...] (zone.schemas.js).
const square = [
  { latitude: 10, longitude: 70 },
  { latitude: 10, longitude: 71 },
  { latitude: 11, longitude: 71 },
  { latitude: 11, longitude: 70 },
]
// An L shape: the notch (10.75, 70.75) is outside.
const ell = [
  { latitude: 10, longitude: 70 },
  { latitude: 10, longitude: 71 },
  { latitude: 10.5, longitude: 71 },
  { latitude: 10.5, longitude: 70.5 },
  { latitude: 11, longitude: 70.5 },
  { latitude: 11, longitude: 70 },
]

describe('pointInPolygon', () => {
  it('finds a point inside a square', () => {
    expect(pointInPolygon(10.5, 70.5, square)).toBe(true)
  })

  it('rejects points outside', () => {
    expect(pointInPolygon(9.99, 70.5, square)).toBe(false)
    expect(pointInPolygon(10.5, 71.01, square)).toBe(false)
    expect(pointInPolygon(12, 72, square)).toBe(false)
  })

  it('handles a concave polygon', () => {
    expect(pointInPolygon(10.25, 70.75, ell)).toBe(true)
    expect(pointInPolygon(10.75, 70.25, ell)).toBe(true)
    expect(pointInPolygon(10.75, 70.75, ell)).toBe(false)
  })

  it('works whichever way the vertices wind, and with a closing vertex repeated', () => {
    expect(pointInPolygon(10.5, 70.5, [...square].reverse())).toBe(true)
    expect(pointInPolygon(10.5, 70.5, [...square, square[0]])).toBe(true)
  })

  it('is false for anything that is not a usable polygon', () => {
    expect(pointInPolygon(10.5, 70.5, null)).toBe(false)
    expect(pointInPolygon(10.5, 70.5, 'x')).toBe(false)
    expect(pointInPolygon(10.5, 70.5, square.slice(0, 2))).toBe(false)
    expect(pointInPolygon(10.5, 70.5, [{ latitude: 'a' }, {}, null, { latitude: 1, longitude: 2 }])).toBe(false)
  })
})
