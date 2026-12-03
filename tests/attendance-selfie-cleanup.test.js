import { describe, it, expect } from 'vitest'
import { createAttendanceService } from '../src/modules/attendance/attendance.service.js'
import { attendanceRepository } from '../src/modules/attendance/attendance.repository.js'

// Selfies are hard-deleted after 2 months; the record stays (spec 2026-11-27-technicians-02).
describe('deleteOldSelfies', () => {
  it('the fake repo has the same methods as the real one', () => {
    for (const m of ['withOldPhotos', 'clearPhotos']) expect(typeof attendanceRepository[m]).toBe('function')
  })
  it('deletes the files of rows older than 2 months, clears their links, keeps the rows', async () => {
    const asked = []
    const cleared = []
    const deleted = []
    const repo = {
      withOldPhotos: async (before) => {
        asked.push(before)
        return [
          { id: 'a', startPhotoUrl: 'https://ours/attendance/u1/a1.jpg', endPhotoUrl: 'https://ours/attendance/u1/a2.jpg' },
          { id: 'b', startPhotoUrl: 'https://elsewhere/b.jpg', endPhotoUrl: null },
          // An older row pointing at a NON-attendance file: the link is cleared, the file never deleted.
          { id: 'c', startPhotoUrl: 'https://ours/2026/09/cheque.jpg', endPhotoUrl: null },
        ]
      },
      clearPhotos: async (id) => cleared.push(id),
    }
    const storage = {
      keyFromUrl: (url) => (url.startsWith('https://ours/') ? url.slice('https://ours/'.length) : null),
      delete: async ({ key }) => deleted.push(key),
    }
    const service = createAttendanceService({ repo, storage, now: () => new Date('2026-11-27T10:00:00Z') })
    const out = await service.deleteOldSelfies()
    expect(asked[0].toISOString()).toBe('2026-09-27T10:00:00.000Z')
    expect(deleted).toEqual(['attendance/u1/a1.jpg', 'attendance/u1/a2.jpg'])
    expect(cleared).toEqual(['a', 'b', 'c'])
    expect(out).toEqual({ rows: 3, files: 2 })
  })
})
