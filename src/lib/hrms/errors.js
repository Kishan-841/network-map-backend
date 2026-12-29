/** Errors for the HRMS reader. Messages are fixed and carry no data (no login, no staff details): safe to log and show. */

/** The HRMS refused the login. */
export class HrmsLoginError extends Error {
  constructor() {
    super('HRMS login failed')
    this.name = 'HrmsLoginError'
  }
}

/** A page no longer looks the way we read it. */
export class HrmsLayoutError extends Error {
  constructor() {
    super('HRMS page layout changed')
    this.name = 'HrmsLayoutError'
  }
}

/** Network, timeout or a bad status. */
export class HrmsRequestError extends Error {
  constructor() {
    super('HRMS did not answer')
    this.name = 'HrmsRequestError'
  }
}

/** The session ended (they sign out idle sessions): sign in again. */
export class HrmsSessionError extends Error {
  constructor() {
    super('HRMS session ended')
    this.name = 'HrmsSessionError'
  }
}
