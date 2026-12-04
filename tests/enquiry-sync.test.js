import { describe, it, expect, beforeEach, afterAll } from 'vitest'
import { prisma } from '../src/lib/prisma.js'
import { createEnquirySync, ENQUIRY_SYNC_ID } from '../src/modules/enquiries/enquiry-sync.js'
import { ENQUIRY_OPEN_STAGES } from '../src/lib/synnefo/client.js'
import { SynnefoLoginError } from '../src/lib/synnefo/errors.js'

// The enquiry mirror (spec 2026-12-02-synnefo-enquiries-design). Since 4 Dec 2026 a complete pass CLOSES
// (closedAt) every open row it did not see instead of deleting it — an activation needs its enquiry —
// and deletes closed rows after 90 days.
const NOW = new Date('2026-12-02T08:00:00Z')
// The sync manages only these rows in this file: other files (and the real mirror) share the table.
const MINE = { externalNo: { startsWith: 'ENQ-T' } }
const row = (no, over = {}) => ({
  externalNo: no, stageText: 'New Inquiry', subCategory: null, customerName: `C ${no}`, mobile: '9000000000', pinCode: '431001',
  address: 'x', building: null, connectionsNeeded: null, zoneName: 'NANDED CITY', leadSource: 'Web', followUpAt: null,
  lastUpdateAt: new Date('2026-12-02T05:00:00Z'), createdOnAt: new Date('2026-12-01T05:00:00Z'), salesExecutive: null, salesTl: null, ...over,
})
/** A fake client: `pages[stage]` = list of pages (arrays of rows); `failOn` = stage that throws. */
function fakeClient(pages, { failOn } = {}) {
  const asked = []
  return {
    asked,
    enabled: true,
    async fetchEnquiryPage({ stage, page }) {
      asked.push([stage, page])
      if (stage === failOn) throw new SynnefoLoginError()
      const list = pages[stage] ?? []
      return { total: list.flat().length, rows: list[page - 1] ?? [] }
    },
  }
}
// Only this file's rows: other files (and the real mirror) share the table.
const all = () => prisma.synnefoEnquiry.findMany({ where: { externalNo: { startsWith: 'ENQ-T' } }, orderBy: { externalNo: 'asc' } })

beforeEach(async () => {
  await prisma.synnefoEnquiry.deleteMany({ where: { externalNo: { startsWith: 'ENQ-T' } } })
  await prisma.complaintSyncState.deleteMany({ where: { id: ENQUIRY_SYNC_ID } })
})
afterAll(async () => {
  await prisma.synnefoEnquiry.deleteMany({ where: { externalNo: { startsWith: 'ENQ-T' } } })
  await prisma.complaintSyncState.deleteMany({ where: { id: ENQUIRY_SYNC_ID } })
  await prisma.$disconnect()
})

describe('enquiry sync', () => {
  it('reads every page of every open stage and saves each enquiry with its stage code', async () => {
    const pages = { 0: [[row('ENQ-T1'), row('ENQ-T2')], [row('ENQ-T3')]], 14: [[row('ENQ-T4', { stageText: 'Feasibility - Sales Follow Up' })]] }
    // 25 a page in Synnefo; the fake has 2 → the sync must follow `total`, not a fixed page size.
    const client = fakeClient(pages)
    const r = await createEnquirySync({ scope: MINE, client, now: () => NOW, pageSize: 2 }).runOnce()
    expect(r).toMatchObject({ saved: 4, closed: 0 })
    expect((await all()).map((e) => [e.externalNo, e.stageCode])).toEqual([['ENQ-T1', 0], ['ENQ-T2', 0], ['ENQ-T3', 0], ['ENQ-T4', 14]])
    expect(new Set(client.asked.map(([s]) => s))).toEqual(new Set(ENQUIRY_OPEN_STAGES))
    const state = await prisma.complaintSyncState.findUnique({ where: { id: ENQUIRY_SYNC_ID } })
    expect(state).toMatchObject({ state: 'OK', lastOkAt: NOW })
  })
  it('an enquiry seen in two stages during one pass is ONE row (the later stage wins)', async () => {
    await createEnquirySync({ scope: MINE, client: fakeClient({ 0: [[row('ENQ-T1')]], 5: [[row('ENQ-T1', { stageText: 'CAF Details filled' })]] }), now: () => NOW }).runOnce()
    const rows = await all()
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ stageCode: 5, stageText: 'CAF Details filled' })
  })
  it('a complete pass CLOSES enquiries it no longer finds (activated / dead / deleted) and keeps them', async () => {
    await createEnquirySync({ scope: MINE, client: fakeClient({ 0: [[row('ENQ-T1'), row('ENQ-T2')]] }), now: () => NOW }).runOnce()
    const later = new Date(NOW.getTime() + 900_000)
    const r = await createEnquirySync({ scope: MINE, client: fakeClient({ 0: [[row('ENQ-T2')]] }), now: () => later }).runOnce()
    expect(r.closed).toBe(1)
    expect((await all()).map((e) => [e.externalNo, e.closedAt])).toEqual([['ENQ-T1', later], ['ENQ-T2', null]])
  })
  it('a closed enquiry keeps its first closing time on later passes', async () => {
    const t1 = new Date(NOW.getTime() + 900_000)
    const t2 = new Date(NOW.getTime() + 1_800_000)
    await createEnquirySync({ scope: MINE, client: fakeClient({ 0: [[row('ENQ-T1'), row('ENQ-T2')]] }), now: () => NOW }).runOnce()
    await createEnquirySync({ scope: MINE, client: fakeClient({ 0: [[row('ENQ-T2')]] }), now: () => t1 }).runOnce()
    const r = await createEnquirySync({ scope: MINE, client: fakeClient({ 0: [[row('ENQ-T2')]] }), now: () => t2 }).runOnce()
    expect(r.closed).toBe(0)
    expect((await all())[0]).toMatchObject({ externalNo: 'ENQ-T1', closedAt: t1 })
  })
  it('an enquiry that shows up open again is open again', async () => {
    await createEnquirySync({ scope: MINE, client: fakeClient({ 0: [[row('ENQ-T1')]] }), now: () => NOW }).runOnce()
    await createEnquirySync({ scope: MINE, client: fakeClient({}), now: () => new Date(NOW.getTime() + 900_000) }).runOnce()
    await createEnquirySync({ scope: MINE, client: fakeClient({ 0: [[row('ENQ-T1')]] }), now: () => new Date(NOW.getTime() + 1_800_000) }).runOnce()
    expect((await all())[0].closedAt).toBeNull()
  })
  it('closed enquiries are deleted 90 days after they closed', async () => {
    await createEnquirySync({ scope: MINE, client: fakeClient({ 0: [[row('ENQ-T1'), row('ENQ-T2')]] }), now: () => NOW }).runOnce()
    await prisma.synnefoEnquiry.update({ where: { externalNo: 'ENQ-T1' }, data: { closedAt: new Date(NOW.getTime() - 91 * 86_400_000) } })
    await prisma.synnefoEnquiry.update({ where: { externalNo: 'ENQ-T2' }, data: { closedAt: new Date(NOW.getTime() - 89 * 86_400_000) } })
    const r = await createEnquirySync({ scope: MINE, client: fakeClient({}), now: () => NOW }).runOnce()
    expect(r.purged).toBe(1)
    expect((await all()).map((e) => e.externalNo)).toEqual(['ENQ-T2'])
  })
  it('keeps the customer username (how an activation finds its enquiry)', async () => {
    await createEnquirySync({ scope: MINE, client: fakeClient({ 11: [[row('ENQ-T1', { username: 'asha_p' })]] }), now: () => NOW }).runOnce()
    expect((await all())[0].username).toBe('asha_p')
  })
  it('a pass that fails part-way removes nothing and keeps the last good time', async () => {
    await createEnquirySync({ scope: MINE, client: fakeClient({ 0: [[row('ENQ-T1'), row('ENQ-T2')]] }), now: () => NOW }).runOnce()
    const later = new Date(NOW.getTime() + 900_000)
    const r = await createEnquirySync({ scope: MINE, client: fakeClient({ 0: [[row('ENQ-T2')]] }, { failOn: 5 }), now: () => later }).runOnce()
    expect(r).toMatchObject({ ok: false, closed: 0 })
    expect((await all()).map((e) => e.externalNo)).toEqual(['ENQ-T1', 'ENQ-T2'])
    const state = await prisma.complaintSyncState.findUnique({ where: { id: ENQUIRY_SYNC_ID } })
    expect(state).toMatchObject({ state: 'DEGRADED', lastOkAt: NOW, lastRunAt: later })
    expect(state.lastError).toMatch(/^[A-Za-z .]+$/) // a fixed message, never HTML or row data
  })
  it('a row without a stage text or number is skipped, never saved half-empty', async () => {
    const r = await createEnquirySync({ scope: MINE, client: fakeClient({ 0: [[row('ENQ-T1', { stageText: null })]] }), now: () => NOW }).runOnce()
    expect(r.saved).toBe(0)
  })
})

describe('no needless writes (2 Dec 2026)', () => {
  it('an unchanged enquiry is not written again; a changed one is', async () => {
    const pages = { 0: [[row('ENQ-T1'), row('ENQ-T2')]] }
    await createEnquirySync({ scope: MINE, client: fakeClient(pages), now: () => NOW }).runOnce()
    const before = Object.fromEntries((await all()).map((e) => [e.externalNo, e.updatedAt.getTime()]))
    await new Promise((r) => setTimeout(r, 20))
    const later = new Date(NOW.getTime() + 900_000)
    const r = await createEnquirySync({
      scope: MINE,
      client: fakeClient({ 0: [[row('ENQ-T1'), row('ENQ-T2', { lastUpdateAt: new Date('2026-12-02T07:30:00Z') })]] }),
      now: () => later,
    }).runOnce()
    expect(r).toMatchObject({ ok: true, written: 1, closed: 0 })
    const after = Object.fromEntries((await all()).map((e) => [e.externalNo, e.updatedAt.getTime()]))
    expect(after['ENQ-T1']).toBe(before['ENQ-T1']) // untouched
    expect(after['ENQ-T2']).toBeGreaterThan(before['ENQ-T2']) // its update was written
  })
})
