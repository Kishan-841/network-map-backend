import { fiberService } from './fiber.service.js'
import { parseFiberListQuery } from './fiber.schemas.js'
import { ApiError } from '../../lib/api-error.js'

export const fiberController = {
  async list(req, res, next) {
    try {
      const options = parseFiberListQuery(req.query)
      if (!options) throw ApiError.badRequest('Invalid fiber list query')
      res.json({ success: true, data: await fiberService.listFibers(req.user, options) })
    } catch (err) {
      next(err)
    }
  },

  async get(req, res, next) {
    try {
      res.json({ success: true, data: await fiberService.getFiber(req.params.id, req.user) })
    } catch (err) {
      next(err)
    }
  },

  async create(req, res, next) {
    try {
      const fiber = await fiberService.createFiber(req.body, req.user)
      res.status(201).json({ success: true, data: fiber })
    } catch (err) {
      next(err)
    }
  },

  async update(req, res, next) {
    try {
      res.json({ success: true, data: await fiberService.updateFiber(req.params.id, req.body, req.user) })
    } catch (err) {
      next(err)
    }
  },

  async setSegmentLaid(req, res, next) {
    try {
      const fiber = await fiberService.setSegmentLaid(req.params.id, req.params.segmentId, req.body, req.user)
      res.json({ success: true, data: fiber })
    } catch (err) {
      next(err)
    }
  },

  async cut(req, res, next) {
    try {
      res.json({ success: true, data: await fiberService.cutFiber(req.params.id, req.body, req.user) })
    } catch (err) {
      next(err)
    }
  },

  async restore(req, res, next) {
    try {
      res.json({ success: true, data: await fiberService.restoreFiber(req.params.id, req.user) })
    } catch (err) {
      next(err)
    }
  },

  async remove(req, res, next) {
    try {
      await fiberService.deleteFiber(req.params.id, req.user)
      res.json({ success: true, data: null })
    } catch (err) {
      next(err)
    }
  },
}
