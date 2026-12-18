import { describe, it, expect } from 'vitest'
import { readOnlyAccess } from '../src/lib/read-only.js'

const P = '/api/v1'
const cases = (expected, list) =>
  list.forEach(([m, p]) => it(`${m} ${p} -> ${expected}`, () => expect(readOnlyAccess(m, p)).toBe(expected)))

describe('readOnlyAccess', () => {
  cases('admin', [['GET', `${P}/buildings`], ['GET', `${P}/buildings/abc`], ['HEAD', `${P}/pops`], ['GET', `${P}/fiber-tiles/session`]])
  cases('deny', [['POST', `${P}/buildings`], ['PATCH', `${P}/fibre-cuts/x`], ['DELETE', `${P}/pops/x`], ['PUT', `${P}/zones/1`]])
  cases('deny', [['GET', `${P}/buildings/export`], ['GET', `${P}/buildings/export/x`], ['GET', `${P}/power-jobs/report`], ['GET', `${P}/network-alerts/flaps`]])
  cases('deny', [['GET', `${P}/users`], ['GET', `${P}/customers`], ['GET', `${P}/attendance/team`], ['GET', `${P}/tracking`], ['GET', `${P}/system-logs`]])
  cases('deny', [['GET', `${P}/buildingsX`], ['GET', `${P}/pops-secret`], ['GET', `${P}/`], ['GET', '/buildings']])
  cases('self', [['GET', `${P}/auth/me`], ['POST', `${P}/auth/renew`], ['POST', `${P}/auth/logout`]])
  cases('deny', [['GET', `${P}/buildings/EXPORT`], ['GET', `${P}/power-jobs/Report`], ['GET', `${P}/network-alerts/FLAPS`], ['GET', `${P}/buildings/Export/`]])
  cases('admin', [['GET', `${P}/BUILDINGS`]])
  cases('self', [['GET', '/API/V1/auth/ME']])
  cases('deny', [['PATCH', `${P}/auth/me`], ['DELETE', `${P}/auth/me`], ['GET', `${P}/auth/renew`], ['DELETE', `${P}/auth/logout`]])
  cases('self', [['HEAD', `${P}/auth/me`]])
  it('tolerates a trailing slash', () => expect(readOnlyAccess('GET', `${P}/buildings/`)).toBe('admin'))
  it('is case-insensitive on the method', () => expect(readOnlyAccess('get', `${P}/buildings`)).toBe('admin'))
})
