import { describe, it, expect } from 'vitest'
import fs from 'node:fs'
import {
  COMPLAINT_REQUIRED_HEADERS,
  parseComplaintGrid,
  parseComplaintRemarks,
} from '../src/lib/synnefo/complaints-parse.js'
import { SynnefoLayoutError } from '../src/lib/synnefo/errors.js'

const fx = (name) => fs.readFileSync(new URL(`./fixtures/synnefo/${name}`, import.meta.url), 'utf8')

describe('synnefo parseComplaintGrid', () => {
  it('parses every column of a page, keyed by header', () => {
    const g = parseComplaintGrid(fx('complaints-grid.html'))
    expect(g).toMatchObject({ total: 120213, from: 1, to: 3 })
    expect(g.rows).toHaveLength(3)
    const [first] = g.rows
    expect(first['Complaint No']).toBe('COMP26102600000001')
    expect(first.Username).toBe('test_user1')
    expect(first.Name).toBe('Test & Sons One')
    expect(first['Zone Name']).toBe('TEST ZONE A')
    expect(first['Complaint Date']).toBe('2026-10-26 13:27:29')
    expect(first['Modified On']).toBe('2026-10-26 13:27:29')
    expect(first['Complaint Status']).toBe('Pending')
    expect(first['Complaint type']).toBe('Internet Not Working')
    expect(first['Modified By']).toBe('')
    expect(g.rows[2]['Complaint Status']).toBe('Waiting For Customer Response')
  })

  it("takes Synnefo's internal id from the row checkbox", () => {
    const g = parseComplaintGrid(fx('complaints-grid.html'))
    expect(g.rows.map((r) => r.internalId)).toEqual(['900001', '900002', '900003'])
  })

  it('takes the view link ONLY from the complaint-number cell, never from Operations', () => {
    const g = parseComplaintGrid(fx('complaints-grid.html'))
    expect(g.rows[0].viewHref).toBe('/VIEW-COMP26102600000001')
    for (const row of g.rows) {
      // Force Close, Update, Add Remark… are plain GET links on the page — none may leak into a row.
      expect(JSON.stringify(row)).not.toMatch(/OP-|FORCECLOSE|Force Close/)
      expect('Operations' in row).toBe(false)
    }
  })

  it('reads "No results found" as an empty page', () => {
    expect(parseComplaintGrid(fx('complaints-grid-empty.html'))).toMatchObject({ total: 0, rows: [] })
  })

  it('returns null when the page has no complaint grid', () => {
    expect(parseComplaintGrid(fx('grid-page1.html'))).toBeNull()
  })

  it('throws a layout error when the columns are not the ones we expect', () => {
    expect(() => parseComplaintGrid(fx('complaints-grid-other.html'))).toThrow(SynnefoLayoutError)
  })

  it('requires the columns the poller depends on', () => {
    expect(COMPLAINT_REQUIRED_HEADERS).toEqual(
      expect.arrayContaining(['Complaint No', 'Username', 'Complaint Date', 'Modified On', 'Complaint Status']),
    )
  })
})

describe('synnefo parseComplaintRemarks', () => {
  it("returns that complaint's remarks in order", () => {
    const r = parseComplaintRemarks(fx('complaint-view.html'), 'COMP26081100000009')
    expect(r.found).toBe(true)
    expect(r.remarks).toEqual([
      { kind: 'Complain Register', text: 'Network issue & pls call', by: 'AGENT ONE', at: '2026-08-11 14:11:26', category: 'Connect Discconect Issue' },
      { kind: 'Close', text: 'Fiber optic power issue solved', by: 'ENGINEER TWO', at: '2026-08-12 10:54:16', category: '---' },
    ])
  })

  it('does not mix up complaints on the same page', () => {
    const r = parseComplaintRemarks(fx('complaint-view.html'), 'COMP26102600000001')
    expect(r.remarks).toHaveLength(1)
    expect(r.remarks[0].kind).toBe('Complain Register')
  })

  it('says not found when the complaint is not on the page', () => {
    expect(parseComplaintRemarks(fx('complaint-view.html'), 'COMP00000000000000')).toEqual({ found: false, remarks: [] })
  })
})
