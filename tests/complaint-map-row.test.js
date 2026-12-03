import { describe, it, expect } from 'vitest'
import { COMPLAINT_STATUSES, complaintStatus, parseIstDateTime, toComplaintFields } from '../src/lib/complaints/map-row.js'

const row = (over = {}) => ({
  'Complaint No': 'COMP26102600000001',
  Username: 'test_user1',
  'User Code': '',
  Name: 'Test & Sons One',
  'Flat No': '12',
  'Mobile No': '919000000001',
  Address: 'Flat 12, Test Road',
  'Building Name': 'TEST TOWER',
  'Zone Name': 'TEST ZONE A',
  'Operator Name': 'TEST OPERATOR',
  'Complaint Date': '2026-10-26 13:27:29',
  'Complaint Desc': 'Internet not working since morning',
  'Complaint Source': 'Client Portal',
  'Complaint type': 'Internet Not Working',
  'Assigned To': 'Not Assigned',
  'Added By': 'test_user1',
  'Added Date': '2026-10-26 13:27:29',
  'Modified By': '',
  'Modified On': '2026-10-26 13:30:00',
  'Complaint Status': 'Pending',
  'Login Status': 'IN',
  'Pending/Closing Time': '0:0:1',
  internalId: '900001',
  viewHref: '/VIEW-COMP26102600000001',
  ...over,
})

describe('parseIstDateTime', () => {
  it("reads Synnefo's IST wall-clock as a UTC instant", () => {
    expect(parseIstDateTime('2026-10-26 13:27:29')?.toISOString()).toBe('2026-10-26T07:57:29.000Z')
    expect(parseIstDateTime('2026-10-26 00:10:00')?.toISOString()).toBe('2026-10-25T18:40:00.000Z')
  })
  it('returns null for anything else', () => {
    for (const v of ['', null, undefined, '26-10-2026 13:27:29', '2026-13-01 00:00:00', '2026-10-26', 'NULL']) {
      expect(parseIstDateTime(v)).toBeNull()
    }
  })
})

describe('complaintStatus', () => {
  it("maps Synnefo's words, case-insensitively", () => {
    expect(complaintStatus('Pending')).toBe('PENDING')
    expect(complaintStatus('Resolved')).toBe('RESOLVED')
    expect(complaintStatus('closed')).toBe('CLOSED')
    expect(complaintStatus('Waiting For Customer Response')).toBe('WAITING_CUSTOMER')
    expect(complaintStatus('Something new')).toBe('UNKNOWN')
    expect(COMPLAINT_STATUSES).toEqual(['PENDING', 'WAITING_CUSTOMER', 'RESOLVED', 'CLOSED', 'UNKNOWN'])
  })
})

describe('toComplaintFields', () => {
  it('turns a grid row into complaint fields', () => {
    expect(toComplaintFields(row())).toEqual({
      ok: true,
      fields: {
        externalNo: 'COMP26102600000001',
        externalId: '900001',
        username: 'test_user1',
        customerName: 'Test & Sons One',
        mobile: '9000000001',
        flatNo: '12',
        address: 'Flat 12, Test Road',
        buildingText: 'TEST TOWER',
        networkZone: 'TEST ZONE A',
        operatorName: 'TEST OPERATOR',
        description: 'Internet not working since morning',
        type: 'Internet Not Working',
        channel: 'Client Portal',
        assignedTo: null,
        addedBy: 'test_user1',
        raisedAt: new Date('2026-10-26T07:57:29.000Z'),
        modifiedBy: null,
        modifiedAt: new Date('2026-10-26T08:00:00.000Z'),
        status: 'PENDING',
        statusText: 'Pending',
        openFor: '0:0:1',
      },
    })
  })

  it('keeps a real assignee and falls back to the raised time when Modified On is blank', () => {
    const { fields } = toComplaintFields(row({ 'Assigned To': 'FIELD ENGINEER 1', 'Modified On': '' }))
    expect(fields.assignedTo).toBe('FIELD ENGINEER 1')
    expect(fields.modifiedAt).toEqual(fields.raisedAt)
  })

  it('refuses rows the poller cannot trust, with a fixed reason', () => {
    expect(toComplaintFields(row({ 'Complaint No': '' }))).toEqual({ ok: false, reason: 'no complaint number' })
    expect(toComplaintFields(row({ 'Complaint No': 'X1' }))).toEqual({ ok: false, reason: 'no complaint number' })
    expect(toComplaintFields(row({ Username: ' ' }))).toEqual({ ok: false, reason: 'no username' })
    expect(toComplaintFields(row({ 'Complaint Date': 'yesterday' }))).toEqual({ ok: false, reason: 'bad complaint date' })
  })

  it('never carries the view link or other page-only fields', () => {
    const { fields } = toComplaintFields(row())
    expect('viewHref' in fields).toBe(false)
    expect(JSON.stringify(fields)).not.toContain('/VIEW-')
  })
})
