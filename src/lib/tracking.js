/**
 * Technician tracking rules (part 7, spec docs/superpowers/specs/2026-11-30-technicians-07-tracking-design.md).
 * A point every 15 minutes; readings at one place become one place; distance runs place to
 * place (straight lines — approximate, accepted); a gap is > 25 minutes without a point. Pure.
 */
export const PLACE_RADIUS_M = 100
export const GAP_MIN = 25
export const MAX_ACCURACY_M = 100
const MAX_SPEED_KMH = 150

const R = 6_371_000
const rad = (d) => (d * Math.PI) / 180
export function metresBetween(a, b) {
  const dLat = rad(b.latitude - a.latitude)
  const dLng = rad(b.longitude - a.longitude)
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.latitude)) * Math.cos(rad(b.latitude)) * Math.sin(dLng / 2) ** 2
  return 2 * R * Math.asin(Math.sqrt(h))
}
const ms = (d) => new Date(d).getTime()
const byTime = (a, b) => ms(a.at) - ms(b.at)

/** Oldest first; drops a poor fix (accuracy worse than 100 m) and an impossible jump (> 150 km/h). */
export function cleanPoints(points) {
  const out = []
  for (const p of [...points].sort(byTime)) {
    if (p.accuracy != null && p.accuracy > MAX_ACCURACY_M) continue
    const last = out[out.length - 1]
    if (last) {
      const hours = (ms(p.at) - ms(last.at)) / 3_600_000
      if (hours > 0 && metresBetween(last, p) / 1000 / hours > MAX_SPEED_KMH) continue
    }
    out.push(p)
  }
  return out
}

/** Consecutive points within `radiusM` of a group's first point are one place, with a time range. */
export function placesOf(points, radiusM = PLACE_RADIUS_M) {
  const places = []
  let group = null
  for (const p of [...points].sort(byTime)) {
    if (group && metresBetween(group.anchor, p) <= radiusM) {
      group.members.push(p)
      continue
    }
    group = { anchor: p, members: [p] }
    places.push(group)
  }
  return places.map(({ members }) => ({
    latitude: members.reduce((s, m) => s + m.latitude, 0) / members.length,
    longitude: members.reduce((s, m) => s + m.longitude, 0) / members.length,
    from: new Date(members[0].at),
    to: new Date(members[members.length - 1].at),
    count: members.length,
  }))
}

export function distanceOf(places) {
  let m = 0
  for (let i = 1; i < places.length; i++) m += metresBetween(places[i - 1], places[i])
  return m
}

/** Stretches longer than `gapMin` with no point; GPS_OFF when the phone reported it off inside. */
export function gapsOf(points, events = [], { gapMin = GAP_MIN } = {}) {
  const pts = [...points].sort(byTime)
  const gaps = []
  for (let i = 1; i < pts.length; i++) {
    const from = ms(pts[i - 1].at)
    const to = ms(pts[i].at)
    if (to - from <= gapMin * 60_000) continue
    const off = events.some((e) => e.kind === 'GPS_OFF' && ms(e.at) > from && ms(e.at) <= to)
    gaps.push({ from: new Date(from), to: new Date(to), reason: off ? 'GPS_OFF' : 'NO_LOCATION' })
  }
  return gaps
}

export function summarize(points, events = []) {
  const clean = cleanPoints(points)
  const places = placesOf(clean)
  return {
    pointCount: points.length,
    firstAt: clean.length ? new Date(clean[0].at) : null,
    lastAt: clean.length ? new Date(clean[clean.length - 1].at) : null,
    distanceMeters: Math.round(distanceOf(places)),
    places,
    gaps: gapsOf(clean, events),
  }
}
