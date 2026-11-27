import { ApiError } from '../../lib/api-error.js'
import { ATTENDANCE_ROLES, dayState, isOffDay, istDay, istMinutes, needsStart } from '../../lib/attendance.js'
import { getStorageProvider } from '../../lib/storage/index.js'
import { attendanceRepository } from './attendance.repository.js'

/**
 * Start / End day and attendance calendars (spec 2026-11-27-technicians-02-attendance).
 * Who sees whom (owner, 27 Nov 2026): yourself; an area head their technicians; a team
 * leader their sales executives; a sales manager their TLs + executives (view only); the
 * admin everyone. Someone outside your scope answers 404, like every scoped read.
 */
const ROLES = [...ATTENDANCE_ROLES]
/** Storage folder for selfies: attendance/<userId>/YYYY/MM/<uuid>.jpg */
export const SELFIE_PREFIX = 'attendance'
const MARKERS = new Set(['ADMIN', 'AREA_HEAD', 'TEAM_LEADER'])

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

export function createAttendanceService({ repo = attendanceRepository, storage = getStorageProvider(), now = () => new Date() } = {}) {
  const sign = async (url) => (url && storage?.readUrl ? storage.readUrl(url) : url)
  // A selfie must be THIS person's attendance upload (POST /attendance/selfie files it
  // under attendance/<userId>/). Any other file in our storage — someone's cheque photo,
  // another person's selfie — is refused, so the 2-month sweep can only ever delete
  // attendance selfies (security review, 27 Nov 2026).
  const ownPhoto = (actor, url) => {
    const key = storage?.keyFromUrl?.(url)
    if (!key || !key.startsWith(`${SELFIE_PREFIX}/${actor.id}/`)) throw ApiError.badRequest('The selfie must be taken in the app')
    return storage.canonicalUrl ? storage.canonicalUrl(url) : url
  }

  async function offConfig(from, to) {
    const [setting, holidays] = await Promise.all([repo.settings(), repo.holidays(from, to)])
    return { weeklyOff: setting?.weeklyOff ?? [], holidays: new Map(holidays.map((h) => [dayKey(h.date), h.name])) }
  }

  function clock() {
    const t = now()
    return { today: istDay(t), nowMinutes: istMinutes(t) }
  }

  async function shape(day, record, cfg, clk) {
    const off = isOffDay(day, cfg)
    const s = dayState({ day, record, off, ...clk })
    return {
      date: day,
      ...s,
      holidayName: cfg.holidays.get(day) ?? null,
      startedAt: record?.startedAt ?? null,
      endedAt: record?.endedAt ?? null,
      startLat: record?.startLat ?? null,
      startLng: record?.startLng ?? null,
      endLat: record?.endLat ?? null,
      endLng: record?.endLng ?? null,
      startPhotoUrl: await sign(record?.startPhotoUrl),
      endPhotoUrl: await sign(record?.endPhotoUrl),
      overrideStatus: record?.overrideStatus ?? null,
      overrideReason: record?.overrideReason ?? null,
      overrideBy: record?.overrideBy ?? null,
      overrideAt: record?.overrideAt ?? null,
    }
  }

  /** The person `userId` if the actor may see them, else 404. */
  async function visibleUser(actor, userId) {
    const user = await repo.findUser(userId)
    if (user && user.id === actor.id && ATTENDANCE_ROLES.has(user.role)) return user
    if (!inTeam(actor, user)) throw ApiError.notFound('Person not found')
    return user
  }

  return {
    async today(actor) {
      const clk = clock()
      const cfg = await offConfig(clk.today, clk.today)
      const record = await repo.findDay(actor.id, clk.today)
      const day = await shape(clk.today, record, cfg, clk)
      return {
        ...day,
        attendanceRole: ATTENDANCE_ROLES.has(actor.role),
        record: record ? { startedAt: record.startedAt, endedAt: record.endedAt, overrideStatus: record.overrideStatus } : null,
        needsStart: needsStart({ role: actor.role, record, off: isOffDay(clk.today, cfg), nowMinutes: clk.nowMinutes }),
      }
    },

    /** Save a selfie under the person's own attendance folder. */
    async saveSelfie(actor, file) {
      if (!ATTENDANCE_ROLES.has(actor.role)) throw ApiError.forbidden('Your role does not record attendance')
      if (!file) throw ApiError.badRequest('No photo (field name: file)')
      const ext = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp' }[file.mimetype]
      const { url } = await storage.save({ buffer: file.buffer, extension: ext, contentType: file.mimetype, prefix: `${SELFIE_PREFIX}/${actor.id}` })
      return { url, previewUrl: await sign(url) }
    },

    async start(actor, { photoUrl, latitude, longitude }) {
      if (!ATTENDANCE_ROLES.has(actor.role)) throw ApiError.forbidden('Your role does not record attendance')
      const t = now()
      const day = istDay(t)
      const existing = await repo.findDay(actor.id, day)
      if (existing?.startedAt) throw ApiError.conflict('Your day has already started')
      return repo.start(actor.id, day, { startedAt: t, startLat: latitude, startLng: longitude, startPhotoUrl: ownPhoto(actor, photoUrl) })
    },

    async end(actor, { photoUrl, latitude, longitude }) {
      if (!ATTENDANCE_ROLES.has(actor.role)) throw ApiError.forbidden('Your role does not record attendance')
      const t = now()
      const existing = await repo.findDay(actor.id, istDay(t))
      if (!existing?.startedAt) throw ApiError.badRequest('Start your day first')
      if (existing.endedAt) throw ApiError.conflict('Your day has already ended')
      return repo.end(existing.id, { endedAt: t, endLat: latitude, endLng: longitude, endPhotoUrl: ownPhoto(actor, photoUrl) })
    },

    async calendar(actor, { userId, month }) {
      const user = await visibleUser(actor, userId ?? actor.id)
      const days = monthDays(month)
      const [cfg, rows] = await Promise.all([offConfig(days[0], days.at(-1)), repo.range([user.id], days[0], days.at(-1))])
      const byDay = new Map(rows.map((r) => [dayKey(r.date), r]))
      const clk = clock()
      return {
        user: { id: user.id, name: user.name, role: user.role },
        month,
        days: await Promise.all(days.map((d) => shape(d, byDay.get(d) ?? null, cfg, clk))),
      }
    },

    async team(actor, { date }) {
      const where = teamWhere(actor)
      if (!where) throw ApiError.forbidden('No team attendance for your role')
      const clk = clock()
      const day = date ?? clk.today
      const people = await repo.people(ROLES, where)
      const [cfg, rows] = await Promise.all([offConfig(day, day), repo.range(people.map((p) => p.id), day, day)])
      const byUser = new Map(rows.map((r) => [r.userId, r]))
      return {
        date: day,
        off: isOffDay(day, cfg),
        holidayName: cfg.holidays.get(day) ?? null,
        rows: await Promise.all(people.map(async (user) => ({ user, ...(await shape(day, byUser.get(user.id) ?? null, cfg, clk)) }))),
      }
    },

    async override(actor, { userId, date, status, reason }) {
      if (!MARKERS.has(actor.role)) throw ApiError.forbidden('Only an area head, team leader or admin can mark a day')
      const user = await repo.findUser(userId)
      if (!inTeam(actor, user)) throw ApiError.notFound('Person not found')
      return repo.mark(userId, date, {
        overrideStatus: status,
        overrideReason: status ? reason : null,
        overrideById: status ? actor.id : null,
        overrideAt: status ? now() : null,
      })
    },

    holidays: () => repo.holidays(),
    async addHoliday({ date, name }) {
      if (await repo.findHolidayByDate(date)) throw ApiError.conflict('That date is already a holiday')
      return repo.addHoliday(date, name)
    },
    async deleteHoliday(id) {
      if (!(await repo.findHoliday(id))) throw ApiError.notFound('Holiday not found')
      return repo.deleteHoliday(id)
    },
    async settings() {
      return { weeklyOff: (await repo.settings())?.weeklyOff ?? [] }
    },
    async saveSettings({ weeklyOff }) {
      return { weeklyOff: (await repo.saveSettings([...new Set(weeklyOff)].sort())).weeklyOff }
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
