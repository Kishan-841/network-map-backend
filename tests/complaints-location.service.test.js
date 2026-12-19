import { describe, it, expect } from 'vitest'
import { createComplaintsService } from '../src/modules/complaints/complaints.service.js'
import { complaintsRepository as realRepo } from '../src/modules/complaints/complaints.repository.js'

// Zone choice for Fetch location (security review, 19 Dec 2026): a zone-scoped actor never lands a building in a zone
// that is neither theirs nor the customer's. Scope is faked open so the zone rule is tested on its own.
const box = (lat, lng) => [
  { latitude: lat, longitude: lng },
  { latitude: lat, longitude: lng + 0.1 },
  { latitude: lat + 0.1, longitude: lng + 0.1 },
  { latitude: lat + 0.1, longitude: lng },
]
const ZONES = [
  { id: 'zx', name: 'Foreign', city: 'x', boundary: box(5, 60) },
  { id: 'za', name: 'Mine', city: 'x', boundary: box(7, 62) },
]

function setup({ networkZone = null, buildingsInBox = [] } = {}) {
  const created = []
  const repo = {
    findForLocation: async () => ({
      id: 'c1', externalNo: 'COMP1', address: null, buildingText: null,
      customer: { id: 'cust', buildingId: null, building: null, address: null, networkZone },
    }),
    zonesForLocation: async () => ZONES,
    cityByName: async () => null,
    buildingsInBox: async () => buildingsInBox,
    createBuildingForCustomer: async (customerId, data) => {
      created.push(data)
      return { id: 'b-new', buildingName: data.buildingName, latitude: data.latitude, longitude: data.longitude }
    },
  }
  const service = createComplaintsService({
    complaintsRepository: repo,
    customerRepository: {},
    buildingService: { readScope: async () => (b) => b.zoneId === 'za' },
    getSource: () => null,
    customerScope: { of: async () => ({ canRead: () => true }) },
  })
  return { service, created, repo }
}

const tech = { id: 'u1', role: 'TECHNICIAN', zoneIds: ['za'] }
const admin = { id: 'u0', role: 'ADMIN', zoneIds: [] }
const body = { buildingName: 'Sai', latitude: 5.05, longitude: 60.05 }

describe('fetch location — zone choice', () => {
  it('the fakes only use methods the real repository has', () => {
    for (const m of Object.keys(setup().repo)) expect(typeof realRepo[m]).toBe('function')
  })

  it('a technician on a spot inside a zone that is neither theirs nor the customer\'s (customer has no zone) → 422, nothing created', async () => {
    const { service, created } = setup()
    await expect(service.createBuildingFromComplaint('c1', body, tech)).rejects.toMatchObject({ status: 422, code: 'OUTSIDE_ZONES' })
    expect(created).toEqual([])
  })

  it("a technician's spot in a foreign zone falls back to the customer's own zone", async () => {
    const { service, created } = setup({ networkZone: 'MINE' })
    await service.createBuildingFromComplaint('c1', body, tech)
    expect(created[0].zoneId).toBe('za')
  })

  it('a technician inside their own zone gets it', async () => {
    const { service, created } = setup()
    await service.createBuildingFromComplaint('c1', { ...body, latitude: 7.05, longitude: 62.05 }, tech)
    expect(created[0].zoneId).toBe('za')
  })

  it('an admin keeps the boundary that holds the spot', async () => {
    const { service, created } = setup()
    await service.createBuildingFromComplaint('c1', body, admin)
    expect(created[0].zoneId).toBe('zx')
  })
})

describe('nearby — zone gate and masking', () => {
  const rows = [
    { id: 'b1', buildingName: 'Mine Tower', latitude: 7.05, longitude: 62.05, zoneId: 'za' },
    { id: 'b2', buildingName: 'Their Tower', latitude: 7.0502, longitude: 62.05, zoneId: 'zq' },
  ]

  it('outside their zones and the customer\'s: only the rows they can link — never blocked, nothing foreign', async () => {
    const far = rows.map((r) => ({ ...r, latitude: r.latitude - 2, longitude: r.longitude - 2 })) // 5.05 / 60.05: zone zx
    const { service } = setup({ buildingsInBox: far })
    const { buildings } = await service.nearbyBuildings('c1', { latitude: 5.05, longitude: 60.05 }, tech)
    expect(buildings).toEqual([{ id: 'b1', buildingName: 'Mine Tower', distanceMeters: 0, linkable: true }])
  })

  it('inside their zone: non-linkable rows lose their id, linkable rows are unchanged', async () => {
    const { service } = setup({ buildingsInBox: rows })
    const { buildings } = await service.nearbyBuildings('c1', { latitude: 7.05, longitude: 62.05 }, tech)
    expect(buildings).toEqual([
      { id: 'b1', buildingName: 'Mine Tower', distanceMeters: 0, linkable: true },
      { id: null, buildingName: 'Their Tower', distanceMeters: 22, linkable: false },
    ])
  })

  it('an admin may ask anywhere', async () => {
    const { service } = setup({ buildingsInBox: [] })
    expect(await service.nearbyBuildings('c1', { latitude: 1, longitude: 1 }, admin)).toEqual({ buildings: [] })
  })
})
