import { prisma } from '../../lib/prisma.js'
import { ENQUIRY_OPEN_STAGES } from '../../lib/synnefo/client.js'
import { SynnefoLayoutError, SynnefoLoginError, SynnefoRequestError } from '../../lib/synnefo/errors.js'

/**
 * Copies Synnefo's OPEN enquiries into SynnefoEnquiry (spec docs/superpowers/specs/
 * 2026-12-02-synnefo-enquiries-design.md): every page of every open stage, upserted by enquiry
 * number. Only after a COMPLETE pass are rows it did not see removed (they were completed, became
 * a dead end, or were deleted). A pass that fails part-way removes nothing. One pass at a time.
 * Its state lives in ComplaintSyncState under ENQUIRY_SYNC_ID (same shape as the complaint poller).
 */
export const ENQUIRY_SYNC_ID = 'synnefo-enquiries'
const PAGE_SIZE = 25
/** Never more than this many pages of one stage (a runaway `total` must not loop for ever). */
const MAX_PAGES = 400

const KNOWN = [SynnefoLoginError, SynnefoRequestError, SynnefoLayoutError]
const fixedMessage = (err) => (KNOWN.some((E) => err instanceof E) ? err.message : 'Enquiry sync failed')

export function createEnquirySync({ client, now = () => new Date(), pageSize = PAGE_SIZE } = {}) {
  let running = null
  let timer = null
  let stopped = true

  async function saveRow(r, stageCode, seenAt) {
    if (!r.externalNo || !r.stageText) return false
    const data = {
      stageCode,
      stageText: r.stageText,
      subCategory: r.subCategory,
      customerName: r.customerName,
      mobile: r.mobile,
      pinCode: r.pinCode,
      address: r.address,
      building: r.building,
      connectionsNeeded: r.connectionsNeeded,
      zoneName: r.zoneName,
      leadSource: r.leadSource,
      followUpAt: r.followUpAt,
      lastUpdateAt: r.lastUpdateAt,
      createdOnAt: r.createdOnAt,
      salesExecutive: r.salesExecutive,
      salesTl: r.salesTl,
      seenAt,
    }
    await prisma.synnefoEnquiry.upsert({ where: { externalNo: r.externalNo }, create: { externalNo: r.externalNo, ...data }, update: data })
    return true
  }

  async function pass() {
    const seenAt = now()
    const saved = new Set()
    try {
      for (const stage of ENQUIRY_OPEN_STAGES) {
        for (let page = 1; page <= MAX_PAGES; page++) {
          const { total, rows } = await client.fetchEnquiryPage({ stage, page })
          for (const r of rows) if (await saveRow(r, stage, seenAt)) saved.add(r.externalNo)
          if (!rows.length || page * pageSize >= total) break
        }
      }
    } catch (err) {
      const prev = await prisma.complaintSyncState.findUnique({ where: { id: ENQUIRY_SYNC_ID } })
      const failure = { state: 'DEGRADED', lastError: fixedMessage(err), lastRunAt: seenAt, consecutiveFailures: (prev?.consecutiveFailures ?? 0) + 1 }
      await prisma.complaintSyncState.upsert({ where: { id: ENQUIRY_SYNC_ID }, create: { id: ENQUIRY_SYNC_ID, ...failure }, update: failure })
      console.error(`Enquiry sync failed: ${fixedMessage(err)}`)
      return { ok: false, saved: saved.size, removed: 0 }
    }
    // Complete: whatever this pass did not see is no longer open.
    const { count: removed } = await prisma.synnefoEnquiry.deleteMany({ where: { seenAt: { lt: seenAt } } })
    const ok = { state: 'OK', lastError: null, lastRunAt: seenAt, lastOkAt: seenAt, consecutiveFailures: 0 }
    await prisma.complaintSyncState.upsert({ where: { id: ENQUIRY_SYNC_ID }, create: { id: ENQUIRY_SYNC_ID, ...ok }, update: ok })
    return { ok: true, saved: saved.size, removed }
  }

  /** One pass; a second call while one runs waits for that one. */
  function runOnce() {
    running ??= pass().finally(() => {
      running = null
    })
    return running
  }

  // First pass after `firstMs`; each next one `intervalMs` after the previous FINISHES.
  function schedule(ms, gap) {
    if (stopped) return
    timer = setTimeout(async () => {
      timer = null
      await runOnce().catch((e) => console.error(`Enquiry sync crashed: ${e?.message ?? e}`))
      schedule(gap, gap)
    }, ms)
    timer.unref?.()
  }

  return {
    runOnce,
    start(intervalMs = 15 * 60_000, firstMs = 60_000) {
      stopped = false
      schedule(firstMs, intervalMs)
    },
    stop() {
      stopped = true
      if (timer) clearTimeout(timer)
      timer = null
    },
  }
}
