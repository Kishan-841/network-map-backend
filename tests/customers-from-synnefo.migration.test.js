import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { prisma } from '../src/lib/prisma.js'

// Migration 20261203000000_customers_from_synnefo (spec 2026-12-03): building optional, username unique,
// deleting a building keeps its customers (building-less).
const S = `cfs-${Date.now()}`
let zone

beforeAll(async () => {
  zone = await prisma.zone.create({ data: { name: `${S}-zone`, city: 'Test' } })
  await prisma.user.create({ data: { id: `${S}-u`, name: 'u', email: `${S}@t.local`, passwordHash: 'x', role: 'ADMIN' } })
})
afterAll(async () => {
  await prisma.customer.deleteMany({ where: { username: { startsWith: S } } })
  await prisma.building.deleteMany({ where: { zoneId: zone.id } })
  await prisma.user.delete({ where: { id: `${S}-u` } })
  await prisma.zone.delete({ where: { id: zone.id } })
})

describe('Customer after the Synnefo migration', () => {
  it('can be stored without a building', async () => {
    const c = await prisma.customer.create({ data: { username: `${S}-a`, name: 'A', mobile: '9000000001' } })
    expect(c.buildingId).toBeNull()
  })

  it('username is unique', async () => {
    await prisma.customer.create({ data: { username: `${S}-b`, name: 'B', mobile: '9000000002' } })
    await expect(prisma.customer.create({ data: { username: `${S}-b`, name: 'B2', mobile: '9000000003' } })).rejects.toMatchObject({
      code: 'P2002',
    })
  })

  it('deleting a building leaves its customers without one', async () => {
    const b = await prisma.building.create({
      data: { buildingName: `${S} B`, formattedAddress: 'x', latitude: 18.5, longitude: 73.8, zoneId: zone.id, createdById: `${S}-u` },
    })
    const c = await prisma.customer.create({ data: { username: `${S}-c`, name: 'C', mobile: '9000000004', buildingId: b.id } })
    await prisma.building.delete({ where: { id: b.id } })
    expect((await prisma.customer.findUnique({ where: { id: c.id } })).buildingId).toBeNull()
  })
})
