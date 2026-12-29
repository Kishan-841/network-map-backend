import { ApiError } from '../../lib/api-error.js'
import { ATTENDANCE_ROLES, istDay, istMinutes } from '../../lib/attendance.js'
import { hrmsDay } from '../../lib/hrms/day.js'
import { getStorageProvider } from '../../lib/storage/index.js'
import { attendanceRepository } from './attendance.repository.js'
import { getHrmsSync } from './hrms-sync.js'

/**
 * Attendance as the HRMS has it (spec docs/superpowers/specs/2026-12-29-hrms-attendance-design.md; owner: the HRMS is
 * the only record — punches, leave and offs happen there, nothing is marked here). People are matched by employee ID.
 * Who sees whom (owner, 27 Nov 2026): yourself; an area head their technicians; a team
 * leader their sales executives; a sales manager their TLs + executives; the
 * admin everyone. Someone outside your scope answers 404, like every scoped read.
 */
const ROLES = [...ATTENDANCE_ROLES]
/** Storage folder of the old Start / End day selfies: attendance/<userId>/YYYY/MM/<uuid>.jpg */
export const SELFIE_PREFIX = 'attendance'

/** Prisma `where` for the people an actor may see besides themselves; null = nobody. */
function teamWhere(actor) {
  switch (actor?.role) {
    case 'ADMIN':
      return {}
    case 'AREA_HEAD':
      return { role: 'TECHNICIAN', managerId: actor.id }
    case 'TEAM_LEADER':
      return { role: 'SALES_EXECUTIVE', teamLeaderId: actor.id }
    case 'SALES_MANAGER':
      return { role: { in: ['TEAM_LEADER', 'SALES_EXECUTIVE'] }, managerId: actor.id }
    default:
      return null
  }
}

function inTeam(actor, user) {
  if (!user || !ATTENDANCE_ROLES.has(user.role)) return false
  switch (actor?.role) {
    case 'ADMIN':
      return true
    case 'AREA_HEAD':
      return user.role === 'TECHNICIAN' && user.managerId === actor.id
    case 'TEAM_LEADER':
      return user.role === 'SALES_EXECUTIVE' && user.teamLeaderId === actor.id
    case 'SALES_MANAGER':
      return ['TEAM_LEADER', 'SALES_EXECUTIVE'].includes(user.role) && user.managerId === actor.id
    default:
      return false
  }
}

const monthDays = (month) => {
  const [y, m] = month.split('-').map(Number)
  const count = new Date(Date.UTC(y, m, 0)).getUTCDate()
  return Array.from({ length: count }, (_, i) => `${month}-${String(i + 1).padStart(2, '0')}`)
}
const dayKey = (date) => date.toISOString().slice(0, 10)

/**
 * Why someone's attendance can't be shown, or null when it can: NO_ID (no employee ID on the login), NOT_SYNCED (not
 * read yet), NOT_IN_HRMS (nobody has that ID there), LEFT (the HRMS says they left — usually a wrong ID).
 */
function linkProblem(user, person, today) {
  if (!user.employeeId) return 'NO_ID'
  if (!person) return 'NOT_SYNCED'
  if (!person.found) return 'NOT_IN_HRMS'
  return person.leftOn && dayKey(person.leftOn) < today ? 'LEFT' : null
}

export function createAttendanceService({ repo = attendanceRepository, storage = getStorageProvider(), sync = getHrmsSync(), now = () => new Date() } = {}) {
  function clock() {
    const t = now()
    return { today: istDay(t), nowMinutes: istMinutes(t) }
  }

  const shape = (day, row, clk) => {
    const { inAt, outAt, ...d } = hrmsDay({ day, row, ...clk })
    return { date: day, ...d, startedAt: inAt, endedAt: outAt }
  }

  /** The person `userId` if the actor may see them, else 404. */
  async function visibleUser(actor, userId) {
    const user = await repo.findUser(userId)
    if (user && user.id === actor.id && ATTENDANCE_ROLES.has(user.role)) return user
    if (!inTeam(actor, user)) throw ApiError.notFound('Person not found')
    return user
  }

  /** One person's days and link, by the employee ID on their login. */
  async function load(user, from, to) {
    const ids = user?.employeeId ? [user.employeeId] : []
    const [rows, [person]] = await Promise.all([repo.hrmsDays(ids, from, to), repo.hrmsPeople(ids)])
    return { byDay: new Map(rows.map((r) => [dayKey(r.date), r])), person }
  }

  return {
    /** The signed-in person's day. `record` and `needsStart` keep the shape app versions before 29 Dec 2026 read. */
    async today(actor) {
      const clk = clock()
      const attendanceRole = ATTENDANCE_ROLES.has(actor.role)
      const user = attendanceRole ? await repo.findUser(actor.id) : null
      const { byDay, person } = await load(user, clk.today, clk.today)
      const problem = user ? linkProblem(user, person, clk.today) : null
      const day = shape(clk.today, problem ? null : (byDay.get(clk.today) ?? null), clk)
      return {
        ...day,
        state: problem ?? day.state,
        problem,
        syncedAt: person?.syncedAt ?? null,
        attendanceRole,
        record: day.startedAt ? { startedAt: day.startedAt, endedAt: day.endedAt, overrideStatus: null } : null,
        needsStart: false,
      }
    },

    async calendar(actor, { userId, month }) {
      const user = await visibleUser(actor, userId ?? actor.id)
      const days = monthDays(month)
      const clk = clock()
      const { byDay, person } = await load(user, days[0], days.at(-1))
      return {
        user: { id: user.id, name: user.name, role: user.role, employeeId: user.employeeId },
        month,
        problem: linkProblem(user, person, clk.today),
        syncedAt: person?.syncedAt ?? null,
        /** False: this month was never copied (we copy this month and the one before). */
        copied: byDay.size > 0,
        days: days.map((d) => shape(d, byDay.get(d) ?? null, clk)),
      }
    },

    async team(actor, { date }) {
      const where = teamWhere(actor)
      if (!where) throw ApiError.forbidden('No team attendance for your role')
      const clk = clock()
      const day = date ?? clk.today
      const people = await repo.people(ROLES, where)
      const ids = [...new Set(people.map((p) => p.employeeId).filter(Boolean))]
      const [rows, hrmsPeople] = await Promise.all([repo.hrmsDays(ids, day, day), repo.hrmsPeople(ids)])
      const rowOf = new Map(rows.map((r) => [r.employeeId, r]))
      const personOf = new Map(hrmsPeople.map((p) => [p.employeeId, p]))
      const read = hrmsPeople.map((p) => p.syncedAt).filter(Boolean)
      return {
        date: day,
        /** The oldest copy among these people: everyone shown is at least this fresh. */
        syncedAt: read.length ? new Date(Math.min(...read)) : null,
        rows: people.map((user) => {
          const person = personOf.get(user.employeeId)
          const problem = linkProblem(user, person, day)
          const view = shape(day, problem ? null : (rowOf.get(user.employeeId) ?? null), clk)
          // The HRMS's name shows the admin an ID typed on the wrong login.
          const shown = actor.role === 'ADMIN' ? { ...user, hrmsName: person?.name ?? null } : user
          return { user: shown, ...view, state: problem ?? view.state, problem }
        }),
      }
    },

    /** For the admin: is the copy running, when did it last work, and what went wrong. */
    async syncStatus() {
      const s = await sync.state()
      return { enabled: sync.enabled, running: sync.isRunning(), lastRunAt: s?.lastRunAt ?? null, lastOkAt: s?.lastOkAt ?? null, lastError: s?.lastError ?? null }
    },

    /** Starts a copy and returns at once (about 1 second for 3 people). */
    async syncNow() {
      if (!sync.enabled) throw ApiError.serviceUnavailable('The HRMS login is not set on this server')
      sync.run().catch((err) => console.error('HRMS sync failed:', err?.message))
      return this.syncStatus()
    },

    /** Hard-delete selfie files older than 2 months; the times and places stay (spec). */
    async deleteOldSelfies() {
      const cutoff = now()
      cutoff.setUTCMonth(cutoff.getUTCMonth() - 2)
      const rows = await repo.withOldPhotos(cutoff)
      let files = 0
      for (const row of rows) {
        for (const url of [row.startPhotoUrl, row.endPhotoUrl]) {
          const key = url && storage?.keyFromUrl?.(url)
          // Only attendance selfies are ever deleted; any other link is just dropped.
          if (key && key.startsWith(`${SELFIE_PREFIX}/`)) {
            await storage.delete({ key }).catch(() => {})
            files += 1
          }
        }
        await repo.clearPhotos(row.id)
      }
      return { rows: rows.length, files }
    },
  }
}

export const attendanceService = createAttendanceService()
