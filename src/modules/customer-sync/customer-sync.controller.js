import { getCustomerSyncService } from './customer-sync.service.js'

export const customerSyncController = {
  async start(req, res, next) {
    try {
      const run = await getCustomerSyncService().start(req.user)
      res.status(202).json({ success: true, data: { run } })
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
