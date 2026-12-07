import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import request from 'supertest'
import jwt from 'jsonwebtoken'
import { createApp } from '../src/app.js'
import { env } from '../src/config/env.js'
import { prisma } from '../src/lib/prisma.js'

// Bulk import of area heads + technicians (spec 2026-12-07-technician-bulk-import-design).
const admin = jwt.sign({ sub: 'test-admin', role: 'ADMIN' }, env.jwtSecret, { audience: 'staff', expiresIn: '1h' })
const S = `bt${Date.now()}`
const dom = `bulktech-${S}.local`
const at = (local) => `${local}@${dom}`
const Z = {}
const post = (users) => request(createApp()).post('/api/v1/users/bulk').set('Authorization', `Bearer ${admin}`).send({ users })
const user = (email) => prisma.user.findUnique({ where: { email }, include: { assignedZones: { select: { name: true } } } })
const zoneNames = (u) => u.assignedZones.map((z) => z.name).sort()

beforeAll(async () => {
  for (const k of ['one', 'two', 'three']) Z[k] = await prisma.zone.create({ data: { name: `${S} Zone ${k}`, city: 'Test' } })
  // An existing area head with zone three, for a technician that points at an account already in the system.
  await prisma.user.create({
    data: { name: `Old Head ${S}`, email: at('oldhead'), passwordHash: 'x', role: 'AREA_HEAD', assignedZones: { connect: [{ id: Z.three.id }] } },
  })
  await prisma.user.create({ data: { name: 'Old Tech', email: at('oldtech'), passwordHash: 'x', role: 'TECHNICIAN' } })
})
afterAll(async () => {
  await prisma.user.updateMany({ where: { email: { endsWith: `@${dom}` } }, data: { managerId: null, teamLeaderId: null } })
  await prisma.user.deleteMany({ where: { email: { endsWith: `@${dom}` } } })
  await prisma.zone.deleteMany({ where: { name: { startsWith: S } } })
})

describe('POST /users/bulk — area heads and technicians', () => {
  it('creates an area head and its technicians; zones by name, case-insensitive, comma list trimmed and deduped', async () => {
    const res = await post([
      // the technician first on purpose: it points at a head further down the sheet
      { name: 'Tech A', email: at('techa'), password: 'Passw0rd1', role: 'TECHNICIAN', reportsToEmail: at('HEAD').toUpperCase(), zoneNames: [` ${S} zone ONE `, `${S} Zone one`] },
      { name: 'Head', email: at('head'), password: 'Passw0rd1', role: 'Area head', zoneNames: [`${S} Zone one`, `${S} zone two`] },
    ])
    expect(res.status).toBe(200)
    expect(res.body.data.errors).toEqual([])
    expect(res.body.data.created).toHaveLength(2)
    const head = await user(at('head'))
    const tech = await user(at('techa'))
    expect(head.role).toBe('AREA_HEAD')
    expect(head.managerId).toBeNull()
    expect(zoneNames(head)).toEqual([`${S} Zone one`, `${S} Zone two`])
    expect(tech.role).toBe('TECHNICIAN')
    expect(tech.managerId).toBe(head.id)
    expect(zoneNames(tech)).toEqual([`${S} Zone one`])
  })

  it("a technician with no zones gets its area head's zones (head in the sheet, and an existing head)", async () => {
    const res = await post([
      { name: 'Head B', email: at('headb'), password: 'Passw0rd1', role: 'AREA_HEAD', zoneNames: [`${S} Zone two`] },
      { name: 'Tech B', email: at('techb'), password: 'Passw0rd1', role: 'TECHNICIAN', reportsToEmail: at('headb') },
      { name: 'Tech C', email: at('techc'), password: 'Passw0rd1', role: 'technician', reportsToEmail: at('oldhead') },
    ])
    expect(res.body.data.errors).toEqual([])
    expect(zoneNames(await user(at('techb')))).toEqual([`${S} Zone two`])
    const techc = await user(at('techc'))
    expect(zoneNames(techc)).toEqual([`${S} Zone three`])
    expect(techc.managerId).toBe((await user(at('oldhead'))).id)
  })

  it('errors: unknown zone; area head without zones; technician without reports-to; reports-to is not an area head; nothing is created', async () => {
    const res = await post([
      { name: 'H1', email: at('h1'), password: 'Passw0rd1', role: 'AREA_HEAD', zoneNames: ['Atlantis'] },
      { name: 'H2', email: at('h2'), password: 'Passw0rd1', role: 'AREA_HEAD' },
      { name: 'T1', email: at('t1'), password: 'Passw0rd1', role: 'TECHNICIAN' },
      { name: 'T2', email: at('t2'), password: 'Passw0rd1', role: 'TECHNICIAN', reportsToEmail: at('oldtech') },
    ])
    expect(res.status).toBe(200)
    const msg = (row) => res.body.data.errors.filter((e) => e.row === row).map((e) => e.message).join(' | ')
    expect(msg(1)).toContain('Atlantis')
    expect(msg(2).toLowerCase()).toContain('zone')
    expect(msg(3).toLowerCase()).toContain('area head')
    expect(msg(4).toLowerCase()).toContain('must be an area head')
    expect(res.body.data.created).toEqual([])
    expect(await prisma.user.count({ where: { email: { in: [at('h1'), at('h2'), at('t1'), at('t2')] } } })).toBe(0)
  })

  it('sales rows still work and a team leader takes zones from the sheet', async () => {
    const res = await post([
      { name: 'SM', email: at('sm'), password: 'Passw0rd1', role: 'Sales manager' },
      { name: 'TL', email: at('tl'), password: 'Passw0rd1', role: 'Team leader', reportsToEmail: at('sm'), zoneNames: [`${S} Zone three`] },
    ])
    expect(res.body.data.errors).toEqual([])
    const tl = await user(at('tl'))
    expect(tl.managerId).toBe((await user(at('sm'))).id)
    expect(zoneNames(tl)).toEqual([`${S} Zone three`])
  })

  // 7 Dec 2026: the owner's real sheet names the TL ("NIKHIL MAZIRE") instead of giving an email.
  it("reports-to may be the area head's name (sheet or existing, any case/spacing); emails are saved lowercase", async () => {
    const res = await post([
      { name: 'Tech N', email: at('TechN').replace('techn', 'TechN'), password: 'Passw0rd1', role: 'TECHNICIAN', reportsToEmail: `nikhil   ${S.toUpperCase()}` },
      { name: `NIKHIL ${S}`, email: at('nikhil'), password: 'Passw0rd1', role: 'AREA_HEAD', zoneNames: [`${S} Zone one`] },
      { name: 'Tech O', email: at('techo'), password: 'Passw0rd1', role: 'TECHNICIAN', reportsToEmail: `old head ${S}` },
    ])
    expect(res.body.data.errors).toEqual([])
    const n = await user(at('techn'))
    expect(n).not.toBeNull()
    expect(n.managerId).toBe((await user(at('nikhil'))).id)
    expect(zoneNames(n)).toEqual([`${S} Zone one`])
    expect((await user(at('techo'))).managerId).toBe((await user(at('oldhead'))).id)
  })

  it('a name that matches no area head, or two, is an error that says so', async () => {
    const res = await post([
      { name: `Twin ${S}`, email: at('twin1'), password: 'Passw0rd1', role: 'AREA_HEAD', zoneNames: [`${S} Zone one`] },
      { name: `twin ${S}`, email: at('twin2'), password: 'Passw0rd1', role: 'AREA_HEAD', zoneNames: [`${S} Zone one`] },
      { name: 'T3', email: at('t3'), password: 'Passw0rd1', role: 'TECHNICIAN', reportsToEmail: `Twin ${S}` },
      { name: 'T4', email: at('t4'), password: 'Passw0rd1', role: 'TECHNICIAN', reportsToEmail: `Nobody ${S}` },
    ])
    const msg = (row) => res.body.data.errors.filter((e) => e.row === row).map((e) => e.message).join(' | ')
    expect(msg(3)).toMatch(/more than one area head/i)
    expect(msg(4)).toMatch(/not in the file or the system/)
    expect(res.body.data.created).toEqual([])
  })
})
