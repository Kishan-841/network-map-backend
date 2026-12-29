import 'dotenv/config'

function required(name) {
  const value = process.env[name]
  if (!value) throw new Error(`Missing required env var: ${name}`)
  return value
}

export const env = {
  port: Number(process.env.PORT ?? 4000),
  databaseUrl: required('DATABASE_URL'),
  jwtSecret: required('JWT_SECRET'),
  jwtExpiresIn: process.env.JWT_EXPIRES_IN ?? '7d',
  // Encrypts partner bank account numbers at rest (lib/bank-cipher.js).
  // Required everywhere: a deploy without it must fail at boot, not at the
  // first partner who saves their bank details.
  bankDetailsKey: required('BANK_DETAILS_KEY'),
  nodeEnv: process.env.NODE_ENV ?? 'development',
  appUrl: process.env.APP_URL ?? 'http://localhost:4000',
  uploadsDir: process.env.UPLOADS_DIR ?? 'uploads',
  storageDriver: process.env.STORAGE_DRIVER ?? 'local',
  // Partner network. `console` prints the mail instead of sending it, so the
  // OTP flow is fully testable without a provider account.
  mailDriver: process.env.MAIL_DRIVER ?? 'console',
  mailFrom: process.env.MAIL_FROM ?? 'no-reply@ispcoverage.local',
  // Partner sign-in codes. `console` prints the SMS; `msg91` sends it for
  // real (and spends credit). Flipping this one variable is the whole switch.
  smsDriver: process.env.SMS_DRIVER ?? 'console',
  msg91: {
    authKey: process.env.MSG91_AUTH_KEY,
    // The MSG91 template id of the DLT-approved sign-in message.
    otpTemplateId: process.env.MSG91_OTP_TEMPLATE_ID,
    // The variable name used in that template for the code (case-sensitive).
    otpVar: process.env.MSG91_OTP_VAR || 'otp',
  },
  // Partner app notifications. `console` prints them; `expo` sends them
  // through Expo's push service (which uses Firebase for Android).
  pushDriver: process.env.PUSH_DRIVER ?? 'console',
  // Only needed if "enhanced push security" is turned on in the Expo project.
  expoAccessToken: process.env.EXPO_ACCESS_TOKEN || undefined,
  otp: {
    ttlMinutes: Number(process.env.OTP_TTL_MINUTES ?? 5),
    maxAttempts: Number(process.env.OTP_MAX_ATTEMPTS ?? 5),
    resendCooldownSeconds: Number(process.env.OTP_RESEND_COOLDOWN ?? 60),
  },
  partnerInviteTtlDays: Number(process.env.PARTNER_INVITE_TTL_DAYS ?? 7),
  partnerJwtExpiresIn: process.env.PARTNER_JWT_EXPIRES_IN ?? '30d',
  /**
   * TESTING ONLY: return the OTP in the API response so it can be shown on
   * screen. Off unless explicitly enabled, and refused outright in production
   * (see the guard below) — with this on, anyone who types a partner's mobile
   * number is handed the code to sign in as them.
   */
  showOtpInResponse: process.env.SHOW_OTP_IN_RESPONSE === 'true',
  /**
   * TESTING ONLY. Lets a partner approve themselves without uploading
   * documents, so testing does not mean putting a real identity document into
   * a bucket that is still public. Guarded at startup below.
   */
  allowApprovalBypass: process.env.ALLOW_APPROVAL_BYPASS === 'true',
  /**
   * Where the BROWSER app lives — not APP_URL, which is this API. Partner
   * invite links are opened by a person, so they must point at the site.
   * Falls back to the first CORS origin, which is already the front end.
   */
  // `||` not `??`: CORS_ORIGIN is '*' in development, which strips to an
  // empty string — and an empty string is not nullish, so `??` would have
  // handed out links with no host at all.
  webUrl:
    process.env.WEB_URL ||
    (process.env.CORS_ORIGIN ?? '').split(',')[0].trim().replace(/\*/g, '') ||
    'http://localhost:3000',
  r2: {
    // Endpoint: explicit R2_ENDPOINT, or derived from the account id.
    endpoint:
      process.env.R2_ENDPOINT ||
      (process.env.R2_ACCOUNT_ID
        ? `https://${process.env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com`
        : undefined),
    accessKeyId: process.env.R2_ACCESS_KEY_ID,
    secretAccessKey: process.env.R2_SECRET_ACCESS_KEY,
    bucket: process.env.R2_BUCKET,
    // Public base URL the files are served from (r2.dev or a custom domain).
    publicUrl: (process.env.R2_PUBLIC_URL ?? '').replace(/\/+$/, ''),
  },
  // Company OLT monitoring API (customer connection status). Both unset =
  // feature off; deliberately NOT required, the server boots without them.
  olt: {
    apiUrl: (process.env.OLT_API_URL ?? '').replace(/\/+$/, ''),
    apiKey: process.env.OLT_API_KEY,
    // Background refresh of stored connection status; OLT_SYNC=off disables it.
    sync: String(process.env.OLT_SYNC ?? '').trim().toLowerCase() !== 'off',
  },
  // OLT portal incidents (network alerts, spec 2026-12-04): a viewer LOGIN, separate from the OLT_API_* key.
  // Any of the three unset = feature off; deliberately NOT required. NETWORK_ALERTS_SYNC=off stops the copy.
  networkAlerts: {
    url: (process.env.NETWORK_ALERTS_URL ?? '').replace(/\/+$/, ''),
    username: process.env.NETWORK_ALERTS_USERNAME,
    password: process.env.NETWORK_ALERTS_PASSWORD,
    sync: String(process.env.NETWORK_ALERTS_SYNC ?? '').trim().toLowerCase() !== 'off',
  },
  // The HRMS (attendance, spec 2026-12-29): a view-only LOGIN. Company, user or password unset = feature off;
  // deliberately NOT required. HRMS_SYNC=off stops the background copy ("Sync now" still works).
  hrms: {
    url: (process.env.HRMS_URL || 'http://103.239.87.4').replace(/\/+$/, ''),
    company: process.env.HRMS_COMPANY,
    username: process.env.HRMS_USER,
    password: process.env.HRMS_PASSWORD,
    sync: String(process.env.HRMS_SYNC ?? '').trim().toLowerCase() !== 'off',
  },
  // Synnefo billing admin (customer fetch by zone, spec 2026-10-22). All three
  // unset = feature off; deliberately NOT required.
  synnefo: {
    url: (process.env.SYNNEFO_URL ?? '').replace(/\/+$/, ''),
    username: process.env.SYNNEFO_USERNAME,
    password: process.env.SYNNEFO_PASSWORD,
  },
  // Complaints from Synnefo (spec 2026-10-26): a background change-feed poll.
  // Needs the synnefo block above; COMPLAINT_SYNC=off disables it (set in local dev).
  complaints: {
    sync: String(process.env.COMPLAINT_SYNC ?? '').trim().toLowerCase() !== 'off',
    intervalMs: Math.max(30_000, Number(process.env.COMPLAINT_SYNC_INTERVAL_MS) || 60_000),
  },
  duplicateRadiusMeters: Number(process.env.DUPLICATE_RADIUS_METERS ?? 100),
  // Comma-separated list of allowed browser origins, or '*' (dev default).
  // In production set this to your frontend URL(s).
  corsOrigin: process.env.CORS_ORIGIN ?? '*',
  // Log any API call slower than this (ms) — middleware/slow-request-log.
  // 0 turns it off. Read with docker logs on the VM.
  slowRequestMs: Number.isFinite(Number(process.env.SLOW_REQUEST_MS)) && process.env.SLOW_REQUEST_MS !== ''
    ? Number(process.env.SLOW_REQUEST_MS)
    : 500,
}

// Fail fast in production on an unchanged/weak JWT secret — a shared default
// secret means anyone can forge tokens.
if (env.nodeEnv === 'production') {
  const weak = ['dev-only-change-in-production-8f3k2j', 'changeme', 'secret']
  if (env.jwtSecret.length < 24 || weak.includes(env.jwtSecret.toLowerCase())) {
    throw new Error('JWT_SECRET must be a strong, unique value in production (24+ chars)')
  }
}

// Fail fast when R2 is selected but not fully configured.
if (env.storageDriver === 'r2') {
  const missing = ['endpoint', 'accessKeyId', 'secretAccessKey', 'bucket', 'publicUrl'].filter(
    (key) => !env.r2[key],
  )
  if (missing.length) {
    throw new Error(
      `STORAGE_DRIVER=r2 requires: ${missing
        .map((key) => `R2_${key.replace(/[A-Z]/g, (c) => `_${c}`).toUpperCase()}`)
        .join(', ')}`,
    )
  }
}

if (!['console', 'expo'].includes(env.pushDriver)) {
  throw new Error(`Unknown PUSH_DRIVER "${env.pushDriver}". Supported: console, expo.`)
}

// Fail fast when real SMS is switched on but cannot actually send.
if (env.smsDriver === 'msg91') {
  const missing = [
    ['MSG91_AUTH_KEY', env.msg91.authKey],
    ['MSG91_OTP_TEMPLATE_ID', env.msg91.otpTemplateId],
  ].filter(([, value]) => !value)
  if (missing.length) {
    throw new Error(`SMS_DRIVER=msg91 requires: ${missing.map(([name]) => name).join(', ')}`)
  }
}

// A deployment that forgets to unset this must FAIL, not quietly run wide
// open. Refusing to boot is the only version of this guard that works.
if (env.showOtpInResponse && env.nodeEnv === 'production') {
  throw new Error(
    'SHOW_OTP_IN_RESPONSE=true is not permitted in production: it would hand ' +
      "anyone the code to sign in as any partner. Unset it and redeploy.",
  )
}

if (env.allowApprovalBypass && env.nodeEnv === 'production') {
  throw new Error(
    'ALLOW_APPROVAL_BYPASS=true is not permitted in production: it would let ' +
      'any partner approve themselves and start creating leads without ever ' +
      'showing us a document. Unset it and redeploy.',
  )
}

if (Buffer.from(env.bankDetailsKey, 'base64').length !== 32) {
  throw new Error('BANK_DETAILS_KEY must be 32 random bytes, base64-encoded (node -e "console.log(require(\'crypto\').randomBytes(32).toString(\'base64\'))")')
}
