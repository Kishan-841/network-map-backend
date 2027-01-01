import { describe, it, expect } from 'vitest'
import {
  RENEWAL_WINDOW_DAYS, isDeactive, windowStart, windowMonths, inWindow, daysSinceExpiry, toLeadFields, collectLapsed, renewedCap,
} from '../src/lib/renewals.js'

// 19 Dec 2026, 10:00 IST
const NOW = new Date('2026-12-19T10:00:00+05:30')

describe('renewal window (150 days, IST)', () => {
  it('is five months', () => expect(RENEWAL_WINDOW_DAYS).toBe(150))

  it('starts at IST midnight 150 days before today', () => {
    // 19 Dec − 150 days = 22 Jul 2026
    expect(windowStart(NOW).toISOString()).toBe(new Date('2026-07-22T00:00:00+05:30').toISOString())
  })

  it('also uses the IST day just after IST midnight (UTC still on the previous day)', () => {
    const early = new Date('2026-12-19T00:30:00+05:30') // 18 Dec 19:00 UTC
    expect(windowStart(early).toISOString()).toBe(new Date('2026-07-22T00:00:00+05:30').toISOString())
  })

  it('holds expiries from the window start up to now', () => {
    expect(inWindow(new Date('2026-07-22T00:00:00+05:30'), NOW)).toBe(true)
    expect(inWindow(new Date('2026-07-21T23:59:59+05:30'), NOW)).toBe(false)
    expect(inWindow(new Date('2026-12-19T09:59:00+05:30'), NOW)).toBe(true)
    expect(inWindow(new Date('2026-12-19T10:01:00+05:30'), NOW)).toBe(false) // not expired yet
    expect(inWindow(null, NOW)).toBe(false)
  })

  it('touches every month from its start to now, over a year end too', () => {
    expect(windowMonths(NOW)).toEqual(['2026-07', '2026-08', '2026-09', '2026-10', '2026-11', '2026-12'])
    expect(windowMonths(new Date('2027-01-01T00:10:00+05:30'))).toEqual(['2026-08', '2026-09', '2026-10', '2026-11', '2026-12', '2027-01'])
  })

  it('counts days since expiry by IST calendar day', () => {
    expect(daysSinceExpiry(new Date('2026-12-18T23:59:00+05:30'), NOW)).toBe(1)
    expect(daysSinceExpiry(new Date('2026-12-19T00:01:00+05:30'), NOW)).toBe(0)
    expect(daysSinceExpiry(new Date('2026-11-09T12:00:00+05:30'), NOW)).toBe(40)
  })
})

const grid = (over = {}) => ({
  'Sr.no': '1', Username: 'asha01', Name: 'Asha K', 'Mobile No': '+91 98220 12345', 'Installation Address': 'Flat 4, Lane 2',
  'Zone Name': 'Kothrud', 'Building Name': 'Sai Heights', 'Plan Name': 'X_100MBPS_6M', 'Expiry Date': '12-11-2026',
  Status: 'Deactive', Email: '', ...over,
})

describe('grid row → lead fields', () => {
  it('maps the Synnefo columns, mobile digits only, expiry as IST', () => {
    expect(toLeadFields(grid(), 0)).toEqual({
      username: 'asha01', name: 'Asha K', mobile: '9822012345', address: 'Flat 4, Lane 2', zoneName: 'Kothrud',
      buildingText: 'Sai Heights', planName: 'X_100MBPS_6M', planExpiresAt: new Date('2026-11-12T00:00:00+05:30'),
      synnefoStatus: 'Deactive', category: null,
    })
  })

  it('falls back to the username for a blank name and keeps blanks null', () => {
    const f = toLeadFields(grid({ Name: '', 'Installation Address': ' ', 'Zone Name': '', 'Building Name': '' }), 0)
    expect(f.name).toBe('asha01')
    expect(f.address).toBeNull()
    expect(f.zoneName).toBeNull()
    expect(f.buildingText).toBeNull()
  })
})

describe('collectLapsed', () => {
  it('keeps non-Active rows with a username and an expiry in the window, one per username', () => {
    const rows = [
      grid(),
      grid({ Username: 'active1', Status: 'Active' }),
      grid({ Username: '', Name: 'No user' }),
      grid({ Username: 'old1', 'Expiry Date': '01-01-2026' }),
      grid({ Username: 'future1', 'Expiry Date': '02-01-2027' }),
      grid({ Username: 'noexp', 'Expiry Date': '' }),
      grid({ Username: 'dis1', Status: 'Disabled' }),
      grid({ Name: 'Asha later row' }),
    ]
    const out = collectLapsed(rows, NOW)
    // Owner, 19 Dec 2026: Deactive only — Disabled rows never become leads (still `seen`, so stored leads update).
    expect([...out.inWindow.keys()].sort()).toEqual(['asha01'])
    expect(out.inWindow.get('asha01').name).toBe('Asha later row')
    // every non-Active username read, in the window or not
    expect([...out.seen.keys()].sort()).toEqual(['asha01', 'dis1', 'future1', 'noexp', 'old1'])
    expect(out.breakdown).toMatchObject({ read: 8, active: 1, noUsername: 1, duplicate: 1, inWindow: 1, disabled: 1 })
  })
})

describe('isDeactive', () => {
  it('matches Synnefo\'s Deactive text (and Deactivated), trimmed, any case; nothing else', () => {
    expect(['Deactive', ' deactive ', 'DEACTIVE', 'Deactivated'].every(isDeactive)).toBe(true)
    expect(['Disabled', 'Active', '', null, 'Inactive'].some(isDeactive)).toBe(false)
  })
})

describe('renewedCap', () => {
  it('is 200, or 5 % of stored leads if more', () => {
    expect(renewedCap(100)).toBe(200)
    expect(renewedCap(10_000)).toBe(500)
  })
})
