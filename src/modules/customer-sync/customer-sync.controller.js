import { getCustomerSyncService } from './customer-sync.service.js'

export const customerSyncController = {
  async zones(req, res, next) {
    try {
      const data = await getCustomerSyncService().listZones()
      res.json({ success: true, data })
    } catch (err) {
      next(err)
    }
  },

  async start(req, res, next) {
    try {
      const runs = await getCustomerSyncService().startRuns(req.body, req.user)
      res.status(202).json({ success: true, data: { runs } })
    } catch (err) {
      next(err)
    }
  },

  async apply(req, res, next) {
    try {
      const { run, created } = await getCustomerSyncService().applyPreview(req.params.id, req.user)
      res.status(created ? 202 : 200).json({ success: true, data: { runs: [run] } })
    } catch (err) {
      next(err)
    }
  },

  async list(req, res, next) {
    try {
      const runs = await getCustomerSyncService().listRuns(req.validatedQuery.limit)
      res.json({ success: true, data: { runs } })
    } catch (err) {
      next(err)
    }
  },

  async get(req, res, next) {
    try {
      const data = await getCustomerSyncService().getRun(req.params.id)
      res.json({ success: true, data })
    } catch (err) {
      next(err)
    }
  },
}
