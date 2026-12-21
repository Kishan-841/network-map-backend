import { ApiError } from '../../lib/api-error.js'
import { OPEN_STATUSES } from '../../lib/complaints/map-row.js'
import { istDay } from '../../lib/visit-plan.js'
import { boundingBox, haversineMeters, pointInPolygon } from '../../lib/geo.js'
import { foldBuildingName } from '../../lib/customers.js'
import { createCustomerScope } from '../customers/customer-scope.js'

const SYNC_ID = 'synnefo'

/** Age buckets for the list (spec 2026-12-21), in hours: [from, to). */
export const AGE_BUCKETS = [
  ['lt2', 0, 2],
  ['2to4', 2, 4],
  ['4to8', 4, 8],
  ['8to12', 8, 12],
  ['12to24', 12, 24],
  ['gt24', 24, Infinity],
]

/**
 * How long a complaint has been (or was) open: raised → now while open, raised → last modified once finished.
 * @param {{ status: string, raisedAt: Date, modifiedAt: Date }} c
 * @param {number|Date} now
 */
export function ageBucket({ status, raisedAt, modifiedAt }, now) {
  const end = OPEN_STATUSES.includes(status) ? new Date(now).getTime() : new Date(modifiedAt).getTime()
  const hours = (end - new Date(raisedAt).getTime()) / 3600_000
  return (AGE_BUCKETS.find(([, from, to]) => hours >= from && hours < to) ?? AGE_BUCKETS[0])[0]
}

/**
 * Complaints for the staff app (spec 2026-10-26-complaints-design §5, §7).
 *
 * Reads ride the customer's BUILDING read rule — the buildings service owns `readScope` — so a
 * complaint list is never wider than the customers list, and an out-of-scope complaint is the
 * same 404 its building gives. A role the rule allows nothing gets an empty list, not a 403.
 *
 * Remarks come from the source (Synnefo) when the complaint page opens: cached `remarksTtlMs`,
 * one in-flight fetch per complaint. The page waits at most `remarksDeadlineMs` (300 ms — it was
 * 4 s, and a two-page Synnefo scrape behind the poller made pages take 2.4 s; audit 1 Dec 2026); past that it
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
  remarksDeadlineMs = 300,
  customerScope = createCustomerScope({ buildingService, customerRepository }),
}) {
  // A complaint is readable when its customer is (customer-scope.js: the building's rule, or the Synnefo zone
  // name for a customer with no building — spec 2026-12-03).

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
    if (status === 'done') return { status: { in: DONE_STATUSES } }
    // The app tab's default (spec 2026-12-19): today's, plus anything older that is still open.
    if (status === 'today_or_open') return { OR: [{ raisedAt: { gte: since } }, { status: { in: OPEN_STATUSES } }] }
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
    const done = status === 'done' || Boolean(TODAY_STATUSES[status]) || DONE_STATUSES.includes(status)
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
      building: c.customer.building ?? null,
      wing: c.customer.wing ?? null,
    }
  }

  async function syncSummary() {
    const s = await repo.getSyncState(SYNC_ID)
    return s ? { state: s.state, lastOkAt: s.lastOkAt, lastRunAt: s.lastRunAt } : { state: 'NEVER', lastOkAt: null, lastRunAt: null }
  }

  async function listComplaints(query, actor) {
    const customers = await customerScope.of(actor)
    const { buildings } = customers
    // The scope (and its narrowing) first; the user's filters can only cut it down.
    const customerWhere = await customers.where({ zoneId: query.zoneId, buildingId: query.buildingId })
    const scope = { customer: customerWhere, ...(query.customerId && { customerId: query.customerId }) }
    const filters = [searchWhere(query.q), query.type ? { type: query.type } : null, raisedWhere(query.raisedFrom, query.raisedTo)].filter(Boolean)
    const base = filters.length ? { AND: [scope, ...filters] } : scope
    const since = istMidnight()
    const status = statusWhere(query.status, since)
    const where = status ? { AND: [base, status] } : base
    const page = query.page
    const pageSize = query.pageSize

    // Age (spec 2026-12-21): one light read of the list's own where, bucketed here. With `age` set, its ids
    // narrow rows and total; the bucket counts never take the age filter.
    const ageRowsWork = repo.listAgeRows(where)
    const t = now()
    let listWhere = where
    if (query.age) {
      const ids = (await ageRowsWork).filter((c) => ageBucket(c, t) === query.age).map((c) => c.id)
      listWhere = { AND: [where, { id: { in: ids } }] }
    }

    const [rows, total, byStatus, resolvedToday, closedToday, types, sync, ageRows] = await Promise.all([
      repo.listPage({
        where: listWhere,
        orderBy: listOrder(query.status),
        skip: (page - 1) * pageSize,
        take: pageSize,
      }),
      repo.count(listWhere),
      repo.countByStatus(base),
      repo.count({ AND: [base, { status: 'RESOLVED', modifiedAt: { gte: since } }] }),
      repo.count({ AND: [base, { status: 'CLOSED', modifiedAt: { gte: since } }] }),
      repo.distinctTypes(scope),
      syncSummary(),
      ageRowsWork,
    ])
    const ages = Object.fromEntries(AGE_BUCKETS.map(([key]) => [key, 0]))
    for (const c of ageRows) ages[ageBucket(c, t)] += 1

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
        ages,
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
      const at = new Date(now())
      await repo.replaceRemarks(c.id, result.remarks, at)
      return { remarks: result.remarks, at }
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
    // The building owns the read rule: out of scope → the same 404 it gives. Checked on the
    // building fields the complaint already carries — it used to load the whole building
    // (photos, boundary, OLT…) just to throw it away (audit, 1 Dec 2026).
    if (!(await customerScope.of(actor)).canRead(c.customer)) throw ApiError.notFound('Complaint not found')

    let remarksStale = false
    let remarksRefreshing = false
    const fresh = c.remarksFetchedAt && now() - c.remarksFetchedAt.getTime() < remarksTtlMs
    if (!fresh && getSource()?.enabled) {
      const outcome = await waitAtMost(refreshRemarks(c), remarksDeadlineMs)
      // Fresh remarks in time: use them as they are, no second read of the whole complaint.
      if (outcome.done && outcome.ok) c = { ...c, remarksFetchedAt: outcome.ok.at, remarks: outcome.ok.remarks }
      else if (outcome.done) remarksStale = true
      else remarksRefreshing = true
    }

    const { customer, events, remarks, ...fields } = c
    return {
      ...fields,
      customer: { id: customer.id, name: customer.name, username: customer.username, mobile: customer.mobile, connState: customer.connState, connCheckedAt: customer.connCheckedAt },
      building: customer.building
        ? (({ id, buildingName, latitude, longitude, zone }) => ({ id, buildingName, latitude, longitude, zone }))(customer.building)
        : null,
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

  /** The tab badge: open complaints (pending + waiting) in scope — one count, every minute per user. */
  async function openCount(actor) {
    const customerWhere = await (await customerScope.of(actor)).where()
    return { open: await repo.count({ customer: customerWhere, status: { in: OPEN_STATUSES } }) }
  }

  /** Hour-wise chart (spec 2026-12-19 §2): complaints raised today (IST) in scope, all 24 IST hours. */
  async function hourly(actor) {
    const since = istMidnight()
    const customerWhere = await (await customerScope.of(actor)).where()
    const times = await repo.listRaisedAt({ customer: customerWhere, raisedAt: { gte: since } })
    const hours = Array.from({ length: 24 }, (_, hour) => ({ hour, count: 0 }))
    for (const t of times) {
      const hour = Math.floor((t.getTime() - since.getTime()) / 3600_000)
      if (hour >= 0 && hour < 24) hours[hour].count += 1
    }
    return { day: istDay(since), hours }
  }

  /** The complaint for Fetch location, or the same 404 its page gives when it is outside the actor's scope. */
  async function locationComplaint(id, actor) {
    const c = await repo.findForLocation(id)
    if (!c || !(await customerScope.of(actor)).canRead(c.customer)) throw ApiError.notFound('Complaint not found')
    return c
  }

  const NEARBY_RADIUS_M = 100
  const NEARBY_MAX = 5

  /** Roles that see every zone; everyone else is held to their own zones plus the customer's (security review, 19 Dec). */
  const ALL_ZONES = ['ADMIN', 'SUPERVISOR']
  const outsideZones = () => new ApiError(422, 'OUTSIDE_ZONES', 'This spot is outside our zones — ask an admin')

  /** The customer's own zone: its building's, else the zone its Synnefo zone name folds to. */
  function customerZone(zones, customer) {
    if (customer.building?.zoneId) return zones.find((z) => z.id === customer.building.zoneId) ?? null
    const fold = foldBuildingName(customer.networkZone)
    return fold ? (zones.find((z) => foldBuildingName(z.name) === fold) ?? null) : null
  }

  /**
   * "Is it one of these?" (spec 2026-12-19 §3b, §5): up to 5 of our buildings within 100 m, nearest first — id, name
   * and distance only. `linkable` = the actor may put the customer under it (PATCH /customers/:id/building checks the
   * building's read rule). Never blocks: a zone-scoped actor standing inside one of their zones or the customer's
   * (boundary) also sees the buildings they can't link, by name and distance with `id: null`; anywhere else (outside
   * every drawn boundary, or a zone with none) only the ones they can link — buildings they already read, so the
   * endpoint can't be walked across the city to learn others' names.
   */
  async function nearbyBuildings(id, { latitude, longitude }, actor) {
    const c = await locationComplaint(id, actor)
    let showForeign = true
    if (!ALL_ZONES.includes(actor?.role)) {
      const zones = await repo.zonesForLocation()
      const allowed = new Set(actor?.zoneIds ?? [])
      const own = customerZone(zones, c.customer)
      if (own) allowed.add(own.id)
      showForeign = zones.some((z) => allowed.has(z.id) && pointInPolygon(latitude, longitude, z.boundary))
    }
    const [candidates, canRead] = await Promise.all([
      repo.buildingsInBox(boundingBox(latitude, longitude, NEARBY_RADIUS_M)),
      buildingService.readScope(actor),
    ])
    const buildings = candidates
      .map((b) => ({ b, distanceMeters: Math.round(haversineMeters(latitude, longitude, b.latitude, b.longitude)) }))
      .map((x) => ({ ...x, linkable: Boolean(canRead(x.b)) }))
      .filter((x) => x.distanceMeters <= NEARBY_RADIUS_M && (showForeign || x.linkable))
      .sort((x, y) => x.distanceMeters - y.distanceMeters || x.b.id.localeCompare(y.b.id))
      .slice(0, NEARBY_MAX)
      .map(({ b, distanceMeters, linkable }) => ({ id: linkable ? b.id : null, buildingName: b.buildingName, distanceMeters, linkable }))
    return { buildings }
  }

  /**
   * The zone for a new building (spec 2026-12-19 §4): the containing zone that is the customer's; else a containing
   * zone of the actor's; else the customer's own zone. ADMIN / SUPERVISOR may also land in any other containing zone
   * (before the customer's). Null = 422.
   */
  function zoneFor(zones, { latitude, longitude }, customer, actor) {
    const own = customerZone(zones, customer)
    const containing = zones.filter((z) => pointInPolygon(latitude, longitude, z.boundary))
    const mine = new Set(actor?.zoneIds ?? [])
    return (
      containing.find((z) => z.id === own?.id) ??
      containing.find((z) => mine.has(z.id)) ??
      (ALL_ZONES.includes(actor?.role) ? containing[0] : null) ??
      own ??
      null
    )
  }

  /** Fetch location → a new building, with the complaint's customer under it (spec 2026-12-19 §4). */
  async function createBuildingFromComplaint(id, { buildingName, latitude, longitude }, actor) {
    const c = await locationComplaint(id, actor)
    if (c.customer.buildingId) throw ApiError.conflict('This customer is already under a building')
    const zone = zoneFor(await repo.zonesForLocation(), { latitude, longitude }, c.customer, actor)
    if (!zone) throw outsideZones()
    const city = zone.city ? await repo.cityByName(zone.city.trim()) : null
    const formattedAddress =
      [c.address, c.customer.address, c.buildingText].map((v) => v?.trim()).find(Boolean) ?? `Added from complaint ${c.externalNo}`
    const building = await repo.createBuildingForCustomer(c.customer.id, {
      buildingName,
      formattedAddress,
      latitude,
      longitude,
      zoneId: zone.id,
      ...(city && { cityId: city.id }),
      source: 'COVERAGE',
      createdById: actor.id,
    })
    if (!building) throw ApiError.conflict('This customer is already under a building')
    return { building, customerId: c.customer.id }
  }

  return { listComplaints, getComplaint, syncStatus, openCount, hourly, nearbyBuildings, createBuildingFromComplaint }
}
