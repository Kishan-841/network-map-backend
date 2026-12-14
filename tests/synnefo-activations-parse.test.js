import { describe, it, expect } from 'vitest'
import {
  ACTIVATION_DETAIL_HEADERS, findTabLink, findTotalLink, parseActivationDetails, parseRangeForm,
} from '../src/lib/synnefo/activations-parse.js'
import { SynnefoLayoutError } from '../src/lib/synnefo/errors.js'

// Shapes as seen live on Synnefo's Renewal/Activation Report, 9 Dec 2026 (spec §3).
const th = (h) => `<th id="c">${h}</th>`
const td = (v) => `<td>${v}</td>`
const detailRow = (o = {}) => {
  const r = {
    'Sr.no': '1', 'Operator Name': 'AHILYANAGAR', Username: 'mh.valencyunit2', Zone: 'AHILYANAGAR', Name: 'Pradip Kumar',
    'Contact No.': '919834040480', 'Plan Name': '100MBPS_UL_3M_SO', 'Pin Sellingprice': '2100.00', 'Plan Price': '1779.66',
    SGST: '160.17', CGST: '160.17', 'Sales Person': '', 'Plan Activation Date': '09-12-2026 10:25:03',
    'Plan Expiry Date': '09-03-2027 23:59:59', 'Activated By': 'NAMRATA LAD', 'User Added By': 'Bharat Kute',
    'Product Name': 'NO ROUTER GIVEN', 'Serial Number': '81478', 'Security Deposit': '0', ...o,
  }
  return `<tr class="odd">${ACTIVATION_DETAIL_HEADERS.map((h) => td(r[h])).join('')}</tr>`
}
const detailPage = (rows, { headers = ACTIVATION_DETAIL_HEADERS, next } = {}) => `<html><body>
  <div class="summary">Displaying 1-${rows.length} of ${rows.length} results.</div>
  <table class="items"><thead><tr>${headers.map(th).join('')}</tr></thead>
  <tbody>${rows.join('')}<tr>${headers.map((h) => td(h === 'Pin Sellingprice' ? 'Total = 4200.00' : '')).join('')}</tr></tbody></table>
  <ul class="yiiPager">${next ? `<li class="next"><a href="${next}">Next &gt;</a></li>` : '<li class="next hidden"><a href="#">Next</a></li>'}</ul>
</body></html>`

describe('parseActivationDetails', () => {
  it('reads every column of a detail row', () => {
    const { rows, next } = parseActivationDetails(detailPage([detailRow(), detailRow({ Username: 'second', 'Sales Person': ' MADHAV  MORE ' })]))
    expect(rows).toHaveLength(2)
    expect(rows[0]).toMatchObject({
      username: 'mh.valencyunit2', operatorName: 'AHILYANAGAR', zone: 'AHILYANAGAR', customerName: 'Pradip Kumar',
      mobile: '919834040480', planName: '100MBPS_UL_3M_SO', sellingPrice: '2100.00', planPrice: '1779.66', sgst: '160.17',
      cgst: '160.17', salesPerson: null, activatedBy: 'NAMRATA LAD', addedBy: 'Bharat Kute', productName: 'NO ROUTER GIVEN',
      serialNumber: '81478', securityDeposit: '0',
    })
    expect(rows[0].activatedAt.toISOString()).toBe('2026-12-09T04:55:03.000Z')
    expect(rows[0].expiresAt.toISOString()).toBe('2027-03-09T18:29:59.000Z')
    expect(rows[1].salesPerson).toBe('MADHAV MORE')
    expect(next).toBeNull()
  })
  it('gives the next page link, decoded', () => {
    const { next } = parseActivationDetails(detailPage([detailRow()], { next: '/abc?x=1&amp;page=2' }))
    expect(next).toBe('/abc?x=1&page=2')
  })
  it('skips rows with no username or no activation date (the Total row)', () => {
    const { rows } = parseActivationDetails(detailPage([detailRow({ Username: '' }), detailRow({ 'Plan Activation Date': '--' })]))
    expect(rows).toEqual([])
  })
  it('throws a layout error when a needed header is missing', () => {
    const headers = ACTIVATION_DETAIL_HEADERS.filter((h) => h !== 'Sales Person')
    expect(() => parseActivationDetails(detailPage([], { headers }))).toThrow(SynnefoLayoutError)
  })
  it('throws a layout error when there is no table at all', () => {
    expect(() => parseActivationDetails('<html>nothing</html>')).toThrow(SynnefoLayoutError)
  })
})

const summaryPage = (total) => `<html><body>
  <a class="btnloadingimageloading" href="/tokRenewal">Users Renewal</a>
  <a class="btnloadingimageloading" href="/tokAct&amp;x=1">Users Activation</a>
  <a class="btnloadingimageloading" href="/tokBoth">Users Renewal/Activation</a>
  <form id="yw0" action="/tokForm" method="get"><input name="from_date"/><input name="to_date"/></form>
  <table><thead><tr><th>Sr.no</th><th>User Type</th><th>Operator Name</th><th>Activation Count</th><th>Lead Activation Count</th></tr></thead>
  <tbody><tr><td>1</td><td>operator</td><td>AHILYANAGAR</td><td><a href="/op1">2</a></td><td><a href="/lead1">2</a></td></tr>
  <tr><td></td><td></td><td></td><td>Total = ${total ? `<a href="/tot&amp;a=1">${total}</a>` : '0'}</td><td>Total = <a href="/leadtot">3</a></td></tr></tbody></table>
</body></html>`

describe('report navigation', () => {
  it('finds a tab link by its exact text', () => {
    expect(findTabLink(summaryPage(4), 'Users Activation')).toBe('/tokAct&x=1')
    expect(findTabLink(summaryPage(4), 'Users Nothing')).toBeNull()
  })
  it('reads the date-range form action', () => {
    expect(parseRangeForm(summaryPage(4))).toEqual({ action: '/tokForm' })
    expect(parseRangeForm('<html></html>')).toBeNull()
  })
  it('finds the Activation Count total link and its number', () => {
    expect(findTotalLink(summaryPage(4))).toEqual({ href: '/tot&a=1', total: 4 })
  })
  it('finds the total in the table footer, where Synnefo really puts it (checked live 9 Dec)', () => {
    const html = `<table><thead><tr><th>Sr.no</th><th>User Type</th><th>Operator Name</th><th>Activation Count</th><th>Lead Activation Count</th></tr></thead>
      <tbody><tr><td>1</td><td>operator</td><td>AHILYANAGAR</td><td><a href="/op1">2</a></td><td>2</td></tr></tbody>
      <tfoot><tr><td></td><td></td><td></td><td>Total = <a href="/foot&amp;t=1">4</a></td><td>Total = <a href="/lead">3</a></td></tr></tfoot></table>`
    expect(findTotalLink(html)).toEqual({ href: '/foot&t=1', total: 4 })
  })
  it('no Total row at all is not "zero" (it may be on another summary page) → null (review I3)', () => {
    const html = summaryPage(5).replace(/<tr><td><\/td><td><\/td><td><\/td><td>Total = [\s\S]*?<\/tr>/, '')
    expect(html).not.toMatch(/Total =/)
    expect(findTotalLink(html)).toBeNull()
  })
  it('a zero total has no link', () => {
    expect(findTotalLink(summaryPage(0))).toEqual({ href: null, total: 0 })
  })
})
