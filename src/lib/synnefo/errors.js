/**
 * Errors for the Synnefo billing-admin reader. Messages are fixed and carry no
 * data (no credentials, no customer details) so they are safe to log and show.
 */

/** Synnefo rejected the login or the session could not be established. */
export class SynnefoLoginError extends Error {
  constructor() {
    super('Synnefo login failed')
    this.name = 'SynnefoLoginError'
  }
}

/** A Synnefo page no longer has the markup we expect. */
export class SynnefoLayoutError extends Error {
  constructor(message = 'Synnefo page layout changed') {
    super(message)
    this.name = 'SynnefoLayoutError'
  }
}

/** A request to Synnefo failed (network, timeout, bad status). */
export class SynnefoRequestError extends Error {
  constructor() {
    super('Synnefo request failed')
    this.name = 'SynnefoRequestError'
  }
}
