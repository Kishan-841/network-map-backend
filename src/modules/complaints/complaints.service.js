import { ApiError } from '../../lib/api-error.js'
import { OPEN_STATUSES } from '../../lib/complaints/map-row.js'
import { istDay } from '../../lib/visit-plan.js'

const SYNC_ID = 'synnefo'

/**
 * Complaints for the staff app (spec 2026-10-26-complaints-design §5, §7).
 *
 * Reads ride the customer's BUILDING read rule — the buildings service owns `readScope` — so a
 * complaint list is never wider than the customers list, and an out-of-scope complaint is the
 * same 404 its building gives. A role the rule allows nothing gets an empty list, not a 403.
 *
 * Remarks come from the source (Synnefo) when the complaint page opens: cached `remarksTtlMs`,
 * one in-flight fetch per complaint. The page waits at most `remarksDeadlineMs`; past that it
 * gets the stored remarks with `remarksRefreshing: true` while the fetch finishes in the
 * background and stores its answer (the app asks again shortly). A failed fetch →
 * `remarksStale: true`.
 */
export function createComplaintsService({
  complaintsRepository: repo,
  customerRepository,
  buildingService,
  getSource,
  now = Date.now,
  remarksTtlMs = 5 * 60_000,
  remarksDeadlineMs = 4_000,
}) {
  /** Buildings (with customers) this actor may read — always an explicit id list. */
  async function scopedBuildings(actor) {
    const canRead = await buildingService.readScope(actor)
    const rows = await customerRepository.listBuildingsWithCustomers()
    return rows.filter((b) => canRead(b))
  }

  function searchWhere(q) {
    if (!q) return null
    const digits = q.replace(/\D/g, '')
    const ci = (field) => ({ [field]: { contains: q, mode: 'insensitive' } })
    return {
      OR: [
        ci('externalNo'),
        ci('customerName'),
        ci('username'),
        ci('description'),
        ...(digits.length >= 3 ? [{ mobile: { contains: digits } }] : []),
      ],
    }
  }

  const DONE_STATUSES = ['RESOLVED', 'CLOSED']

  /** `*_today` lists = finished since IST midnight — the same rule as their counts. */
  const TODAY_STATUSES = { resolved_today: ['RESOLVED'], closed_today: ['CLOSED'], done_today: DONE_STATUSES }

  function statusWhere(status, since) {
    if (status === 'all') return null
    if (status === 'open') return { status: { in: OPEN_STATUSES } }
    if (TODAY_STATUSES[status]) return { status: { in: TODAY_STATUSES[status] }, modifiedAt: { gte: since } }
    return { status }
  }

  /** Raised between two IST days (inclusive), from the date filter. */
  function raisedWhere(from, to) {
    if (!from && !to) return null
    const raisedAt = {}
    if (from) raisedAt.gte = new Date(`${from}T00:00:00+05:30`)
    if (to) raisedAt.lt = new Date(new Date(`${to}T00:00:00+05:30`).getTime() + 24 * 3600_000)
    return { raisedAt }
  }

  /** Done lists: most recently finished first. Everything else: newest raised first. */
  function listOrder(status) {
    const done = Boolean(TODAY_STATUSES[status]) || DONE_STATUSES.includes(status)
    return [{ [done ? 'modifiedAt' : 'raisedAt']: 'desc' }, { id: 'asc' }]
  }

  const istMidnight = () => new Date(`${istDay(new Date(now()))}T00:00:00+05:30`)

  function toListRow(c) {
    return {
      id: c.id,
      externalNo: c.externalNo,
      status: c.status,
      statusText: c.statusText,
      type: c.type,
      description: c.description,
      channel: c.channel,
      assignedTo: c.assignedTo,
      openFor: c.openFor,
      raisedAt: c.raisedAt,
      modifiedAt: c.modifiedAt,
      customer: { id: c.customer.id, name: c.customer.name, username: c.customer.username, mobile: c.customer.mobile },
      building: c.customer.building,
      wing: c.customer.wing ?? null,
    }
  }

  async function syncSummary() {
    const s = await repo.getSyncState(SYNC_ID)
    return s ? { state: s.state, lastOkAt: s.lastOkAt, lastRunAt: s.lastRunAt } : { state: 'NEVER', lastOkAt: null, lastRunAt: null }
  }

  async function listComplaints(query, actor) {
    const buildings = await scopedBuildings(actor)
    const ids = buildings
      .filter((b) => (!query.zoneId || b.zoneId === query.zoneId) && (!query.buildingId || b.id === query.buildingId))
      .map((b) => b.id)
    // The scope (and its narrowing) first; the user's filters can only cut it down.
    const scope = { customer: { buildingId: { in: ids } }, ...(query.customerId && { customerId: query.customerId }) }
    const filters = [searchWhere(query.q), query.type ? { type: query.type } : null, raisedWhere(query.raisedFrom, query.raisedTo)].filter(Boolean)
    const base = filters.length ? { AND: [scope, ...filters] } : scope
    const since = istMidnight()
    const status = statusWhere(query.status, since)
    const where = status ? { AND: [base, status] } : base
    const page = query.page
    const pageSize = query.pageSize

    const [rows, total, byStatus, resolvedToday, closedToday, types, sync] = await Promise.all([
      repo.listPage({
        where,
        orderBy: listOrder(query.status),
        skip: (page - 1) * pageSize,
        take: pageSize,
      }),
      repo.count(where),
      repo.countByStatus(base),
      repo.count({ AND: [base, { status: 'RESOLVED', modifiedAt: { gte: since } }] }),
      repo.count({ AND: [base, { status: 'CLOSED', modifiedAt: { gte: since } }] }),
      repo.distinctTypes(scope),
      syncSummary(),
    ])

    const zones = new Map()
    for (const b of buildings) if (b.zone) zones.set(b.zone.id, b.zone)
    const pending = byStatus.PENDING ?? 0
    const waiting = byStatus.WAITING_CUSTOMER ?? 0
    return {
      rows: rows.map(toListRow),
      total,
      page,
      pageSize,
      counts: {
        open: pending + waiting,
        pending,
        waiting,
        resolvedToday,
        closedToday,
        doneToday: resolvedToday + closedToday,
        all: Object.values(byStatus).reduce((sum, n) => sum + n, 0),
      },
      facets: { types, zones: [...zones.values()].sort((a, b) => a.name.localeCompare(b.name)) },
      sync,
    }
  }

  // complaint id → in-flight remarks fetch, so two people opening it share one source request.
  // The fetch always runs to the end and stores its answer, even after the page stopped waiting.
  const inflight = new Map()

  function refreshRemarks(c) {
    if (inflight.has(c.id)) return inflight.get(c.id)
    const work = (async () => {
      const source = getSource()
      if (!source?.enabled) return false
      const result = await source.remarks(c.externalNo)
      if (!result?.found) return false
      await repo.replaceRemarks(c.id, result.remarks, new Date(now()))
      return true
    })().finally(() => inflight.delete(c.id))
    work.catch(() => {}) // a background failure only means the stored remarks stay
    inflight.set(c.id, work)
    return work
  }

  /** The fetch's outcome, or `{ done: false }` once the page has waited long enough. */
  function waitAtMost(work, ms) {
    let timer
    const timeout = new Promise((resolve) => {
      timer = setTimeout(() => resolve({ done: false }), ms)
      timer.unref?.()
    })
    const outcome = work.then((ok) => ({ done: true, ok }), () => ({ done: true, failed: true }))
    return Promise.race([outcome, timeout]).finally(() => clearTimeout(timer))
  }

  async function getComplaint(id, actor) {
    let c = await repo.findDetail(id)
    if (!c) throw ApiError.notFound('Complaint not found')
    // The building owns the read rule: out of scope → the same 404 it gives.
    await buildingService.getBuilding(c.customer.buildingId, actor).catch((err) => {
      if (err?.statusCode === 404 || err?.status === 404) throw ApiError.notFound('Complaint not found')
      throw err
    })

    let remarksStale = false
    let remarksRefreshing = false
    const fresh = c.remarksFetchedAt && now() - c.remarksFetchedAt.getTime() < remarksTtlMs
    if (!fresh && getSource()?.enabled) {
      const outcome = await waitAtMost(refreshRemarks(c), remarksDeadlineMs)
      if (outcome.done && outcome.ok) c = (await repo.findDetail(id)) ?? c
      else if (outcome.done) remarksStale = true
      else remarksRefreshing = true
    }

    const { customer, events, remarks, ...fields } = c
    return {
      ...fields,
      customer: { id: customer.id, name: customer.name, username: customer.username, mobile: customer.mobile, connState: customer.connState, connCheckedAt: customer.connCheckedAt },
      building: customer.building,
      wing: customer.wing ?? null,
      events: events.map(({ notifiedAt, complaintId, ...e }) => e),
      remarks: remarks.map(({ kind, text, by, at }) => ({ kind, text, by, at })),
      remarksStale,
      remarksRefreshing,
    }
  }

  async function syncStatus() {
    return (await repo.getSyncState(SYNC_ID)) ?? { id: SYNC_ID, state: 'NEVER' }
  }

  return { listComplaints, getComplaint, syncStatus }
}
