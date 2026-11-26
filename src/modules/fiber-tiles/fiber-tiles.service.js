import jwt from 'jsonwebtoken'
import { renderAsync } from '@resvg/resvg-js'
import { env } from '../../config/env.js'
import { ApiError } from '../../lib/api-error.js'
import { prisma } from '../../lib/prisma.js'
import { isAdmin, zoneScope } from '../../lib/visibility.js'
import { userRepository } from '../users/user.repository.js'
import { LINE_PX, TILE_PX, tileBounds, tileSvg } from './tile-geometry.js'

/**
 * Fibre map tiles for the staff app (spec docs/superpowers/specs/2026-11-26-fibre-tiles-design.md).
 * Google Maps fetches tiles itself and can't send our Authorization header, so a
 * tile URL carries a TILES-ONLY token (audience 'fiber-tiles' — requireAuth's
 * audience 'staff' refuses it, so it can never act as a login).
 */
export const TILE_AUDIENCE = 'fiber-tiles'
/** Who sees fibres at all — the same roles as GET /fibers (TEAM_LEADER: none, owner 12 Oct). */
export const TILE_ROLES = ['ADMIN', 'MANAGER', 'SURVEYOR', 'SUPERVISOR']
export const MIN_TILE_Z = 11
export const MAX_TILE_Z = 20

/**
 * Changes on every fibre create / edit / delete: each write of a fibre's points
 * runs refreshBox, which updates the row (and so `updatedAt`); a delete lowers the count.
 */
export async function networkVersion() {
  const { _count, _max } = await prisma.fiber.aggregate({ _count: { _all: true }, _max: { updatedAt: true } })
  return `${_count._all}.${_max.updatedAt?.getTime() ?? 0}`
}

export async function issueSession(actor) {
  const token = jwt.sign({ sub: actor.id }, env.jwtSecret, { audience: TILE_AUDIENCE, expiresIn: '12h' })
  return { token, version: await networkVersion(), expiresAt: new Date(Date.now() + 12 * 3600_000).toISOString() }
}

/** The reader behind a tile token, re-read so deactivation and role changes count at once. */
export async function readTileUser(token) {
  let payload
  try {
    payload = jwt.verify(String(token ?? ''), env.jwtSecret, { audience: TILE_AUDIENCE })
  } catch {
    throw ApiError.unauthorized('Invalid or expired tile token')
  }
  const user = await userRepository.findById(payload.sub)
  if (!user || !user.isActive) throw ApiError.unauthorized()
  if (!TILE_ROLES.includes(user.role)) throw ApiError.forbidden()
  return { id: user.id, role: user.role, zoneIds: (user.assignedZones ?? []).map((z) => z.id) }
}

/**
 * The fibres tile `t` may show this reader: their box meets the tile (padded by
 * half a line so a cable just outside still draws its edge), the core filter,
 * and the reader's scope LAST so nothing widens it.
 */
export async function tileFibers(actor, t, cores) {
  const b = tileBounds(t.z, t.x, t.y)
  const padLng = ((b.east - b.west) * LINE_PX) / TILE_PX
  const padLat = ((b.north - b.south) * LINE_PX) / TILE_PX
  const box = {
    minLat: { lte: b.north + padLat },
    maxLat: { gte: b.south - padLat },
    minLng: { lte: b.east + padLng },
    maxLng: { gte: b.west - padLng },
  }
  const where = { AND: [box, ...(cores ? [{ coreCount: { in: cores } }] : []), zoneScope(actor)] }
  return prisma.fiber.findMany({
    where,
    select: { id: true, coreCount: true, points: { orderBy: { sequence: 'asc' }, select: { latitude: true, longitude: true } } },
  })
}

// Drawn on libuv's thread pool, not the event loop: a burst of tiles must not stall the API.
const toPng = async (svg) => (await renderAsync(svg, { fitTo: { mode: 'original' } })).asPng()
let EMPTY_PNG
const emptyPng = async () => (EMPTY_PNG ??= await toPng(tileSvg([], { z: 0, x: 0, y: 0 })))

/** Rendered tiles, newest last. Keyed by everything that changes a tile, so a hit is always right. */
const CACHE_MAX = 1500
const cache = new Map()
const scopeKey = (actor) => (isAdmin(actor) ? 'admin' : `${actor.id}:${[...actor.zoneIds].sort().join(',')}`)

export async function renderTile(actor, { t, cores, version }) {
  const key = `${scopeKey(actor)}|${version}|${cores ? cores.join('-') : 'all'}|${t.z}/${t.x}/${t.y}`
  const hit = cache.get(key)
  if (hit) {
    cache.delete(key)
    cache.set(key, hit)
    return hit
  }
  const fibers = await tileFibers(actor, t, cores)
  const png = fibers.length
    ? await toPng(tileSvg(fibers.map((f) => ({ coreCount: f.coreCount, points: f.points.map((p) => [p.latitude, p.longitude]) })), t))
    : await emptyPng()
  cache.set(key, png)
  if (cache.size > CACHE_MAX) cache.delete(cache.keys().next().value)
  return png
}
