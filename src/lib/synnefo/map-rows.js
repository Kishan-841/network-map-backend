import { foldBuildingName, parseSheetDate, pickBuildingByZone } from '../customers.js'

const text = (v) => {
  const t = String(v ?? '').trim()
  return t === '' ? null : t
}

/**
 * Exact zone check: same name once folded (case, spaces, punctuation). A
 * prefix is NOT the same zone. Empty never matches.
 * @param {string} a
 * @param {string} b
 * @returns {boolean}
 */
export function sameZone(a, b) {
  const x = foldBuildingName(a)
  return x !== '' && x === foldBuildingName(b)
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

/**
 * Attach a building to each mapped row.
 * - Known username: the stored building always wins; if Synnefo's building name
 *   narrows to exactly one other building, a moveFlag records it.
 * - New username: one match → it; several → by zone; else unresolved, grouped
 *   by building name with a row count.
 * @param {{ rows: object[], storedByUsername: Map<string, {buildingId: string, building: {buildingName: string}}>, lookup: Record<string, {matches: object[]}>, zoneName: string }} args
 */
export function resolveBuildings({ rows, storedByUsername, lookup, zoneName }) {
  const ready = []
  const moveFlags = []
  const groups = new Map()
  const narrow = (name) => {
    const matches = lookup[name]?.matches ?? []
    if (matches.length === 1) return { building: matches[0], count: 1 }
    if (matches.length > 1) return { building: pickBuildingByZone(matches, zoneName), count: matches.length }
    return { building: null, count: 0 }
  }
  for (const row of rows) {
    const stored = row.username ? storedByUsername.get(row.username) : undefined
    const { building, count } = narrow(row.buildingName)
    if (stored) {
      ready.push({ ...row, buildingId: stored.buildingId })
      if (building && building.id !== stored.buildingId) {
        moveFlags.push({
          row: row.row,
          name: row.name || row.username,
          note: `Synnefo says building ${row.buildingName}`,
        })
      }
      continue
    }
    if (building) {
      ready.push({ ...row, buildingId: building.id })
      continue
    }
    const key = row.buildingName ?? ''
    const g = groups.get(key) ?? {
      name: key,
      rows: 0,
      reason: count > 1 ? `Building name matches ${count} buildings` : 'Building not found',
    }
    g.rows += 1
    groups.set(key, g)
  }
  return { ready, unresolved: [...groups.values()], moveFlags }
}
