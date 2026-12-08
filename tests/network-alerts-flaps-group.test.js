import { describe, it, expect } from 'vitest'
import { groupFlaps } from '../src/lib/network-alerts/group-flaps.js'

// The portal's flap events, one group per ONU / MAC (spec 2026-12-08-olt-flapping-design).
const at = (m) => new Date(Date.UTC(2026, 11, 8, 5, m)).toISOString()

describe('groupFlaps', () => {
  it('one ONU with three events is one group', () => {
    const rows = [
      { time: at(10), onu_id: 7, onu_index: '0/1/3:12', olt_name: 'OLT-A', customer: ' Ravi.K ', from_state: 'online', to_state: 'offline', reason: 'LOS', count: 2, severity: 'warning' },
      { time: at(30), onu_id: 7, onu_index: '0/1/3:12', olt_name: 'OLT-A', customer: 'Ravi.K', from_state: 'offline', to_state: 'online', reason: 'dying gasp', count: 3, severity: 'warning' },
      { time: at(20), onu_id: 7, onu_index: '0/1/3:12', olt_name: 'OLT-A', customer: 'Ravi.K', from_state: 'online', to_state: 'offline', reason: 'LOS', count: null, severity: 'warning' },
    ]
    const [g, ...rest] = groupFlaps('onu', rows)
    expect(rest).toHaveLength(0)
    expect(g.key).toBe('onu:7')
    expect(g.flaps).toBe(6)
    expect(g.firstAt).toBe(at(10))
    expect(g.lastAt).toBe(at(30))
    expect(g.events.map((e) => e.at)).toEqual([at(30), at(20), at(10)])
    expect(g.reason).toBe('dying gasp')
    expect([g.fromState, g.toState]).toEqual(['offline', 'online'])
    expect(g.username).toBe('ravi.k')
    expect(g.oltName).toBe('OLT-A')
  })

  it('an ONU with no id is keyed by OLT and index', () => {
    const rows = [
      { time: at(1), onu_index: '0/1/3:12', olt_name: 'OLT-A', count: 1 },
      { time: at(2), onu_index: '0/1/3:12', olt_name: 'OLT-A', count: 1 },
      { time: at(3), count: 4 },
    ]
    const groups = groupFlaps('onu', rows)
    expect(groups).toHaveLength(1)
    expect(groups[0].key).toBe('onu:OLT-A:0/1/3:12')
    expect(groups[0].flaps).toBe(2)
  })

  it('MACs group case-insensitively', () => {
    const groups = groupFlaps('mac', [
      { time: at(1), mac: 'AA:BB:CC:00:11:22', olt_name: 'OLT-A', count: 1 },
      { time: at(2), mac: 'aa:bb:cc:00:11:22', olt_name: 'OLT-A', count: 1 },
    ])
    expect(groups).toHaveLength(1)
    expect(groups[0].key).toBe('mac:aa:bb:cc:00:11:22')
    expect(groups[0].mac).toBe('aa:bb:cc:00:11:22')
    expect(groups[0].username).toBeNull()
  })

  it('worst severity wins and orders the list', () => {
    const many = (id, n, severity) => Array.from({ length: n }, (_, i) => ({ time: at(i), onu_id: id, count: 1, severity }))
    const groups = groupFlaps('onu', [
      ...many(1, 10, 'warning'),
      ...many(2, 1, 'CRITICAL'),
      ...many(3, 50, 'weird'),
      { time: at(5), onu_id: 1, count: 1, severity: 'major' },
    ])
    expect(groups.map((g) => g.onuId)).toEqual([2, 1, 3])
    expect(groups[1].severity).toBe('major')
  })

  it('keeps the newest 50 events per group', () => {
    const rows = Array.from({ length: 60 }, (_, i) => ({ time: new Date(Date.UTC(2026, 11, 8, 0, i)).toISOString(), onu_id: 9, count: 1 }))
    const [g] = groupFlaps('onu', rows)
    expect(g.events).toHaveLength(50)
    expect(g.flaps).toBe(60)
    expect(g.events[0].at).toBe(rows[59].time)
  })
})
