import bcrypt from 'bcryptjs'
import { hashPasswords } from '../../lib/hash-pool.js'
import { ApiError } from '../../lib/api-error.js'
import { prisma } from '../../lib/prisma.js'
import { toPublicUser } from '../auth/auth.service.js'
import { BUILDING_EDIT_ROLES, FIBER_ACCESS_ROLES } from '../../middleware/auth.js'
import { differentNameHolder, planEmployeeIds } from '../../lib/employee-id.js'

const BCRYPT_ROUNDS = 10
// Roles that work by zone: surveyors, team leaders, managers (10 Oct 2026) and, since
// 27 Nov 2026, area heads + technicians (spec 2026-11-27-technicians-01-roles).
const ZONE_ROLES = ['SURVEYOR', 'TEAM_LEADER', 'MANAGER', 'AREA_HEAD', 'TECHNICIAN']

// Accepts the enum values and the friendly sheet labels, case-insensitive.
const BULK_ROLE_ALIASES = {
  SALES_MANAGER: 'SALES_MANAGER',
  'SALES MANAGER': 'SALES_MANAGER',
  TEAM_LEADER: 'TEAM_LEADER',
  'TEAM LEADER': 'TEAM_LEADER',
  SALES_EXECUTIVE: 'SALES_EXECUTIVE',
  'SALES EXECUTIVE': 'SALES_EXECUTIVE',
  // Technicians' team (7 Dec 2026, spec 2026-12-07-technician-bulk-import-design).
  AREA_HEAD: 'AREA_HEAD',
  'AREA HEAD': 'AREA_HEAD',
  TECHNICIAN: 'TECHNICIAN',
}
// Who each role reports to in a bulk sheet (absent → reports to no one).
const BULK_REPORTS_TO = {
  TEAM_LEADER: { role: 'SALES_MANAGER', label: 'sales manager' },
  SALES_EXECUTIVE: { role: 'TEAM_LEADER', label: 'team leader' },
  TECHNICIAN: { role: 'AREA_HEAD', label: 'area head' },
}
const BULK_EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/

export function createUserService({ userRepository, zoneRepository, cityRepository }) {
  // Acquisition agents cover one city + a set of pincodes. Stored as rows so
  // an agent can hold several pincodes and the mapping stays queryable.
  async function pincodeAssignment({ cityId, pincodes, role, userId }) {
    if (role !== 'ACQUISITION_AGENT' || pincodes === undefined) return null
    if (pincodes.length > 0 && !cityId) {
      throw ApiError.badRequest('Select a city for the agent\'s pincodes')
    }
    if (cityId) {
      const city = await cityRepository.findById(cityId)
      if (!city) throw ApiError.badRequest('City does not exist')
    }
    const unique = [...new Set(pincodes)]
    return { cityId, pincodes: unique, userId }
  }

  // Leads run the acquisition team only — they must never create or touch
  // admins, managers or coverage surveyors.
  function assertMayManage(actor, targetRole) {
    if (actor?.role !== 'ACQUISITION_LEAD') return
    if (targetRole !== 'ACQUISITION_AGENT') {
      throw ApiError.forbidden('Acquisition leads can only manage acquisition agents')
    }
  }

  // A zone manager runs their own Surveyors and nobody else (spec 2026-10-10).
  async function managerZoneIds(actor) {
    return actor?.role === 'MANAGER' ? userRepository.assignedZoneIds(actor.id) : null
  }
  function assertOwnZones(zoneIds, mine) {
    if (zoneIds?.some((id) => !mine.includes(id))) throw ApiError.badRequest('You can only give zones you manage')
  }

  // Who a user reports to, sanitised. Sales: a non-sales role (and a
  // SALES_MANAGER, who reports to the admin) carries no manager/leader; a
  // TEAM_LEADER's manager must be a SALES_MANAGER; a SALES_EXECUTIVE's manager a
  // SALES_MANAGER and its leader a TEAM_LEADER. Coverage (spec 2026-10-10): a
  // SURVEYOR's manager must be a MANAGER. Every other role carries no links.
  // Always returns both keys so a role change clears stale links.
  const SALES_ROLES = ['SALES_MANAGER', 'TEAM_LEADER', 'SALES_EXECUTIVE']
  async function reportingLinks(role, managerId, teamLeaderId) {
    // A technician reports to exactly one area head (owner, 27 Nov 2026) — required.
    if (role === 'TECHNICIAN') {
      if (!managerId) throw ApiError.badRequest('A technician needs an area head')
      const head = await userRepository.findById(managerId)
      if (!head || head.role !== 'AREA_HEAD') throw ApiError.badRequest('Area head must be an area head')
      return { managerId, teamLeaderId: null }
    }
    if (role === 'SURVEYOR') {
      if (managerId) {
        const m = await userRepository.findById(managerId)
        if (!m || m.role !== 'MANAGER') throw ApiError.badRequest('Reports to must be a manager')
      }
      return { managerId: managerId ?? null, teamLeaderId: null }
    }
    if (!SALES_ROLES.includes(role) || role === 'SALES_MANAGER') {
      return { managerId: null, teamLeaderId: null }
    }
    const out = {
      managerId: managerId ?? null,
      teamLeaderId: role === 'SALES_EXECUTIVE' ? (teamLeaderId ?? null) : null,
    }
    if (out.managerId) {
      const m = await userRepository.findById(out.managerId)
      if (!m || m.role !== 'SALES_MANAGER') throw ApiError.badRequest('Manager must be a sales manager')
    }
    if (out.teamLeaderId) {
      const t = await userRepository.findById(out.teamLeaderId)
      if (!t || t.role !== 'TEAM_LEADER') throw ApiError.badRequest('Team leader must be a team leader')
    }
    return out
  }

  // The role a user's managerId must point at, per role (none → no manager).
  const MANAGER_ROLE_FOR = {
    SURVEYOR: 'MANAGER',
    TECHNICIAN: 'AREA_HEAD',
    TEAM_LEADER: 'SALES_MANAGER',
    SALES_EXECUTIVE: 'SALES_MANAGER',
  }
  // A stored link carried across a role change: kept only when it points at
  // the role the new role reports to, otherwise null (never a 400 — the
  // caller did not send it).
  async function inheritedLink(id, expectedRole) {
    if (!id || !expectedRole) return null
    const u = await userRepository.findById(id)
    return u?.role === expectedRole ? id : null
  }

  // zoneIds -> Prisma relation op, or undefined when not applicable
  // (assignments are stored only for the ZONE_ROLES: surveyors, team leaders
  // and managers).
  async function zoneAssignment(zoneIds, role, op) {
    if (zoneIds === undefined || !ZONE_ROLES.includes(role)) return undefined
    // Dedupe first: countByIds is a distinct-row count, so a repeated id
    // (UI double-click / merged sheet) would otherwise fail the length check.
    const uniqueIds = [...new Set(zoneIds)]
    const found = await zoneRepository.countByIds(uniqueIds)
    if (found !== uniqueIds.length) throw ApiError.badRequest('One or more zones do not exist')
    return { [op]: uniqueIds.map((id) => ({ id })) }
  }

  // A role change can leave a fiber tick on someone who should no longer have
  // it. Return the new value for canManageFiber, or undefined to leave the
  // stored value alone. (Throwing an ApiError here refuses the role change.)
  function fiberAccessAfterRoleChange(current, nextRole) {
    // Cleared, not kept: a tick that survived a spell in another team would
    // come back to life the day they return — an access nobody chose to give.
    if (current.canManageFiber && !FIBER_ACCESS_ROLES.includes(nextRole)) return false
    return undefined
  }

  // The same reasoning for the building-edit grant, which only a surveyor holds.
  function buildingAccessAfterRoleChange(current, nextRole) {
    if (current.canEditBuildings && !BUILDING_EDIT_ROLES.includes(nextRole)) return false
    return undefined
  }

  // One employee ID may sit on several logins only when they share a name (spec 2026-12-21).
  // `exceptId` is the login being edited — its own current value never counts against it.
  // Only an ADMIN is told who holds it — a lead or manager may not be allowed to see that user.
  async function assertEmployeeIdFree(employeeId, name, exceptId, actor) {
    if (!employeeId) return
    const holders = (await userRepository.findByEmployeeId(employeeId)).filter((u) => u.id !== exceptId)
    const holder = differentNameHolder(holders, name)
    if (!holder) return
    if (actor?.role !== 'ADMIN') throw new ApiError(409, 'EMPLOYEE_ID_TAKEN', 'This change would put one employee ID on two different people')
    throw new ApiError(409, 'EMPLOYEE_ID_TAKEN', `Employee ID already belongs to ${holder.name}`, { holder: holder.name, holderId: holder.id })
  }

  return {
    async createUser({ password, zoneIds, cityId, pincodes, managerId, teamLeaderId, ...data }, actor) {
      assertMayManage(actor, data.role)
      if (actor?.role === 'MANAGER') {
        if (data.role !== 'SURVEYOR') throw ApiError.forbidden('Managers can only add surveyors')
        assertOwnZones(zoneIds, await managerZoneIds(actor))
        managerId = actor.id
        teamLeaderId = undefined
      }
      const existing = await userRepository.findByEmail(data.email)
      if (existing) throw ApiError.conflict('A user with this email already exists')
      // Only an admin sets employee IDs; a lead's or manager's request simply leaves it unset.
      if (actor?.role !== 'ADMIN') delete data.employeeId
      await assertEmployeeIdFree(data.employeeId, data.name, undefined, actor)

      const passwordHash = await bcrypt.hash(password, BCRYPT_ROUNDS)
      const assignedZones = await zoneAssignment(zoneIds, data.role, 'connect')
      const pin = await pincodeAssignment({ cityId, pincodes, role: data.role })
      const hierarchy = await reportingLinks(data.role, managerId, teamLeaderId)
      const user = await userRepository.create({
        ...data,
        ...hierarchy,
        passwordHash,
        ...(assignedZones && { assignedZones }),
        ...(pin && {
          pincodes: {
            create: pin.pincodes.map((pincode) => ({ pincode, cityId: pin.cityId })),
          },
        }),
      })
      return toPublicUser(user)
    },

    /**
     * Bulk-create the field-sales hierarchy from a sheet. Each row is
     * {name, email, password, role, reportsToEmail}; a team leader's
     * reportsToEmail names their sales manager, an executive's names their team
     * leader (whose manager the executive inherits). References resolve against
     * rows in the same sheet AND existing users. All-or-nothing: if any row is
     * invalid, nothing is created and every error is returned; otherwise all are
     * created in dependency order (managers → leaders → executives) in one
     * transaction. Returns { created, errors }.
     */
    async bulkCreateUsers(rows) {
      const errors = []
      const push = (row, email, message) => errors.push({ row, email, message })

      // Normalise every row up front (trim, canonical role, lowercase keys).
      const norm = rows.map((r, i) => {
        const email = (r.email ?? '').trim()
        const reportsTo = (r.reportsToEmail ?? '').trim()
        return {
          rowNo: i + 1,
          name: (r.name ?? '').trim(),
          email,
          emailKey: email.toLowerCase(),
          password: r.password ?? '',
          roleRaw: (r.role ?? '').trim(),
          role: BULK_ROLE_ALIASES[(r.role ?? '').trim().toUpperCase()] ?? null,
          reportsTo,
          reportsToKey: reportsTo.toLowerCase(),
          // Trimmed, blank-free, deduped case-insensitively.
          zoneNames: [...new Map((r.zoneNames ?? []).map((z) => z.trim()).filter(Boolean).map((z) => [z.toLowerCase(), z])).values()],
          zoneIds: [],
        }
      })

      // Per-row field checks, and an in-sheet index by email.
      const sheetByEmail = new Map()
      for (const row of norm) {
        if (!row.name) push(row.rowNo, row.email, 'Name is required')
        if (!row.email) push(row.rowNo, row.email, 'Email is required')
        else if (!BULK_EMAIL_RE.test(row.email)) push(row.rowNo, row.email, 'Email is not valid')
        if (row.password.length < 8 || !/[a-zA-Z]/.test(row.password) || !/[0-9]/.test(row.password))
          push(row.rowNo, row.email, 'Password needs at least 8 characters, a letter and a number')
        if (!row.role)
          push(row.rowNo, row.email, `Role "${row.roleRaw}" must be Sales manager, Team leader, Sales executive, Area head or Technician`)
        if (row.emailKey) {
          if (sheetByEmail.has(row.emailKey)) push(row.rowNo, row.email, 'This email appears more than once in the file')
          else sheetByEmail.set(row.emailKey, row)
        }
      }

      // Reports-to given as a NAME (no "@"), as people write it in real sheets ("NIKHIL MAZIRE"):
      // match it, ignoring case and extra spaces, to exactly one person of the role this row
      // reports to — in the sheet or already in the system — and carry on with their email.
      const nameKey = (v) => String(v ?? '').trim().replace(/\s+/g, ' ').toLowerCase()
      const byName = norm.filter((r) => r.reportsTo && !r.reportsTo.includes('@') && BULK_REPORTS_TO[r.role])
      if (byName.length) {
        const wanted = [...new Set(byName.map((r) => BULK_REPORTS_TO[r.role].role))]
        const known = await prisma.user.findMany({ where: { role: { in: wanted }, isActive: true }, select: { name: true, email: true, role: true } })
        const people = [...norm.filter((r) => r.emailKey).map((r) => ({ name: r.name, email: r.emailKey, role: r.role })), ...known]
        for (const row of byName) {
          const { role: need, label } = BULK_REPORTS_TO[row.role]
          const hits = [...new Set(people.filter((u) => u.role === need && nameKey(u.name) === nameKey(row.reportsTo)).map((u) => u.email.toLowerCase()))]
          if (hits.length === 1) row.reportsToKey = hits[0]
          else if (hits.length > 1) {
            push(row.rowNo, row.email, `Reports-to "${row.reportsTo}" matches more than one ${label} — use their email`)
            row.reportsToAmbiguous = true
          }
        }
      }

      // Existing accounts (a bulk create never overwrites) and any external
      // referenced manager/leader — fetched once, case-insensitive.
      const wantEmails = new Set()
      for (const row of norm) {
        if (row.emailKey) wantEmails.add(row.emailKey)
        if (row.reportsToKey) wantEmails.add(row.reportsToKey)
      }
      const foundExisting = await userRepository.findByEmailsInsensitive([...wantEmails])
      const existingByEmail = new Map()
      for (const u of foundExisting) if (u) existingByEmail.set(u.email.toLowerCase(), u)

      for (const row of norm) {
        if (row.emailKey && existingByEmail.has(row.emailKey))
          push(row.rowNo, row.email, 'A user with this email already exists')
      }

      // Zones by name, for roles that hold zones; other roles ignore the column. An area head
      // needs at least one (with none they would see nothing).
      const zoneIdByName = new Map((await zoneRepository.list()).map((z) => [z.name.trim().toLowerCase(), z.id]))
      for (const row of norm) {
        if (!ZONE_ROLES.includes(row.role)) continue
        for (const name of row.zoneNames) {
          const id = zoneIdByName.get(name.toLowerCase())
          if (id) row.zoneIds.push(id)
          else push(row.rowNo, row.email, `Zone "${name}" not found`)
        }
        if (row.role === 'AREA_HEAD' && !row.zoneNames.length) push(row.rowNo, row.email, 'An area head needs at least one zone')
      }

      // Resolve who each row reports to (sheet first, then an existing user) and
      // check the referenced role. Managers and area heads report to no one.
      const roleFor = (key) => sheetByEmail.get(key)?.role ?? existingByEmail.get(key)?.role ?? null
      for (const row of norm) {
        const rule = BULK_REPORTS_TO[row.role]
        if (!rule) continue
        const { role: need, label } = rule
        if (row.reportsToAmbiguous) continue
        if (!row.reportsTo) {
          push(row.rowNo, row.email, `Reports to (${label} email) is required`)
        } else {
          const refRole = roleFor(row.reportsToKey)
          if (!refRole) push(row.rowNo, row.email, `Reports-to "${row.reportsTo}" is not in the file or the system`)
          else if (refRole !== need) push(row.rowNo, row.email, `Reports-to "${row.reportsTo}" must be ${/^[aeiou]/.test(label) ? 'an' : 'a'} ${label}`)
        }
      }

      if (errors.length) {
        errors.sort((a, b) => a.row - b.row)
        return { created: [], errors }
      }

      // Existing area heads a zone-less technician points at: their zones, read once.
      const headIds = norm
        .filter((r) => r.role === 'TECHNICIAN' && !r.zoneIds.length && !sheetByEmail.has(r.reportsToKey))
        .map((r) => existingByEmail.get(r.reportsToKey)?.id)
        .filter(Boolean)
      const existingHeadZones = new Map(
        (headIds.length
          ? await prisma.user.findMany({ where: { id: { in: headIds } }, select: { email: true, assignedZones: { select: { id: true } } } })
          : []
        ).map((u) => [u.email.toLowerCase(), u.assignedZones.map((z) => z.id)]),
      )

      // All valid — hash outside the transaction, on worker threads: 500
      // bcrypt hashes on the main thread froze the whole API for ~32 s.
      const hashes = await hashPasswords(norm.map((r) => r.password), BCRYPT_ROUNDS)
      const hashByEmail = new Map(norm.map((r, i) => [r.emailKey, hashes[i]]))
      // idByEmail: emailKey -> { id, managerId } for every referenceable user.
      const idByEmail = new Map()
      for (const [key, u] of existingByEmail) idByEmail.set(key, { id: u.id, managerId: u.managerId })

      // One batch insert per level, in dependency order, so every reference is
      // to a user that already exists (in the sheet's earlier level or before).
      const byRole = (role) => norm.filter((r) => r.role === role)
      const created = await prisma.$transaction(
        async (tx) => {
          const out = []
          const insert = async (rowsAtLevel, links) => {
            if (!rowsAtLevel.length) return
            const users = await tx.user.createManyAndReturn({
              data: rowsAtLevel.map((row) => ({
                name: row.name,
                // Saved lowercase: login matches the email exactly, and phones capitalise the first letter.
                email: row.emailKey,
                passwordHash: hashByEmail.get(row.emailKey),
                role: row.role,
                ...links(row),
              })),
            })
            for (const u of users) idByEmail.set(u.email.toLowerCase(), { id: u.id, managerId: u.managerId })
            out.push(...users)
          }
          await insert(byRole('SALES_MANAGER'), () => ({ managerId: null, teamLeaderId: null }))
          await insert(byRole('TEAM_LEADER'), (row) => ({ managerId: idByEmail.get(row.reportsToKey).id, teamLeaderId: null }))
          await insert(byRole('SALES_EXECUTIVE'), (row) => {
            const leader = idByEmail.get(row.reportsToKey)
            return { managerId: leader.managerId ?? null, teamLeaderId: leader.id }
          })
          await insert(byRole('AREA_HEAD'), () => ({ managerId: null, teamLeaderId: null }))
          await insert(byRole('TECHNICIAN'), (row) => ({ managerId: idByEmail.get(row.reportsToKey).id, teamLeaderId: null }))

          // Zones: the sheet's, or — for a technician with none — their area head's (sheet row or existing account).
          const zonesOf = (row) => {
            if (row.zoneIds.length || row.role !== 'TECHNICIAN') return row.zoneIds
            return sheetByEmail.get(row.reportsToKey)?.zoneIds ?? existingHeadZones.get(row.reportsToKey) ?? []
          }
          const idOf = new Map(out.map((u) => [u.email.toLowerCase(), u.id]))
          for (const row of norm) {
            const ids = [...new Set(zonesOf(row))]
            if (ids.length) await tx.user.update({ where: { id: idOf.get(row.emailKey) }, data: { assignedZones: { connect: ids.map((id) => ({ id })) } } })
          }
          return out
        },
        { timeout: 30000 },
      )

      return { created: created.map(toPublicUser), errors: [] }
    },

    async listUsers(actor) {
      const users = await userRepository.list()
      const scoped =
        actor?.role === 'ACQUISITION_LEAD'
          ? users.filter((u) => u.role === 'ACQUISITION_AGENT')
          : actor?.role === 'MANAGER'
            ? users.filter((u) => u.role === 'SURVEYOR' && u.managerId === actor.id)
            : actor?.role === 'AREA_HEAD'
              ? users.filter((u) => u.role === 'TECHNICIAN' && u.managerId === actor.id)
              : users
      return scoped.map(toPublicUser)
    },

    // Sheet-driven assignment: each row REPLACES that surveyor's zone set.
    // Rows with any unresolvable zone name are skipped whole — a typo must
    // never silently shrink an assignment.
    async bulkAssignZones(assignments) {
      const zones = await zoneRepository.list()
      const zoneIdByName = new Map(zones.map((zone) => [zone.name.trim().toLowerCase(), zone.id]))

      const updated = []
      const skipped = []
      for (const { email, zoneNames } of assignments) {
        const user = await userRepository.findByEmailInsensitive(email.trim())
        if (!user) {
          skipped.push({ email, reason: 'user not found' })
          continue
        }
        if (!ZONE_ROLES.includes(user.role)) {
          skipped.push({ email, reason: 'not a surveyor, team leader or manager' })
          continue
        }
        const missing = zoneNames.filter(
          (name) => !zoneIdByName.has(name.trim().toLowerCase()),
        )
        if (missing.length > 0) {
          skipped.push({ email, reason: `zone(s) not found: ${missing.join(', ')}` })
          continue
        }
        const ids = [...new Set(zoneNames.map((name) => zoneIdByName.get(name.trim().toLowerCase())))]
        await userRepository.update(user.id, {
          assignedZones: { set: ids.map((id) => ({ id })) },
        })
        updated.push({ email: user.email, zones: ids.length })
      }
      return { updated, skipped, total: assignments.length }
    },

    async listUsersPaged({ page, pageSize, search, role }, actor) {
      // A lead's or a zone manager's directory is their own team, nobody else
      // (a role query param cannot widen it).
      const teamScope =
        actor?.role === 'ACQUISITION_LEAD'
          ? { role: 'ACQUISITION_AGENT' }
          : actor?.role === 'MANAGER'
            ? { role: 'SURVEYOR', managerId: actor.id }
            : actor?.role === 'AREA_HEAD'
              ? { role: 'TECHNICIAN', managerId: actor.id }
              : role && { role }
      const where = {
        ...teamScope,
        ...(search && {
          OR: [
            { name: { contains: search, mode: 'insensitive' } },
            { email: { contains: search, mode: 'insensitive' } },
            { employeeId: { contains: search, mode: 'insensitive' } },
          ],
        }),
      }
      const [items, total] = await Promise.all([
        userRepository.paged({ where, skip: (page - 1) * pageSize, take: pageSize }),
        userRepository.count(where),
      ])
      return {
        items: items.map(toPublicUser),
        total,
        page,
        pageSize,
        totalPages: Math.ceil(total / pageSize),
      }
    },

    async updateUser(id, { password, email, zoneIds, cityId, pincodes, managerId, teamLeaderId, ...data }, actor) {
      // Explicit existence check → 404 instead of a Prisma P2025 leaking as 500.
      const current = await userRepository.findById(id)
      if (!current) throw ApiError.notFound('User not found')
      // A lead may edit agents only, and may not promote one out of the team.
      assertMayManage(actor, current.role)
      if (data.role) assertMayManage(actor, data.role)
      // A zone manager edits only Surveyors reporting to them (anyone else,
      // themselves included, is out of scope → 404) and never their role or
      // reports-to. Zones come only from the manager's own; zones the manager
      // cannot see stay as they are.
      if (actor?.role === 'MANAGER') {
        if (current.role !== 'SURVEYOR' || current.managerId !== actor.id) throw ApiError.notFound('User not found')
        if ((data.role && data.role !== current.role) || (managerId !== undefined && managerId !== current.managerId)) {
          throw ApiError.badRequest("Only an admin can change a user's role or manager")
        }
        delete data.role
        managerId = undefined
        teamLeaderId = undefined
        if (zoneIds !== undefined) {
          const mine = await managerZoneIds(actor)
          assertOwnZones(zoneIds, mine)
          const kept = (current.assignedZones ?? []).map((z) => z.id).filter((id) => !mine.includes(id))
          zoneIds = [...new Set([...zoneIds, ...kept])]
        }
      }
      // Changing to an email another account already uses → clean 409.
      if (email) {
        const existing = await userRepository.findByEmail(email)
        if (existing && existing.id !== id) {
          throw ApiError.conflict('A user with this email already exists')
        }
        data.email = email
      }
      // A technician must always have an area head, so an area head who still has
      // technicians keeps the role until the admin moves them (27 Nov 2026).
      if (current.role === 'AREA_HEAD' && data.role && data.role !== 'AREA_HEAD') {
        const team = await userRepository.countTechniciansOf(id)
        if (team > 0) throw ApiError.badRequest(`Move this area head's ${team} technician(s) to another area head first`)
      }
      if (data.role && data.role !== current.role) {
        const canManageFiber = fiberAccessAfterRoleChange(current, data.role)
        if (canManageFiber !== undefined) data.canManageFiber = canManageFiber
        const canEditBuildings = buildingAccessAfterRoleChange(current, data.role)
        if (canEditBuildings !== undefined) data.canEditBuildings = canEditBuildings
      }
      // Employee ID: ADMIN only. Checked when it, or the name it is shared under, changes —
      // a rename must not leave one ID on two different people.
      if (actor?.role !== 'ADMIN') delete data.employeeId
      if (data.employeeId !== undefined || (data.name !== undefined && data.name !== current.name)) {
        const nextId = data.employeeId !== undefined ? data.employeeId : current.employeeId
        await assertEmployeeIdFree(nextId, data.name ?? current.name, id, actor)
      }
      // Password is stored only as a hash, never plaintext.
      if (password) data.passwordHash = await bcrypt.hash(password, BCRYPT_ROUNDS)

      // Reporting links: recompute (and sanitise) when they are sent or the role
      // changes; otherwise leave them as-is. A move to a role without links
      // clears them. A link the caller sent is validated strictly; a link only
      // inherited across a role change is kept if it fits the new role and
      // quietly dropped if not (spec 2026-10-10: "changing a user's role clears
      // a managerId that no longer fits") — e.g. SALES_EXECUTIVE → SURVEYOR.
      const roleChanged = data.role && data.role !== current.role
      if (managerId !== undefined || teamLeaderId !== undefined || roleChanged) {
        const nextRole = data.role ?? current.role
        const h = await reportingLinks(
          nextRole,
          managerId !== undefined
            ? managerId
            : roleChanged
              ? await inheritedLink(current.managerId, MANAGER_ROLE_FOR[nextRole])
              : current.managerId,
          teamLeaderId !== undefined
            ? teamLeaderId
            : roleChanged
              ? await inheritedLink(current.teamLeaderId, nextRole === 'SALES_EXECUTIVE' ? 'TEAM_LEADER' : undefined)
              : current.teamLeaderId,
        )
        data.managerId = h.managerId
        data.teamLeaderId = h.teamLeaderId
      }

      // zoneIds replaces the full assignment set; omitting it leaves it unchanged
      // — except that leftover zones never become access nobody chose to give:
      // a role change, or a team leader moving to another manager, clears them
      // unless new ones are sent with it (spec 2026-10-06 review).
      if (zoneIds !== undefined) {
        const targetRole = data.role ?? current.role
        const assignedZones = await zoneAssignment(zoneIds, targetRole, 'set')
        if (assignedZones) data.assignedZones = assignedZones
      } else {
        const tlMoved =
          (data.role ?? current.role) === 'TEAM_LEADER' &&
          data.managerId !== undefined &&
          data.managerId !== current.managerId
        if (roleChanged || tlMoved) data.assignedZones = { set: [] }
      }

      // pincodes replaces the agent's full set; omitting it leaves it as-is.
      const targetRoleForPin = data.role ?? current.role
      const pin = await pincodeAssignment({
        cityId: cityId === undefined ? current.pincodes?.[0]?.cityId : cityId,
        pincodes,
        role: targetRoleForPin,
      })
      if (pin) {
        data.pincodes = {
          deleteMany: {},
          create: pin.pincodes.map((pincode) => ({ pincode, cityId: pin.cityId })),
        }
      }

      const user = await userRepository.update(id, data)
      // A demoted manager leaves no Surveyor reporting to a non-manager. Run
      // after the update so a refused update has no side effect.
      if (current.role === 'MANAGER' && roleChanged) await userRepository.clearSurveyorReports(id)
      return toPublicUser(user)
    },

    /**
     * Employee IDs from a sheet of { name, employeeId } (ADMIN). Every row gets one outcome
     * (lib/employee-id.js planEmployeeIds). apply: false is a preview and writes nothing;
     * apply: true writes the 'set' rows — each to every login with that name — in one
     * transaction and answers the same shape plus `applied` (logins updated).
     */
    async importEmployeeIds({ rows, apply }) {
      const plan = planEmployeeIds(rows, await userRepository.listForEmployeeIds())
      if (!apply) return plan
      const writes = new Map()
      for (const r of plan.rows) {
        if (r.outcome !== 'set') continue
        for (const u of r.users) if (u.previous !== r.employeeId) writes.set(u.id, r.employeeId)
      }
      const byId = new Map()
      for (const [userId, employeeId] of writes) {
        if (!byId.has(employeeId)) byId.set(employeeId, [])
        byId.get(employeeId).push(userId)
      }
      await prisma.$transaction(
        async (tx) => {
          for (const [employeeId, ids] of byId) await tx.user.updateMany({ where: { id: { in: ids } }, data: { employeeId } })
        },
        { timeout: 30000 },
      )
      return { ...plan, applied: writes.size }
    },

    // Per-user accesses, granted by an ADMIN one tick at a time. Each access
    // has its own list of roles that can hold it, and only the ticks named in
    // the request are touched — the others keep whatever they had.
    async setAccess(id, accesses) {
      const current = await userRepository.findById(id)
      if (!current) throw ApiError.notFound('User not found')
      const data = {}
      if (accesses.canManageFiber !== undefined) {
        if (!FIBER_ACCESS_ROLES.includes(current.role)) {
          throw ApiError.badRequest(
            'Fiber access can only be given to managers, surveyors and supervisors',
          )
        }
        data.canManageFiber = accesses.canManageFiber
      }
      if (accesses.canEditBuildings !== undefined) {
        if (!BUILDING_EDIT_ROLES.includes(current.role)) {
          throw ApiError.badRequest('Building editing can only be given to surveyors')
        }
        data.canEditBuildings = accesses.canEditBuildings
      }
      const user = await userRepository.update(id, data)
      return toPublicUser(user)
    },
  }
}
