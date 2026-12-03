import { describe, it, expect } from 'vitest'
import { cleanPoints, placesOf, distanceOf, gapsOf, summarize } from '../src/lib/tracking.js'

// Part 7 (spec docs/superpowers/specs/2026-11-30-technicians-07-tracking-design.md).
const T0 = Date.parse('2026-11-30T04:00:00Z') // 09:30 IST
const at = (min) => new Date(T0 + min * 60_000)
const pt = (min, lat, lng, accuracy = 10) => ({ at: at(min), latitude: lat, longitude: lng, accuracy })
// ~0.0009° latitude ≈ 100 m
describe('tracking rules', () => {
  it('drops poor-accuracy points and impossible jumps', () => {
    const pts = [pt(0, 18.5, 73.8), pt(15, 18.5, 73.8, 500), pt(30, 19.5, 73.8), pt(45, 18.501, 73.8)]
    expect(cleanPoints(pts).map((p) => p.at.getTime())).toEqual([at(0).getTime(), at(45).getTime()])
  })
  it('readings at one place become one place with a time range', () => {
    const pts = [pt(0, 18.5, 73.8), pt(15, 18.5002, 73.8001), pt(30, 18.4999, 73.8), pt(45, 18.51, 73.8), pt(60, 18.5101, 73.8)]
    const places = placesOf(pts)
    expect(places).toHaveLength(2)
    expect(places[0]).toMatchObject({ count: 3, from: at(0), to: at(30) })
    expect(places[1]).toMatchObject({ count: 2, from: at(45), to: at(60) })
  })
  it('distance runs place to place, so standing still adds nothing', () => {
    const still = placesOf([pt(0, 18.5, 73.8), pt(15, 18.5003, 73.8), pt(30, 18.4998, 73.8)])
    expect(distanceOf(still)).toBe(0)
    const moved = placesOf([pt(0, 18.5, 73.8), pt(15, 18.51, 73.8)])
    expect(Math.round(distanceOf(moved))).toBeGreaterThan(1000)
    expect(Math.round(distanceOf(moved))).toBeLessThan(1200)
  })
  it('a gap is more than 25 minutes without a point; GPS off when the phone said so', () => {
    const pts = [pt(0, 18.5, 73.8), pt(15, 18.5, 73.8), pt(75, 18.5, 73.8), pt(90, 18.5, 73.8), pt(150, 18.5, 73.8)]
    const events = [{ at: at(95), kind: 'GPS_OFF' }, { at: at(140), kind: 'GPS_ON' }]
    expect(gapsOf(pts, events)).toEqual([
      { from: at(15), to: at(75), reason: 'NO_LOCATION' },
      { from: at(90), to: at(150), reason: 'GPS_OFF' },
    ])
  })
  it('summary of a day', () => {
    const s = summarize([pt(30, 18.51, 73.8), pt(0, 18.5, 73.8), pt(15, 18.5001, 73.8)], [])
    expect(s).toMatchObject({ pointCount: 3, firstAt: at(0), lastAt: at(30), gaps: [] })
    expect(s.places).toHaveLength(2)
    expect(s.distanceMeters).toBeGreaterThan(1000)
  })
})
