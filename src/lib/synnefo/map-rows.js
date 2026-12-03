import { parseSheetDate } from '../customers.js'

const text = (v) => {
  const t = String(v ?? '').trim()
  return t === '' ? null : t
}

/**
 * One Synnefo grid row (keyed by header text) → the fields the customer import
 * takes. Name and mobile are '' when blank (the import schema wants strings);
 * every other blank text is null. `mobile` stays raw — the service normalises.
 * The Password column is never read.
 * @param {Record<string, string>} gridRow
 * @param {number} index zero-based position in the grid
 */
export function toImportFields(gridRow, index) {
  const sr = String(gridRow['Sr.no'] ?? '').trim()
  const ageing = String(gridRow['Customer Ageing (Days)'] ?? '').trim()
  return {
    row: /^\d+$/.test(sr) && Number(sr) > 0 ? Number(sr) : index + 1,
    username: text(gridRow.Username),
    name: text(gridRow.Name) ?? '',
    mobile: text(gridRow['Mobile No']) ?? '',
    email: text(gridRow.Email),
    address: text(gridRow['Installation Address']),
    site: text(gridRow.Site),
    operator: text(gridRow['Operator Name']),
    networkZone: text(gridRow['Zone Name']),
    planName: text(gridRow['Plan Name']),
    planActivatedAt: parseSheetDate(gridRow['Activation Date']),
    planExpiresAt: parseSheetDate(gridRow['Expiry Date']),
    status: text(gridRow.Status),
    ageingDays: /^-?\d+$/.test(ageing) ? Number(ageing) : null,
    buildingName: text(gridRow['Building Name']),
  }
}
