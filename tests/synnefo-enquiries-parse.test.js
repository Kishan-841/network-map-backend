import { describe, it, expect } from 'vitest'
import { parseEnquiryGrid, istDateTime } from '../src/lib/synnefo/enquiries-parse.js'
import { SynnefoLayoutError } from '../src/lib/synnefo/errors.js'

// Synnefo "Enquiry Management" grid, shaped like the live page (recon 2 Dec 2026): 26 columns,
// TWO named "Comment" — the first holds the last update.
const HEADERS = [
  'Sr.no', 'Inquiry No.', 'Call', 'Lead Source', 'Campaign Name', 'Ivr Number', 'Customer Name', 'Username', 'Mobile No',
  'Pin Code', 'Address', 'Building', 'Connections Needed', 'Zone', 'Comment', 'Follow Up Date', 'Current status',
  'Sub Category', 'Sales Executive', 'Sales TL', 'Remarks', 'Customer Reference', 'Comment', 'Created On', 'Added By', 'Operations',
]
const row = (over = {}) => {
  const v = {
    'Sr.no': '1', 'Inquiry No.': '<a href="/x/y">ENQ-130912</a>', Call: '<a href="tel:1"><i></i></a>', 'Lead Source': 'Sales Team',
    'Campaign Name': 'GAZON', 'Ivr Number': '61930351', 'Customer Name': 'Asha Patil', Username: 'asha_p', 'Mobile No': '9000000001',
    'Pin Code': '431001', Address: 'Flat 4, Golden City', Building: 'Golden City', 'Connections Needed': '2', Zone: 'NANDED CITY',
    Comment: 'Feasibility: Yes comment: : 02-12-2026 11:38:56', 'Follow Up Date': '03-12-2026', 'Current status': 'Feasibility - Yes',
    'Sub Category': '--', 'Sales Executive': 'TUSHAR CHEPURE', 'Sales TL': 'DEEPAK SONAWANE', Remarks: 'call evening',
    'Customer Reference': 'REF9', Comment2: 'second comment', 'Created On': '02-12-2026 11:38:48', 'Added By': 'admin', Operations: '<a href="/close">Close</a>',
    ...over,
  }
  const cells = HEADERS.map((h, i) => (h === 'Comment' && i > 15 ? v.Comment2 : v[h]))
  return `<tr class="odd">${cells.map((c) => `<td>${c}</td>`).join('')}</tr>`
}
const page = (rows, { headers = HEADERS, summary = 'Displaying 1-25 of 94 results.' } = {}) =>
  `<div id="crminquiry-grid" class="grid-view"><div class="summary">${summary}</div><table><thead>` +
  `<tr>${headers.map((h) => `<th>${h}</th>`).join('')}</tr><tr class="filters">${headers.map(() => '<td><input></td>').join('')}</tr>` +
  `</thead><tbody>${rows.join('')}</tbody></table></div>`

describe('parseEnquiryGrid', () => {
  it('maps a row by column position; the FIRST "Comment" is the last update', () => {
    const { total, rows } = parseEnquiryGrid(page([row()]))
    expect(total).toBe(94)
    expect(rows).toEqual([
      {
        externalNo: 'ENQ-130912', stageText: 'Feasibility - Yes', subCategory: null, customerName: 'Asha Patil', mobile: '9000000001',
        pinCode: '431001', address: 'Flat 4, Golden City', building: 'Golden City', connectionsNeeded: '2', zoneName: 'NANDED CITY',
        leadSource: 'Sales Team', followUpAt: new Date('2026-12-02T18:30:00Z'), lastUpdateAt: new Date('2026-12-02T06:08:56Z'),
        createdOnAt: new Date('2026-12-02T06:08:48Z'), salesExecutive: 'TUSHAR CHEPURE', salesTl: 'DEEPAK SONAWANE',
        username: 'asha_p',
      },
    ])
  })
  it('never carries Campaign, IVR, Customer Reference, Added By or any link', () => {
    const [r] = parseEnquiryGrid(page([row()])).rows
    expect(JSON.stringify(r)).not.toMatch(/GAZON|61930351|REF9|admin|href|close/i)
  })
  // The customer's Synnefo username, set once their user is created (stage 11 on): how an activation finds its
  // enquiry (owner, 4 Dec 2026). Before that the cell reads "--".
  it('carries the Username once Synnefo has one; "--" → null', () => {
    expect(parseEnquiryGrid(page([row()])).rows[0].username).toBe('asha_p')
    expect(parseEnquiryGrid(page([row({ Username: '--' })])).rows[0].username).toBeNull()
  })
  it('blank and "--" become null; a comment without a date gives no lastUpdateAt', () => {
    const [r] = parseEnquiryGrid(page([row({ Building: '', 'Follow Up Date': '--', Comment: 'New lead', 'Sub Category': 'Not Interested' })])).rows
    expect(r).toMatchObject({ building: null, followUpAt: null, lastUpdateAt: null, subCategory: 'Not Interested' })
  })
  it('no grid → null; empty grid → no rows; a missing column → layout error', () => {
    expect(parseEnquiryGrid('<html>login</html>')).toBeNull()
    expect(parseEnquiryGrid(page(['<tr><td colspan="26" class="empty">No results found.</td></tr>'], { summary: '' })).rows).toEqual([])
    expect(() => parseEnquiryGrid(page([], { headers: HEADERS.filter((h) => h !== 'Current status') }))).toThrow(SynnefoLayoutError)
  })
  it('istDateTime reads Synnefo dates as India time', () => {
    expect(istDateTime('02-12-2026 11:38:56')).toEqual(new Date('2026-12-02T06:08:56Z'))
    expect(istDateTime('03-12-2026')).toEqual(new Date('2026-12-02T18:30:00Z'))
    expect(istDateTime('--')).toBeNull()
  })
})
