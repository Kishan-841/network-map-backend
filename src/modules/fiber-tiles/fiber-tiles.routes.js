import { Router } from 'express'
import { requireAuth, requireRole } from '../../middleware/auth.js'
import { ApiError } from '../../lib/api-error.js'
import { parseCores } from './tile-geometry.js'
import { MAX_TILE_Z, MIN_TILE_Z, TILE_ROLES, issueSession, readTileUser, renderTile } from './fiber-tiles.service.js'

/**
 * Fibre map tiles for the staff app. Its own router (not under /fibers) because
 * the tile images are fetched by Google Maps without our Authorization header:
 * they carry a tiles-only `?token=` instead — the slow-request log masks it.
 */
export const fiberTileRoutes = Router()

fiberTileRoutes.get('/session', requireAuth, requireRole(...TILE_ROLES), async (req, res, next) => {
  try {
    res.json({ success: true, data: await issueSession(req.user) })
  } catch (err) {
    next(err)
  }
})

const whole = (v) => (/^\d+$/.test(String(v)) ? Number(v) : NaN)

fiberTileRoutes.get('/:z/:x/:y.png', async (req, res, next) => {
  try {
    const actor = await readTileUser(req.query.token)
    const t = { z: whole(req.params.z), x: whole(req.params.x), y: whole(req.params.y) }
    if (!(t.z >= MIN_TILE_Z && t.z <= MAX_TILE_Z)) throw ApiError.badRequest(`Zoom must be ${MIN_TILE_Z}–${MAX_TILE_Z}`)
    if (!(t.x < 2 ** t.z && t.y < 2 ** t.z)) throw ApiError.badRequest('No such tile')
    const cores = parseCores(String(req.query.cores ?? 'all'))
    if (cores === undefined) throw ApiError.badRequest('Unknown core count')
    // `v` is only for the URL (a new one after an edit); the server uses its own version.
    const png = await renderTile(actor, { t, cores })
    // The URL changes with the network version (and the token), so a tile never changes.
    res.set('Cache-Control', 'private, max-age=86400, immutable').type('png').send(png)
  } catch (err) {
    next(err)
  }
})
