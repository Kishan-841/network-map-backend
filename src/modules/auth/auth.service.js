import bcrypt from 'bcryptjs'
import jwt from 'jsonwebtoken'
import { env } from '../../config/env.js'
import { ApiError } from '../../lib/api-error.js'

export function toPublicUser(user) {
  const { passwordHash, ...publicUser } = user
  return publicUser
}

/** A renewed sign-in keeps the first sign-in time; after this long the password is asked again. */
export const MAX_SESSION_S = 30 * 86400
const nowS = () => Math.floor(Date.now() / 1000)
const signStaff = (user, authTime = nowS()) =>
  jwt.sign({ sub: user.id, role: user.role, authTime }, env.jwtSecret, { audience: 'staff', expiresIn: env.jwtExpiresIn })

export function createAuthService({ userRepository }) {
  return {
    async login({ email, password }) {
      const user = await userRepository.findByEmail(email)
      if (!user || !user.isActive) {
        throw ApiError.unauthorized('Invalid email or password')
      }

      const passwordMatches = await bcrypt.compare(password, user.passwordHash)
      if (!passwordMatches) {
        throw ApiError.unauthorized('Invalid email or password')
      }

      return { token: signStaff(user), user: toPublicUser(user) }
    },

    /** A fresh token for someone already signed in (requireAuth checked them: valid token, active). */
    renew(actor, token) {
      // requireAuth already verified this token; older tokens have no authTime — their iat counts.
      const claims = jwt.decode(token) ?? {}
      const authTime = Number(claims.authTime ?? claims.iat)
      if (!Number.isFinite(authTime) || nowS() - authTime > MAX_SESSION_S) throw ApiError.unauthorized('Please sign in again')
      return { token: signStaff(actor, authTime) }
    },
  }
}
