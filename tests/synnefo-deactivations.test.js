import { describe, it, expect } from 'vitest'
import { createSynnefoClient } from '../src/lib/synnefo/client.js'
import { SynnefoLayoutError } from '../src/lib/synnefo/errors.js'
import { parseDeactivationList } from '../src/lib/synnefo/deactivations-parse.js'

// Synnefo's "Deactivation categories" (1 Jan 2027). Markup shaped like the live pages; every name and number invented.
const HEAD = ['Sr.no', 'Username', 'Name', 'Address', 'Contact No.', 'Operator', 'Zone', 'Building Name', 'Plan Name', 'Plan Expiry Date', 'Status', 'Categories']
const row = (u) => ['1', u, `Name ${u}`, 'Flat 1', '919800000001', 'OP', 'KOTHRUD', 'Sai', 'P_6M', '09-12-2026 23:59:59', 'Deactive', '']
const list = (users, total, next) => `<div id="allsubscribersdata-grid" class="grid-view"><div class="summary">Displaying 1-${users.length} of ${total} results.</div>
<table><thead><tr>${HEAD.map((h) => `<th>${h}</th>`).join('')}</tr><tr class="filters">${HEAD.map(() => '<td></td>').join('')}</tr></thead>
<tbody>${users.map((u) => `<tr>${row(u).map((c) => `<td>${c}</td>`).join('')}</tr>`).join('')}</tbody></table>
<div class="pager"><ul><li class="next${next ? '' : ' hidden'}"><a href="${next ?? '/self'}">Next</a></li></ul></div></div>`
const dash = (month, cats) => `<a href="/users">User Management</a><script>var dashboard_url = "/dash?month_value=" + a; var dashboard_url = "/dash?month_value1=" + b;</script>
<strong>Deactivation categories</strong><input type="month" name="month1" value="${month}"><table><tbody>
${Object.entries(cats).map(([n, [c, h]]) => `<tr><td> ${n} </td><td><a href="${h}"> ${c} </a></td></tr>`).join('')}</tbody></table>`
const LOGIN = '<form id="loginform" action="/login"><input name="csrf_token" value="t"></form>'
const USERS = `<div id="userdetails-grid"><table><thead><tr>${['Username', 'Name', 'Mobile No', 'Zone Name', 'Building Name', 'Status'].map((h) => `<th>${h}</th>`).join('')}</tr></thead><tbody><tr><td class="empty">none</td></tr></tbody></table></div>`

function client(pages) {
  const calls = []
  const c = createSynnefoClient({
    baseUrl: 'https://syn.test', username: 'u', password: 'p', minGapMs: 0,
    fetchImpl: async (url, { method }) => {
      const path = url.replace('https://syn.test', '')
      calls.push(path)
      const own = pages[path]
      const html = typeof own === 'function' ? own() : (own ?? (path === '/' ? LOGIN : path === '/login' && method === 'POST' ? dash('2027-01', { A: [0, '/x'] }) : path === '/users' ? USERS : null))
      if (html == null) throw new Error(`unexpected ${path}`)
      return new Response(html, { status: 200, headers: { 'set-cookie': 's=1' } })
    },
  })
  return { c, calls }
}
const M = '/dash?month_value1=2026-12'

describe('Synnefo client: fetchDeactivatedMonth', () => {
  it('reads only the asked categories, every page, and names the category on each row', async () => {
    const { c, calls } = client({
      [M]: dash('2026-12', { 'Not Contacted': ['3', '/nc'], 'Do Not Call': ['9', '/dnc'], 'Wrong number': ['0', '/wn'] }),
      '/nc': list(['a', 'b'], 3, '/nc2'), '/nc2': list(['c'], 3),
    })
    const out = await c.fetchDeactivatedMonth({ month: '2026-12', categories: ['Not Contacted', 'Wrong number'] })
    expect(out.complete).toBe(true)
    expect(out.rows.map((r) => [r.Username, r.category])).toEqual([['a', 'Not Contacted'], ['b', 'Not Contacted'], ['c', 'Not Contacted']])
    expect(out.rows[0]).toMatchObject({ 'Mobile No': '919800000001', 'Zone Name': 'KOTHRUD', 'Expiry Date': '09-12-2026 23:59:59', 'Installation Address': 'Flat 1' })
    expect(calls).not.toContain('/dnc')
  })
  it('says when the list and the table disagree', async () => {
    const { c } = client({ [M]: dash('2026-12', { A: ['3', '/a'] }), '/a': list(['a', 'b'], 2) })
    expect((await c.fetchDeactivatedMonth({ month: '2026-12', categories: ['A'] })).complete).toBe(false)
  })
  it('another month or a missing category is a layout error, never an empty answer', async () => {
    const wrongMonth = client({ [M]: dash('2027-01', { A: ['0', '/a'] }) })
    await expect(wrongMonth.c.fetchDeactivatedMonth({ month: '2026-12', categories: ['A'] })).rejects.toBeInstanceOf(SynnefoLayoutError)
    const renamed = client({ [M]: dash('2026-12', { A: ['1', '/a'] }) })
    await expect(renamed.c.fetchDeactivatedMonth({ month: '2026-12', categories: ['B'] })).rejects.toBeInstanceOf(SynnefoLayoutError)
  })
  it('logs in again once when the session ends in the middle', async () => {
    let n = 0
    const { c } = client({ [M]: dash('2026-12', { A: ['1', '/a'] }), '/a': () => (n++ ? list(['a'], 1) : LOGIN) })
    expect((await c.fetchDeactivatedMonth({ month: '2026-12', categories: ['A'] })).rows).toHaveLength(1)
  })
  it('refuses a bad month or no categories before any request', async () => {
    const { c, calls } = client({})
    await expect(c.fetchDeactivatedMonth({ month: '2026-13', categories: ['A'] })).rejects.toBeInstanceOf(TypeError)
    await expect(c.fetchDeactivatedMonth({ month: '2026-12', categories: [] })).rejects.toBeInstanceOf(TypeError)
    expect(calls).toEqual([])
  })
  it('a page without the list is a layout error', () => {
    expect(() => parseDeactivationList('<p>hello</p>')).toThrow(SynnefoLayoutError)
  })
})
