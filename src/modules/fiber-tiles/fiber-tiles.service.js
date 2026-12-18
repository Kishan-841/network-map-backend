import jwt from 'jsonwebtoken'
import { renderAsync } from '@resvg/resvg-js'
import { env } from '../../config/env.js'
import { ApiError } from '../../lib/api-error.js'
import { prisma } from '../../lib/prisma.js'
import { isAdmin, zoneScope } from '../../lib/visibility.js'
import { userRepository } from '../users/user.repository.js'
import { LINE_PX, TILE_PX, tileBounds, tileSvg } from './tile-geometry.js'
import { TileCache } from './tile-cache.js'

/**
 * Fibre map tiles for the staff app (spec docs/superpowers/specs/2026-11-26-fibre-tiles-design.md).
 * Google Maps fetches tiles itself and can't send our Authorization header, so a
 * tile URL carries a TILES-ONLY token (audience 'fiber-tiles' — requireAuth's
 * audience 'staff' refuses it, so it can never act as a login).
 */
export const TILE_AUDIENCE = 'fiber-tiles'
/** Who sees fibres at all — the same roles as GET /fibers (TEAM_LEADER: none, owner 12 Oct). */
export const TILE_ROLES = ['ADMIN', 'MANAGER', 'SURVEYOR', 'SUPERVISOR', 'AREA_HEAD', 'TECHNICIAN']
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
  // READ_ONLY (view-only login) sees exactly what an ADMIN sees.
  if (user.role === 'READ_ONLY') return { id: user.id, role: 'ADMIN', zoneIds: [] }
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

/**
 * Rendered tiles. Keyed by the SERVER's network version, never the URL's `v` (that is only
 * there to change the URL after an edit): a client inventing `v` values gets the same
 * cache entry, not a new render (security review, 26 Nov). Bounded by count and bytes.
 */
const cache = new TileCache({ maxEntries: 1500, maxBytes: 64 * 1024 * 1024 })
const scopeKey = (actor) => (isAdmin(actor) ? 'admin' : `${actor.id}:${[...actor.zoneIds].sort().join(',')}`)

/** The network version, re-read at most every 5 s (not one aggregate query per tile). */
const VERSION_TTL_MS = 5000
let versionMemo = { at: 0, value: null }
async function currentVersion() {
  if (Date.now() - versionMemo.at > VERSION_TTL_MS) versionMemo = { at: Date.now(), value: await networkVersion() }
  return versionMemo.value
}

export const tileCacheStats = () => ({ entries: cache.size, bytes: cache.bytes })

export async function renderTile(actor, { t, cores }) {
  const key = `${scopeKey(actor)}|${await currentVersion()}|${cores ? cores.join('-') : 'all'}|${t.z}/${t.x}/${t.y}`
  const hit = cache.get(key)
  if (hit) return hit
  const fibers = await tileFibers(actor, t, cores)
  const png = fibers.length
    ? await toPng(tileSvg(fibers.map((f) => ({ coreCount: f.coreCount, points: f.points.map((p) => [p.latitude, p.longitude]) })), t))
    : await emptyPng()
  cache.set(key, png)
  return png
}
