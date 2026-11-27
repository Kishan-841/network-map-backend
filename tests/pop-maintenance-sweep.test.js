import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { prisma } from '../src/lib/prisma.js'
import { createPopMaintenanceService, setPopMaintenanceStorageForTests } from '../src/modules/pop-maintenance/pop-maintenance.service.js'

// Photos are hard-deleted after 2 months; only files under pop-maintenance/ (spec part 3).
const S = `popsw-${Date.now()}`
const deleted = []
let report
beforeAll(async () => {
  setPopMaintenanceStorageForTests({
    keyFromUrl: (u) => (u.startsWith('https://store.test/') ? u.slice('https://store.test/'.length) : null),
    delete: async ({ key }) => deleted.push(key),
  })
  const user = await prisma.user.create({ data: { id: `${S}-u`, name: 'u', email: `${S}@t.local`, passwordHash: 'x', role: 'TECHNICIAN' } })
  const pop = await prisma.pop.create({ data: { name: `${S} POP`, latitude: 1, longitude: 1, createdById: user.id } })
  report = await prisma.popMaintenance.create({ data: { popId: pop.id, month: '2026-08', createdById: user.id } })
  const p = (item, url, takenAt) => prisma.popMaintenancePhoto.create({ data: { maintenanceId: report.id, item, phase: 'BEFORE', url, takenAt } })
  await p('RACK', `https://store.test/pop-maintenance/${report.id}/old.jpg`, new Date('2026-09-01T00:00:00Z'))
  await p('OLT', 'https://store.test/2026/09/cheque.jpg', new Date('2026-09-01T00:00:00Z')) // not ours to delete
  await p('FMS', `https://store.test/pop-maintenance/${report.id}/new.jpg`, new Date('2026-11-20T00:00:00Z'))
})
afterAll(async () => {
  setPopMaintenanceStorageForTests(null)
  await prisma.pop.deleteMany({ where: { name: `${S} POP` } })
  await prisma.user.deleteMany({ where: { id: `${S}-u` } })
  await prisma.$disconnect()
})

describe('deleteOldPhotos', () => {
  it('deletes maintenance files older than 2 months, never other files, and keeps the rows', async () => {
    const out = await createPopMaintenanceService({ now: () => new Date('2026-11-27T10:00:00Z') }).deleteOldPhotos()
    expect(deleted).toEqual([`pop-maintenance/${report.id}/old.jpg`])
    const rows = await prisma.popMaintenancePhoto.findMany({ where: { maintenanceId: report.id }, orderBy: { item: 'asc' } })
    expect(rows.map((r) => [r.item, r.url === null])).toEqual([
      ['RACK', true],
      ['OLT', true],
      ['FMS', false],
    ])
    expect(out.files).toBe(1)
  })
})
