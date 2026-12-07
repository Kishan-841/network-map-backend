import { describe, it, expect } from 'vitest'
import { parseIncident } from '../src/lib/network-alerts/parse-incident.js'

// One incident from GET /api/incidents (read 4 Dec 2026), as the portal sends it.
const RAW = {
  id: 9608,
  olt_id: 140,
  olt_name: 'PCMC-Kalakhadak-Jadhav-GPON-25.198',
  bng_id: null,
  bng_name: null,
  pon: 'GPON0/8',
  kind: 'area_power',
  cause: 'power',
  state: 'open',
  onu_count: 17,
  customer_count: 13,
  customers: '7218534698, 8390816301, 9022124492',
  dist_min_m: 515,
  dist_max_m: 671,
  message: 'GPON0/8 on PCMC-Kalakhadak-Jadhav-GPON-25.198: 17/26 ONUs down (13 customers)',
  opened_at: '2026-12-04T07:24:54.858041+00:00',
  resolved_at: null,
}

describe('parseIncident', () => {
  it('maps snake case and dates', () => {
    const d = parseIncident(RAW)
    expect(d).toMatchObject({
      externalId: 9608,
      oltExternalId: 140,
      oltName: 'PCMC-Kalakhadak-Jadhav-GPON-25.198',
      pon: 'GPON0/8',
      kind: 'area_power',
      cause: 'power',
      state: 'open',
      onuCount: 17,
      customerCount: 13,
      distMinM: 515,
      distMaxM: 671,
      resolvedAt: null,
      customerUsernames: ['7218534698', '8390816301', '9022124492'],
    })
    expect(d.openedAt).toEqual(new Date('2026-12-04T07:24:54.858Z'))
  })

  it('splits, trims, dedupes, lowercases usernames', () => {
    expect(parseIncident({ ...RAW, customers: ' A1, b2 ,a1,, ' }).customerUsernames).toEqual(['a1', 'b2'])
  })

  it('null customers → []', () => {
    expect(parseIncident({ ...RAW, customers: null }).customerUsernames).toEqual([])
  })

  it('missing id, kind or opened_at → null', () => {
    expect(parseIncident({ ...RAW, id: undefined })).toBeNull()
    expect(parseIncident({ ...RAW, kind: '' })).toBeNull()
    expect(parseIncident({ ...RAW, opened_at: 'not a date' })).toBeNull()
    expect(parseIncident(null)).toBeNull()
  })

  it('unknown cause kept as text; missing numbers are 0; a resolved time is a Date', () => {
    const d = parseIncident({ ...RAW, cause: 'mystery', onu_count: null, customer_count: undefined, resolved_at: '2026-12-04T08:00:00Z' })
    expect(d.cause).toBe('mystery')
    expect(d.onuCount).toBe(0)
    expect(d.customerCount).toBe(0)
    expect(d.resolvedAt).toEqual(new Date('2026-12-04T08:00:00Z'))
    expect(parseIncident({ ...RAW, cause: null }).cause).toBe('unknown')
  })
})
