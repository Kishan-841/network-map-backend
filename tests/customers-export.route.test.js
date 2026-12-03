import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import request from 'supertest'
import jwt from 'jsonwebtoken'
import ExcelJS from 'exceljs'
import { createApp } from '../src/app.js'
import { env } from '../src/config/env.js'
import { prisma } from '../src/lib/prisma.js'
import { CUSTOMER_SHEET_HEADERS } from '../src/modules/customers/customer-workbook.js'

// GET /customers/export.xlsx — every customer, in the upload template's columns, so the file can be uploaded back
// (owner, 3 Dec 2026: a backup before Synnefo becomes the only source of customers).
const app = createApp()
const S = `cexp-${Date.now()}`
const auth = (id, role) => ({
  Authorization: `Bearer ${jwt.sign({ sub: id, role }, env.jwtSecret, { audience: 'staff', expiresIn: '1h' })}`,
})
const ADMIN = auth(`${S}-admin`, 'ADMIN')
const SV = auth(`${S}-sv`, 'SURVEYOR')
let zone, building

const download = (who) =>
  request(app)
    .get('/api/v1/customers/export.xlsx')
    .set(who)
    .buffer(true)
    .parse((res, cb) => {
      const chunks = []
      res.on('data', (c) => chunks.push(c))
      res.on('end', () => cb(null, Buffer.concat(chunks)))
    })

beforeAll(async () => {
  zone = await prisma.zone.create({ data: { name: `${S}-zone`, city: 'Test' } })
  await prisma.user.create({ data: { id: `${S}-admin`, name: 'a', email: `${S}-a@t.local`, passwordHash: 'x', role: 'ADMIN' } })
  await prisma.user.create({ data: { id: `${S}-sv`, name: 's', email: `${S}-s@t.local`, passwordHash: 'x', role: 'SURVEYOR' } })
  building = await prisma.building.create({
    data: { buildingName: `${S} Silver Oak`, formattedAddress: "Pune", zoneId: zone.id, latitude: 18.5, longitude: 73.8, createdById: `${S}-admin` },
  })
  const wing = await prisma.buildingWing.create({ data: { buildingId: building.id, name: 'A', latitude: 18.5, longitude: 73.8 } })
  await prisma.customer.create({
    data: {
      buildingId: building.id, wingId: wing.id, username: `${S}-ramesh`, name: 'Ramesh Patil', mobile: '9867412726',
      address: 'Flat 101', ponNumber: '6', olt: 'DIAMOND ROCK', email: 'r@example.com', site: 'PUNE',
      operator: 'MORYA INTERNET', networkZone: 'MORYA INTERNET', planName: '100MBPS', planAmount: 499,
      planValidityDays: 30, autoRenewal: true,
      // 1 Sep 2026 10:00 IST
      planActivatedAt: new Date('2026-09-01T10:00:00+05:30'), planExpiresAt: null, status: 'Active', ageingDays: 0,
    },
  })
})

afterAll(async () => {
  await prisma.customer.deleteMany({ where: { buildingId: building.id } })
  await prisma.buildingWing.deleteMany({ where: { buildingId: building.id } })
  await prisma.building.delete({ where: { id: building.id } })
  await prisma.user.deleteMany({ where: { id: { startsWith: S } } })
  await prisma.zone.delete({ where: { id: zone.id } })
})

describe('GET /customers/export.xlsx', () => {
  it('is ADMIN only', async () => {
    expect((await download(SV)).status).toBe(403)
  })

  it('writes the upload template columns and one row per customer, as text the upload reads back', async () => {
    const res = await download(ADMIN)
    expect(res.status).toBe(200)
    expect(res.headers['content-type']).toMatch(/spreadsheetml/)
    expect(res.headers['content-disposition']).toMatch(/^attachment; filename="customers-\d{4}-\d{2}-\d{2}\.xlsx"$/)

    const wb = new ExcelJS.Workbook()
    await wb.xlsx.load(res.body)
    const sheet = wb.worksheets[0]
    expect(sheet.getRow(1).values.slice(1)).toEqual(CUSTOMER_SHEET_HEADERS)
    let mine
    sheet.eachRow((row, n) => {
      if (n > 1 && row.getCell(1).value === `${S}-ramesh`) mine = row.values.slice(1)
    })
    const cell = Object.fromEntries(CUSTOMER_SHEET_HEADERS.map((h, i) => [h, mine[i]]))
    expect(cell).toMatchObject({
      Username: `${S}-ramesh`, Name: 'Ramesh Patil', Address: 'Flat 101', building: `${S} Silver Oak`, Wing: 'A',
      'PON NUMBER': '6', OLT: 'DIAMOND ROCK', 'Mobile No.': '9867412726', Zone: 'MORYA INTERNET',
      'Plan Amount': 499, 'Plan Validity': 30, 'Auto Renewal': 'YES',
      'Plan Activation Date': '01-09-2026 10:00:00', Status: 'Active', 'Customer Ageing': 0,
    })
    // Blank stays blank (not "null").
    expect(cell['Plan Expiry Date']).toBeUndefined()
  })
})
