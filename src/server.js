import { createEnquirySync } from './modules/enquiries/enquiry-sync.js'
import { createApp } from './app.js'
import { env } from './config/env.js'
import { prisma } from './lib/prisma.js'
import { createOltSync } from './lib/olt-sync.js'
import { getOpticalLookup } from './modules/customers/optical-lookup.js'
import { customerRepository } from './modules/customers/customer.repository.js'
import { getSynnefoClient } from './lib/synnefo/client.js'
import { syncQueue } from './modules/customer-sync/customer-sync.runtime.js'
import { customerSyncService } from './modules/customer-sync/customer-sync.service.js'
import { createNightlySchedule } from './modules/customer-sync/customer-sync.schedule.js'
import { getRenewalSync } from './modules/renewals/renewal-sync.runtime.js'
import { createRecentActivations } from './modules/customer-sync/run-recent-activations.js'
import { createActivationSync } from './modules/sales-dashboard/activation-sync.js'
import { setActivationSync } from './modules/sales-dashboard/activation-sync.runtime.js'
import { getPortalClient } from './lib/network-alerts/portal-client.js'
import { createNetworkAlertsSync } from './modules/network-alerts/network-alerts-sync.js'
import { customerSyncRepository } from './modules/customer-sync/customer-sync.repository.js'
import { createComplaintPoller } from './modules/complaints/complaint-poller.js'
import { complaintsRepository } from './modules/complaints/complaints.repository.js'
import { createSynnefoComplaintSource } from './lib/complaints/synnefo-source.js'
import { attendanceService } from './modules/attendance/attendance.service.js'
import { getHrmsSync } from './modules/attendance/hrms-sync.js'
import { popMaintenanceService } from './modules/pop-maintenance/pop-maintenance.service.js'
import { sweepOldTracking } from './modules/tracking/tracking.service.js'
import { createTrackingAlerts } from './modules/tracking/tracking-alerts.service.js'

const server = createApp().listen(env.port, () => {
  console.log(`API listening on port ${env.port} (${env.nodeEnv})`)
})

// Keep stored customer connection status fresh (<= 30 lookups/min, well under
// the OLT API's own limit). Only here, never in createApp(), so tests don't run it.
let oltSync = null
const optical = getOpticalLookup()
if (optical.enabled && process.env.NODE_ENV !== 'test' && env.olt.sync !== false) {
  oltSync = createOltSync({ lookup: optical, repo: customerRepository })
  oltSync.start()
  console.log('OLT status refresh: on (30/min)')
}

// Every Active customer from the billing admin (spec 2026-12-03): one run at a time; runs left RUNNING by a dead
// process are failed first. Nightly at 03:00 IST, after the 01:30 backup; CUSTOMER_SYNC=off disables the nightly run
// (set it in a local .env — a dev pull deletes every customer the test Synnefo login doesn't list).
// Never in createApp(), so tests don't start it.
let syncStarted = false
let nightlyPull = null
if (getSynnefoClient().enabled && process.env.NODE_ENV !== 'test') {
  syncStarted = true
  syncQueue
    .recoverOnBoot()
    .then(() => syncQueue.kick())
    .catch((err) => console.error('Synnefo queue recovery failed:', err?.message))
  if (process.env.CUSTOMER_SYNC !== 'off') {
    nightlyPull = createNightlySchedule({ startRun: () => customerSyncService.start(null) })
    nightlyPull.start()
  }
  console.log(`Synnefo customer pull: on${nightlyPull ? ' (nightly 03:00 IST)' : ' (Fetch now only — CUSTOMER_SYNC=off)'}`)
}

// Renewal calls (spec 2026-12-19-renewal-calls-design): customers in our Synnefo deactivation
// categories whose plan expired in the last 150 days, nightly at 04:30 IST (after the 03:00 customer pull, whose Active list tells who renewed); ADMIN "Sync now" any time.
// RENEWAL_SYNC=off or CUSTOMER_SYNC=off disables the nightly run.
let nightlyRenewals = null
if (getSynnefoClient().enabled && process.env.NODE_ENV !== 'test' && process.env.RENEWAL_SYNC !== 'off' && process.env.CUSTOMER_SYNC !== 'off') {
  nightlyRenewals = createNightlySchedule({
    startRun: async () => getRenewalSync().start(),
    at: { hour: 23, minute: 0 },
    label: 'Nightly renewal-leads sync',
  })
  nightlyRenewals.start()
  console.log('Renewal leads from Synnefo: on (nightly 04:30 IST)')
}

// Complaints from Synnefo: poll the change feed every minute (one ~2 s page),
// reconcile open ones every 10 min. Shares the Synnefo client's session and
// request spacing with the customer fetch. Never in createApp(), so tests don't run it.
let complaintPoller = null
if (getSynnefoClient().enabled && process.env.NODE_ENV !== 'test' && env.complaints.sync) {
  complaintPoller = createComplaintPoller({ source: createSynnefoComplaintSource(), repo: complaintsRepository })
  complaintPoller.start(env.complaints.intervalMs)
  console.log(`Complaint sync from Synnefo: on (every ${Math.round(env.complaints.intervalMs / 1000)} s)`)
}

// Open enquiries from Synnefo (2 Dec 2026, spec 2026-12-02-synnefo-enquiries-design): every 15 min,
// first pass after 60 s. ENQUIRY_SYNC=off disables it. Shares the Synnefo client's session and queue.
let enquirySync = null
if (getSynnefoClient().enabled && process.env.NODE_ENV !== 'test' && process.env.ENQUIRY_SYNC !== 'off') {
  enquirySync = createEnquirySync({ client: getSynnefoClient() })
  enquirySync.start()
  console.log('Enquiry sync from Synnefo: on (every 15 min)')
}

// Today's activations (4 Dec 2026): every 15 min, read the top of Synnefo's Active list (newest activation first)
// and write today's / yesterday's new customers, so "Activated today" is live. ACTIVATIONS_SYNC=off disables it.
let recentActivations = null
if (getSynnefoClient().enabled && process.env.NODE_ENV !== 'test' && process.env.ACTIVATIONS_SYNC !== 'off') {
  recentActivations = createRecentActivations({ client: getSynnefoClient(), repo: customerSyncRepository })
  recentActivations.start()
  console.log('Recent activations from Synnefo: on (every 15 min)')
}

// Sales activations (spec 2026-12-09-sales-activation-dashboard): Synnefo's Users Activation report, yesterday + today
// every 15 min and the month nightly. ACTIVATION_SALES_SYNC=off disables it.
let activationSync = null
if (getSynnefoClient().enabled && process.env.NODE_ENV !== 'test' && process.env.ACTIVATION_SALES_SYNC !== 'off') {
  activationSync = createActivationSync({ client: getSynnefoClient() })
  setActivationSync(activationSync)
  activationSync.start()
  console.log('Sales activations from Synnefo: on (every 15 min, nightly month)')
}

// Network alerts (spec 2026-12-04-olt-network-alerts-design): copy the OLT portal's incidents every 2 min and push
// fibre cuts to admins. Needs NETWORK_ALERTS_URL/USERNAME/PASSWORD; NETWORK_ALERTS_SYNC=off disables it.
let networkAlertsSync = null
if (getPortalClient().enabled && process.env.NODE_ENV !== 'test' && env.networkAlerts.sync) {
  networkAlertsSync = createNetworkAlertsSync({ client: getPortalClient() })
  networkAlertsSync.start()
  console.log('Network alerts from the OLT portal: on (every 2 min)')
}

// Attendance from the HRMS (spec 2026-12-29-hrms-attendance-design): this month of everyone with an employee ID, every
// 10 min. Needs HRMS_COMPANY/USER/PASSWORD; HRMS_SYNC=off disables it.
let hrmsSync = null
if (getHrmsSync().enabled && process.env.NODE_ENV !== 'test' && env.hrms.sync) {
  hrmsSync = getHrmsSync()
  hrmsSync.start()
  console.log('Attendance from the HRMS: on (every 10 min)')
}

// Attendance selfies are hard-deleted after 2 months (spec 2026-11-27-technicians-02):
// once a minute after boot, then daily. Never in tests.
let selfieTimer = null
if (process.env.NODE_ENV !== 'test') {
  // …and POP maintenance photos, also after 2 months (spec 2026-11-27-technicians-03).
  const sweep = () => {
    attendanceService
      .deleteOldSelfies()
      .then((r) => r.rows && console.log(`Attendance: removed ${r.files} old selfie file(s) from ${r.rows} day(s)`))
      .catch((err) => console.error('Attendance selfie clean-up failed:', err?.message))
    popMaintenanceService
      .deleteOldPhotos()
      .then((r) => r.photos && console.log(`POP maintenance: removed ${r.files} old photo file(s)`))
      .catch((err) => console.error('POP maintenance photo clean-up failed:', err?.message))
    // Technician location points after 90 days; each day's summary stays (spec 2026-11-30-technicians-07).
    sweepOldTracking()
      .then((r) => r.points && console.log(`Tracking: removed ${r.points} old location point(s)`))
      .catch((err) => console.error('Tracking clean-up failed:', err?.message))
  }
  // Silent technicians (no location for 30 min in an open day): push to them and their area head,
  // every 5 minutes. TRACKING_ALERTS=off disables it (owner, 30 Nov 2026).
  if (process.env.TRACKING_ALERTS !== 'off') {
    const alerts = createTrackingAlerts()
    const check = () =>
      alerts
        .run()
        .then((r) => r.alerted && console.log(`Tracking alerts: ${r.alerted} silent technician(s) notified`))
        .catch((err) => console.error('Tracking alerts failed:', err?.message))
    setInterval(check, 5 * 60_000).unref()
  }
  setTimeout(sweep, 60_000).unref()
  selfieTimer = setInterval(sweep, 24 * 3600_000)
  selfieTimer.unref()
}

// Graceful shutdown: stop accepting connections, then close the DB pool, so
// container restarts/deploys don't drop in-flight requests or leak connections.
async function shutdown(signal) {
  console.log(`${signal} received — shutting down`)
  oltSync?.stop()
  complaintPoller?.stop()
  enquirySync?.stop()
  recentActivations?.stop()
  activationSync?.stop()
  networkAlertsSync?.stop()
  hrmsSync?.stop()
  if (selfieTimer) clearInterval(selfieTimer)
  nightlyPull?.stop()
  nightlyRenewals?.stop()
  if (syncStarted) syncQueue.stop()
  server.close(async () => {
    await prisma.$disconnect()
    process.exit(0)
  })
  // Force-exit if graceful close hangs.
  setTimeout(() => process.exit(1), 10000).unref()
}

process.on('SIGTERM', () => shutdown('SIGTERM'))
process.on('SIGINT', () => shutdown('SIGINT'))
