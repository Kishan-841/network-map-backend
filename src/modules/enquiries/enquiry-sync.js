import { prisma } from '../../lib/prisma.js'
import { ENQUIRY_OPEN_STAGES } from '../../lib/synnefo/client.js'
import { SynnefoLayoutError, SynnefoLoginError, SynnefoRequestError } from '../../lib/synnefo/errors.js'

/**
 * Copies Synnefo's OPEN enquiries into SynnefoEnquiry (spec docs/superpowers/specs/
 * 2026-12-02-synnefo-enquiries-design.md): every page of every open stage. Only NEW or CHANGED
 * enquiries are written — ~95 % are unchanged between passes, and rewriting them all was ~137,000
 * needless row updates a day (2 Dec 2026). Only after a COMPLETE pass are open rows it did not see
 * CLOSED (`closedAt`): activated, dead end or deleted in Synnefo, which lists none of them (checked
 * 4 Dec 2026). They are kept 90 days so an activated customer can be traced back to its enquiry
 * (by `username`), then deleted. A pass that fails part-way closes nothing.
 * One pass at a time. `scope` limits which rows the sync manages (tests; production: all).
 * Its state lives in ComplaintSyncState under ENQUIRY_SYNC_ID (same shape as the complaint poller).
 */
export const ENQUIRY_SYNC_ID = 'synnefo-enquiries'
const PAGE_SIZE = 25
/** Closed enquiries are deleted this long after they closed (owner, 4 Dec 2026). */
const KEEP_CLOSED_MS = 90 * 86_400_000
/** Never more than this many pages of one stage (a runaway `total` must not loop for ever). */
const MAX_PAGES = 400
/** Everything a pass copies (and compares) — not the bookkeeping columns. */
const FIELDS = [
  'stageCode', 'stageText', 'subCategory', 'customerName', 'mobile', 'pinCode', 'address', 'building', 'connectionsNeeded',
  'zoneName', 'leadSource', 'followUpAt', 'lastUpdateAt', 'createdOnAt', 'salesExecutive', 'salesTl', 'username',
]

const KNOWN = [SynnefoLoginError, SynnefoRequestError, SynnefoLayoutError]
const fixedMessage = (err) => (KNOWN.some((E) => err instanceof E) ? err.message : 'Enquiry sync failed')

export function createEnquirySync({ client, now = () => new Date(), pageSize = PAGE_SIZE, scope = {} } = {}) {
  let running = null
  let timer = null
  let stopped = true

  /** The fields a pass compares and writes; dates as ISO text so equal values compare equal. */
  const fingerprint = (d) => JSON.stringify(FIELDS.map((k) => (d[k] instanceof Date ? d[k].toISOString() : (d[k] ?? null))))

  /** Write the row if it is new or changed; returns 'skip' (invalid), 'same' or 'written'. */
  async function saveRow(r, stageCode, seenAt, known, closed) {
    if (!r.externalNo || !r.stageText) return 'skip'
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
      username: r.username ?? null,
    }
    const fp = fingerprint(data)
    // A closed one seen open again is written, to open it again.
    if (known.get(r.externalNo) === fp && !closed.has(r.externalNo)) return 'same'
    known.set(r.externalNo, fp) // seen twice in one pass (stage changed mid-pass): the later one wins
    closed.delete(r.externalNo)
    await prisma.synnefoEnquiry.upsert({
      where: { externalNo: r.externalNo },
      create: { externalNo: r.externalNo, ...data, seenAt },
      update: { ...data, seenAt, closedAt: null },
    })
    return 'written'
  }

  async function pass() {
    const seenAt = now()
    // What we hold, as fingerprints: one read per pass instead of a write per row.
    const stored = await prisma.synnefoEnquiry.findMany({
      where: scope,
      select: { externalNo: true, closedAt: true, ...Object.fromEntries(FIELDS.map((k) => [k, true])) },
    })
    const known = new Map(stored.map((e) => [e.externalNo, fingerprint(e)]))
    const closed = new Set(stored.filter((e) => e.closedAt).map((e) => e.externalNo))
    const saved = new Set()
    let written = 0
    try {
      for (const stage of ENQUIRY_OPEN_STAGES) {
        for (let page = 1; page <= MAX_PAGES; page++) {
          const { total, rows } = await client.fetchEnquiryPage({ stage, page })
          for (const r of rows) {
            const outcome = await saveRow(r, stage, seenAt, known, closed)
            if (outcome === 'skip') continue
            saved.add(r.externalNo)
            if (outcome === 'written') written += 1
          }
          if (!rows.length || page * pageSize >= total) break
        }
      }
    } catch (err) {
      const prev = await prisma.complaintSyncState.findUnique({ where: { id: ENQUIRY_SYNC_ID } })
      const failure = { state: 'DEGRADED', lastError: fixedMessage(err), lastRunAt: seenAt, consecutiveFailures: (prev?.consecutiveFailures ?? 0) + 1 }
      await prisma.complaintSyncState.upsert({ where: { id: ENQUIRY_SYNC_ID }, create: { id: ENQUIRY_SYNC_ID, ...failure }, update: failure })
      console.error(`Enquiry sync failed: ${fixedMessage(err)}`)
      return { ok: false, saved: saved.size, written, closed: 0, purged: 0 }
    }
    // Complete: whatever was open and this pass did not see is no longer open — closed now, kept.
    const gone = stored.filter((e) => !e.closedAt && !saved.has(e.externalNo)).map((e) => e.externalNo)
    let closedNow = 0
    for (let i = 0; i < gone.length; i += 1000) {
      closedNow += (
        await prisma.synnefoEnquiry.updateMany({
          where: { AND: [scope, { closedAt: null }, { externalNo: { in: gone.slice(i, i + 1000) } }] },
          data: { closedAt: seenAt },
        })
      ).count
    }
    const purged = (
      await prisma.synnefoEnquiry.deleteMany({ where: { AND: [scope, { closedAt: { lt: new Date(seenAt.getTime() - KEEP_CLOSED_MS) } }] } })
    ).count
    const ok = { state: 'OK', lastError: null, lastRunAt: seenAt, lastOkAt: seenAt, consecutiveFailures: 0 }
    await prisma.complaintSyncState.upsert({ where: { id: ENQUIRY_SYNC_ID }, create: { id: ENQUIRY_SYNC_ID, ...ok }, update: ok })
    return { ok: true, saved: saved.size, written, closed: closedNow, purged }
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
