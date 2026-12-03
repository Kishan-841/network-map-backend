import ExcelJS from 'exceljs'
import { istDay } from '../../lib/visit-plan.js'

/**
 * Every customer as a real .xlsx in the upload template's columns (owner, 3 Dec 2026), so the file is both a backup and
 * something "Bulk upload customers" reads straight back. Headers mirror the web's `CUSTOMER_TEMPLATE_HEADERS`
 * (frontend/src/lib/customers.js) — change both together.
 */
export const CUSTOMER_SHEET_HEADERS = [
  'Username',
  'Name',
  'Address',
  'building',
  'Wing',
  'PON NUMBER',
  'OLT',
  'Mobile No.',
  'E-Mail ID',
  'Site',
  'Operator',
  'Zone',
  'Plan Name',
  'Plan Amount',
  'Plan Validity',
  'Auto Renewal',
  'Plan Activation Date',
  'Plan Expiry Date',
  'Status',
  'Customer Ageing',
]

const pad = (n) => String(n).padStart(2, '0')
const IST_MS = 5.5 * 3600 * 1000

/** An instant → `dd-mm-yyyy HH:MM:SS` IST text, the form the upload parses (a typed date cell would shift by zone). */
export function sheetDate(value) {
  if (!value) return null
  const t = new Date(new Date(value).getTime() + IST_MS)
  return `${pad(t.getUTCDate())}-${pad(t.getUTCMonth() + 1)}-${t.getUTCFullYear()} ${pad(t.getUTCHours())}:${pad(t.getUTCMinutes())}:${pad(t.getUTCSeconds())}`
}

const yesNo = (v) => (v === true ? 'YES' : v === false ? 'NO' : null)

/** One customer (with `building.buildingName`, `wing.name`) → the row, in header order; blanks are null. */
export function customerSheetRow(c) {
  return [
    c.username,
    c.name,
    c.address,
    c.building?.buildingName ?? null,
    c.wing?.name ?? null,
    c.ponNumber,
    c.olt,
    c.mobile,
    c.email,
    c.site,
    c.operator,
    c.networkZone,
    c.planName,
    c.planAmount,
    c.planValidityDays,
    yesNo(c.autoRenewal),
    sheetDate(c.planActivatedAt),
    sheetDate(c.planExpiresAt),
    c.status,
    c.ageingDays,
  ].map((v) => (v === undefined || v === '' ? null : v))
}

export async function customersWorkbook(customers) {
  const wb = new ExcelJS.Workbook()
  wb.created = new Date()
  const sheet = wb.addWorksheet('Customers')
  sheet.columns = CUSTOMER_SHEET_HEADERS.map((header) => ({
    header,
    width: ['Name', 'Address', 'building'].includes(header) ? 32 : 16,
  }))
  sheet.getRow(1).font = { bold: true }
  sheet.views = [{ state: 'frozen', ySplit: 1 }]
  for (const c of customers) sheet.addRow(customerSheetRow(c))
  return wb.xlsx.writeBuffer()
}

/** `customers-2026-12-03.xlsx` (IST day). */
export const customerWorkbookFilename = (at = new Date()) => `customers-${istDay(at)}.xlsx`
