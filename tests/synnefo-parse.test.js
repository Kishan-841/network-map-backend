import { describe, it, expect } from 'vitest'
import fs from 'node:fs'
import { isLoginPage, parseLoginForm, findLinks, parseGrid, REQUIRED_HEADERS } from '../src/lib/synnefo/parse.js'
import { SynnefoLayoutError, SynnefoLoginError, SynnefoRequestError } from '../src/lib/synnefo/errors.js'

const fx = (name) => fs.readFileSync(new URL(`./fixtures/synnefo/${name}`, import.meta.url), 'utf8')

describe('synnefo errors', () => {
  it('set a name and a fixed message', () => {
    for (const E of [SynnefoLoginError, SynnefoLayoutError, SynnefoRequestError]) {
      const e = new E()
      expect(e).toBeInstanceOf(Error)
      expect(e.name).toBe(E.name)
      expect(e.message.length).toBeGreaterThan(0)
    }
  })
})

describe('synnefo login page', () => {
  it('recognises the login page only', () => {
    expect(isLoginPage(fx('login.html'))).toBe(true)
    expect(isLoginPage(fx('grid-page1.html'))).toBe(false)
  })
  it('reads the form action and csrf token', () => {
    expect(parseLoginForm(fx('login.html'))).toEqual({ action: '/LOGINPATH', csrfToken: 'TOKEN123' })
    expect(() => parseLoginForm(fx('grid-page1.html'))).toThrow(SynnefoLayoutError)
  })
})

describe('synnefo findLinks', () => {
  it('returns de-duplicated hrefs by link text', () => {
    expect(findLinks(fx('dashboard.html'), 'User Management')).toEqual(['/ENC1', '/ENC2'])
    expect(findLinks(fx('dashboard.html'), 'user management')).toEqual(['/ENC1', '/ENC2'])
    expect(findLinks(fx('dashboard.html'), 'Nope')).toEqual([])
  })
})

describe('synnefo parseGrid', () => {
  it('parses a full page', () => {
    const g = parseGrid(fx('grid-page1.html'))
    expect(g.total).toBe(60)
    expect(g.from).toBe(1)
    expect(g.to).toBe(25)
    expect(g.rows).toHaveLength(25)
    expect(g.headers).toContain('Mobile No')
    expect(g.headers).toContain('Username')
    expect(g.rows[0]['Mobile No']).toBe('9000000001')
    expect(g.rows[0].Username).toBe('1001')
    expect('Password' in g.rows[0]).toBe(false)
    expect(g.rows[0].Name).toBe('Test & Sons Person 1')
    expect(g.rows[0]['Installation Address']).toBe('Flat 1, Test Road')
  })
  it('parses the last page', () => {
    const g = parseGrid(fx('grid-last.html'))
    expect(g).toMatchObject({ total: 60, from: 51, to: 60 })
    expect(g.rows).toHaveLength(10)
  })
  it('treats no results as an empty grid', () => {
    const g = parseGrid(fx('grid-empty.html'))
    expect(g.total).toBe(0)
    expect(g.rows).toEqual([])
  })
  it('returns null when there is no grid', () => {
    expect(parseGrid(fx('dashboard.html'))).toBeNull()
  })
  it('throws when a required header is missing', () => {
    expect(() => parseGrid(fx('grid-no-mobile.html'))).toThrow(SynnefoLayoutError)
    expect(() => parseGrid(fx('grid-other-layout.html'))).toThrow('Synnefo page layout changed')
    expect(REQUIRED_HEADERS).toContain('Mobile No')
  })
  it('throws on a non-empty grid without a summary', () => {
    const html = fx('grid-page1.html').replace(/<div class="summary">[^<]*<\/div>/, '')
    expect(() => parseGrid(html)).toThrow(SynnefoLayoutError)
  })
  it('strips thousands separators in the summary', () => {
    const html = fx('grid-page1.html').replace('of 60 results', 'of 1,234 results')
    expect(parseGrid(html).total).toBe(1234)
  })
  it('throws when a row has a different cell count than the headers', () => {
    const html = fx('grid-page1.html').replace('<td>Test Road</td>', '').replace(/<tr class="green">(<td>[\s\S]*?<\/td>)<td>/, '<tr class="green">$1')
    expect(html).not.toBe(fx('grid-page1.html'))
    expect(() => parseGrid(html)).toThrow(SynnefoLayoutError)
  })
  it('drops a Password column whatever its case', () => {
    const html = fx('grid-page1.html').replace('>Password<', '> PASSWORD <')
    expect(html).toContain('> PASSWORD <')
    const g = parseGrid(html)
    expect(Object.keys(g.rows[0]).some((k) => k.toLowerCase().includes('password'))).toBe(false)
  })
  it('throws on a zero-row grid without the empty marker or a summary', () => {
    const html = fx('grid-empty.html').replace(/<tbody>[\s\S]*<\/tbody>/, '<tbody></tbody>')
    expect(html).toContain('<tbody></tbody>')
    expect(() => parseGrid(html)).toThrow(SynnefoLayoutError)
  })
  it('throws on a malformed summary count', () => {
    const html = fx('grid-page1.html').replace('of 60 results', 'of , results')
    expect(html).toContain('of , results')
    expect(() => parseGrid(html)).toThrow(SynnefoLayoutError)
  })
})
