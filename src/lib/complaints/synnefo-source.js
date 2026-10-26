/**
 * The complaints source backed by Synnefo (the billing admin, scraped). The poller talks only to
 * this contract, so the real complaints API can replace it with an `api-source.js` of the same
 * shape — no poller, database or app change:
 *
 *   pageSize                       rows per page
 *   changedPage(page)              newest-modified first      → { total, complaints, rejected }
 *   openPage(status, page)         one open status (PENDING | WAITING_CUSTOMER), newest-modified first
 *   findOne(externalNo)            → complaint fields | null
 *   remarks(externalNo)            → { found, remarks: [{ kind, text, by, at: Date|null }] }
 *
 * `complaints` are the stored fields (see lib/complaints/map-row.js); rows that can't be trusted
 * are counted in `rejected`, never passed on.
 */
import { getSynnefoClient } from '../synnefo/client.js'
import { parseIstDateTime, toComplaintFields } from './map-row.js'

export function createSynnefoComplaintSource({ getClient = getSynnefoClient } = {}) {
  async function page(args) {
    const grid = await getClient().fetchComplaintPage(args)
    const complaints = []
    let rejected = 0
    for (const row of grid.rows) {
      const mapped = toComplaintFields(row)
      if (mapped.ok) complaints.push(mapped.fields)
      else rejected += 1
    }
    return { total: grid.total, complaints, rejected }
  }

  return {
    name: 'synnefo',
    pageSize: 25,
    get enabled() {
      return Boolean(getClient().enabled)
    },
    changedPage: (p) => page({ sort: 'modified', page: p }),
    openPage: (status, p) => page({ filters: { status }, sort: 'modified', page: p }),
    async findOne(externalNo) {
      const found = await page({ filters: { complaintNo: externalNo } })
      return found.complaints.find((c) => c.externalNo === externalNo) ?? null
    },
    async remarks(externalNo) {
      const r = await getClient().fetchComplaintRemarks(externalNo)
      return {
        found: r.found,
        remarks: r.remarks.map((x) => ({ kind: x.kind, text: x.text, by: x.by || null, at: parseIstDateTime(x.at) })),
      }
    },
  }
}
