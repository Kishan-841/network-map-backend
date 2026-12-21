// Employee IDs (spec docs/superpowers/specs/2026-12-21-employee-ids-design.md).
// One ID may sit on several logins only when they belong to the same person, and
// "same person" means the same name: trimmed, case-insensitive, inner spaces collapsed.

export const EMPLOYEE_ID_MAX = 40
export const EMPLOYEE_ID_OUTCOMES = ['set', 'unchanged', 'not_found', 'taken', 'conflict', 'invalid']

/** The name as compared: trimmed, lower-case, runs of whitespace → one space. */
export function normalizeName(name) {
  return String(name ?? '').trim().replace(/\s+/g, ' ').toLowerCase()
}

/** Trimmed text, or null when blank (numbers from a sheet become text). */
export function cleanEmployeeId(value) {
  if (value === null || value === undefined) return null
  const text = String(value).trim()
  return text === '' ? null : text
}

/**
 * The first login holding `employeeId` whose name differs from `name`, or null.
 * `holders` are the logins that hold the ID now (the one being edited left out).
 */
export function differentNameHolder(holders, name) {
  const key = normalizeName(name)
  return holders.find((u) => normalizeName(u.name) !== key) ?? null
}

/**
 * What a sheet of { name, employeeId } rows would do to `users` (every login, active or not,
 * with id, name, email, role, isActive, employeeId). Pure — nothing is written here.
 * Checks per row, in order: invalid → conflict → not_found → taken → unchanged → set.
 * Returns { rows, summary }; each row echoes `row` (1-based), name and employeeId.
 */
export function planEmployeeIds(sheetRows, users) {
  const rows = sheetRows.map((r, i) => {
    const name = String(r?.name ?? '').trim()
    const employeeId = cleanEmployeeId(r?.employeeId)
    return { row: i + 1, name, employeeId, key: normalizeName(name) }
  })

  const byName = new Map()
  const byId = new Map()
  for (const u of users) {
    const k = normalizeName(u.name)
    if (!byName.has(k)) byName.set(k, [])
    byName.get(k).push(u)
    if (u.employeeId) {
      if (!byId.has(u.employeeId)) byId.set(u.employeeId, [])
      byId.get(u.employeeId).push(u)
    }
  }

  const invalidReason = (r) => {
    if (!r.key) return 'Name is blank'
    if (!r.employeeId) return 'Employee ID is blank'
    if (r.employeeId.length > EMPLOYEE_ID_MAX) return `Employee ID is longer than ${EMPLOYEE_ID_MAX} characters`
    return null
  }
  for (const r of rows) r.reason = invalidReason(r)
  const valid = rows.filter((r) => !r.reason)

  // The IDs each name is given in the sheet, and the names each ID is given to.
  const idsOfName = new Map()
  const namesOfId = new Map()
  for (const r of valid) {
    if (!idsOfName.has(r.key)) idsOfName.set(r.key, new Set())
    idsOfName.get(r.key).add(r.employeeId)
    if (!namesOfId.has(r.employeeId)) namesOfId.set(r.employeeId, [])
    namesOfId.get(r.employeeId).push(r)
  }

  const out = rows.map((r) => {
    const base = { row: r.row, name: r.name, employeeId: r.employeeId }
    if (r.reason) return { ...base, outcome: 'invalid', reason: r.reason }
    if (idsOfName.get(r.key).size > 1) {
      return { ...base, outcome: 'conflict', reason: 'This name appears again in the sheet with a different employee ID' }
    }
    const matched = byName.get(r.key) ?? []
    if (!matched.length) return { ...base, outcome: 'not_found', reason: 'No login has this name' }
    const holders = byId.get(r.employeeId) ?? []
    const holder = differentNameHolder(holders, r.name)
    if (holder) return { ...base, outcome: 'taken', holder: holder.name, reason: `Employee ID already belongs to ${holder.name}` }
    // Another row giving this ID to someone else. When a login already holds the ID (with
    // this row's name), the database has settled it: that other row is the one taken.
    const rival = holders.length ? null : namesOfId.get(r.employeeId).find((o) => o.key !== r.key)
    if (rival) return { ...base, outcome: 'taken', holder: rival.name, reason: `Row ${rival.row} gives this employee ID to ${rival.name}` }
    const users = matched.map((u) => ({ id: u.id, email: u.email, role: u.role, isActive: u.isActive, previous: u.employeeId ?? null }))
    if (users.every((u) => u.previous === r.employeeId)) return { ...base, outcome: 'unchanged', users }
    return { ...base, outcome: 'set', users }
  })

  const summary = Object.fromEntries(EMPLOYEE_ID_OUTCOMES.map((o) => [o, 0]))
  for (const r of out) summary[r.outcome] += 1
  return { rows: out, summary }
}
